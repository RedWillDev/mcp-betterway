import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { parseConfig, TokenAuth } from "../src/config.ts";
import { AuditLog } from "../src/core/audit.ts";
import {
  HttpMetrics,
  IncidentLog,
  summarize,
} from "../src/core/observability.ts";
import { Runtime } from "../src/runtime.ts";
import { serveHttp } from "../src/mcp/http.ts";
import { ToolRegistry, toolAlias } from "../src/core/registry.ts";
import { Gateway } from "../src/core/gateway.ts";
import { AccessPolicy } from "../src/core/policy.ts";

const config = () =>
  parseConfig(
    JSON.parse(
      readFileSync(new URL("../config.example.json", import.meta.url), "utf8"),
    ),
  );

test("retention, outcomes, estimated cost and incident resolution remain bounded and expurgated", () => {
  let now = 1000;
  const audit = new AuditLog(3, 100, () => now),
    incidents = new IncidentLog(2, 100, () => now);
  const event = {
    profile: "researcher",
    toolId: "alpha:echo",
    outcome: "ok",
    durationMs: 5,
    dispatched: true,
    estimatedCostMicrosUsd: 25,
  };
  const unexpected = { ...event, unexpected: "private secret" };
  audit.record(unexpected);
  now += 20;
  audit.record({ ...event, durationMs: 20 });
  now += 20;
  audit.record({
    ...event,
    outcome: "RATE_LIMIT",
    dispatched: false,
    estimatedCostMicrosUsd: undefined,
  });
  const summary = summarize(audit.list());
  assert.equal(summary.events, 3);
  assert.equal(summary.estimatedCostMicrosUsd, 50);
  assert.equal(summary.knownCostCalls, 2);
  assert.equal(summary.outcomes.RATE_LIMIT, 1);
  assert.equal(summary.p95Ms, 20);
  assert.ok(!JSON.stringify(audit.list()).includes("private secret"));
  now += 101;
  assert.deepEqual(audit.list(), []);
  incidents.offline("alpha", "refresh_failed");
  incidents.offline("alpha", "connection_closed");
  assert.equal(incidents.list()[0].failures, 2);
  incidents.ready("alpha");
  assert.equal(incidents.list()[0].resolvedAt, now);
  now += 101;
  assert.deepEqual(incidents.list(), []);
  const http = new HttpMetrics(2, 100, () => now);
  http.record("native", 200, 5);
  http.record("discovery", 403, 7);
  http.record("native", 500, 9);
  assert.equal(http.summary().find((e) => e.surface === "native")?.requests, 1);
  assert.equal(
    http.summary().find((e) => e.surface === "discovery")?.clientErrors,
    1,
  );
  now += 101;
  assert.ok(http.summary().every((e) => e.requests === 0));
});

test("token expiration is enforced and credential expiration requires a secret binding", () => {
  const cfg = config();
  cfg.profiles.developer.tokenEnv = "DEV_TOKEN";
  cfg.profiles.developer.tokenExpiresAt = 2000;
  cfg.http.adminTokenEnv = "ADMIN_TOKEN";
  cfg.http.adminTokenExpiresAt = 3000;
  let now = 1000;
  const dev = "D".repeat(32),
    admin = "A".repeat(32),
    auth = new TokenAuth(
      cfg,
      { DEV_TOKEN: dev, ADMIN_TOKEN: admin },
      () => now,
    );
  assert.equal(auth.authenticate(`Bearer ${dev}`), "profile:developer");
  now = 2000;
  assert.equal(auth.authenticate(`Bearer ${dev}`), undefined);
  assert.equal(auth.authenticate(`Bearer ${admin}`), "admin");
  now = 3000;
  assert.equal(auth.authenticate(`Bearer ${admin}`), undefined);
  const invalid = config();
  invalid.profiles.developer.tokenExpiresAt = 2000;
  assert.throws(() => parseConfig(invalid));
  assert.throws(() =>
    parseConfig({ ...config(), administration: { maxEvents: 0 } }),
  );
});

test("alias resolution respects direct grants, separate gateways and changing registry snapshots", () => {
  const registry = new ToolRegistry();
  try {
    registry.replaceServer("alpha", [
      { name: "echo", inputSchema: { type: "object" } },
      { name: "private", inputSchema: { type: "object" } },
    ]);
    const gateway = new Gateway({
      registry,
      policy: new AccessPolicy([
        { toolId: "alpha:echo", effect: "read", direct: false },
      ]),
      adapters: new Map(),
      validate: () => true,
    });
    const alias = toolAlias("alpha:echo");
    assert.equal(gateway.resolveAlias(alias)?.id, "alpha:echo");
    assert.equal(gateway.resolveAlias(alias, true), undefined);
    assert.equal(gateway.resolveAlias(toolAlias("alpha:private")), undefined);
    registry.replaceServer("alpha", []);
    assert.equal(gateway.resolveAlias(alias), undefined);
    registry.replaceServer("alpha", [
      { name: "echo", description: "updated", inputSchema: { type: "object" } },
    ]);
    assert.equal(gateway.resolveAlias(alias)?.description, "updated");
  } finally {
    registry.close();
  }
});

test(
  "administrator dashboard API protects data, paginates catalog, and reports dispatch cost and recommendations",
  { timeout: 30_000 },
  async () => {
    const cfg = config();
    cfg.profiles.developer.tokenEnv = "DEV_TOKEN";
    cfg.http.adminTokenEnv = "ADMIN_TOKEN";
    cfg.profiles.developer.deny = ["alpha:write_note"];
    cfg.webSearch = {
      providers: [
        {
          id: "fixture",
          toolId: "alpha:echo",
          adapter: "exa",
          estimatedCostMicrosUsd: 25,
        },
      ],
      allowFallback: false,
    };
    const runtime = new Runtime(cfg);
    await runtime.start();
    const admin = "A".repeat(32),
      dev = "D".repeat(32);
    const http = await serveHttp(
        runtime,
        new TokenAuth(cfg, { ADMIN_TOKEN: admin, DEV_TOKEN: dev }),
        0,
      ),
      base = `http://127.0.0.1:${http.port}`,
      headers = { Authorization: `Bearer ${admin}` };
    try {
      await runtime
        .gateway("developer")
        .callTool("alpha:echo", { text: "private query" });
      for (let i = 0; i < 3; i++)
        await runtime
          .gateway("researcher")
          .callTool("beta:echo", { text: "sample" });
      const shell = await fetch(`${base}/admin`);
      assert.equal(shell.status, 200);
      assert.ok(
        shell.headers
          .get("content-security-policy")
          ?.includes("frame-ancestors 'none'"),
      );
      assert.ok(!(await shell.text()).includes(admin));
      assert.equal((await fetch(`${base}/admin/overview`)).status, 401);
      assert.equal(
        (
          await fetch(`${base}/admin/overview`, {
            headers: { Authorization: `Bearer ${dev}` },
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await fetch(`${base}/admin/catalog`, {
            headers: { ...headers, Origin: "https://example.invalid" },
          })
        ).status,
        403,
      );
      const overview = await (
        await fetch(`${base}/admin/overview`, { headers })
      ).json();
      assert.equal(overview.metrics.events, 4);
      assert.equal(overview.metrics.estimatedCostMicrosUsd, 25);
      assert.equal(overview.metrics.unknownCostCalls, 3);
      assert.equal(overview.recommendations[0].toolId, "beta:echo");
      assert.equal(overview.servers.length, 2);
      assert.ok(!JSON.stringify(overview).includes("private query"));
      assert.ok(!JSON.stringify(overview).includes("ADMIN_TOKEN"));
      assert.ok(
        overview.httpMetrics.find(
          (m: { surface: string }) => m.surface === "admin",
        ).clientErrors >= 2,
      );
      const page = await (
        await fetch(`${base}/admin/catalog?limit=1`, { headers })
      ).json();
      assert.equal(page.items.length, 1);
      assert.ok(page.next);
      assert.ok(page.total >= 4);
      const second = await (
        await fetch(
          `${base}/admin/catalog?limit=1&after=${encodeURIComponent(page.next)}`,
          { headers },
        )
      ).json();
      assert.notEqual(second.items[0].id, page.items[0].id);
      assert.equal(
        (await fetch(`${base}/admin/catalog?limit=999`, { headers })).status,
        400,
      );
      const filtered = await (
        await fetch(`${base}/admin/catalog?query=beta`, { headers })
      ).json();
      assert.ok(
        filtered.items.every((t: { server: string }) => t.server === "beta"),
      );
      const policy = await (
        await fetch(`${base}/admin/policy?profile=developer`, { headers })
      ).json();
      assert.deepEqual(
        policy.items.map((t: { id: string; decision: string }) => [
          t.id,
          t.decision,
        ]),
        [
          ["alpha:echo", "allowed"],
          ["alpha:write_note", "denied"],
          ["beta:echo", "no_group"],
        ],
      );
      assert.equal(
        (await fetch(`${base}/admin/policy?profile=unknown`, { headers }))
          .status,
        404,
      );
    } finally {
      await http.close();
      await runtime.close();
    }
  },
);

test(
  "expired upstream credentials close the connection and remove its catalog with an incident",
  { timeout: 15_000 },
  async () => {
    const cfg = config();
    const alpha = cfg.servers.alpha;
    assert.equal(alpha.transport, "stdio");
    if (alpha.transport !== "stdio") throw new Error("fixture");
    alpha.envFrom = ["BETTERWAY_TEST_EXPIRY"];
    process.env.BETTERWAY_TEST_EXPIRY = "fixture-only";
    alpha.credentialsExpireAt = Date.now() + 4000;
    const runtime = new Runtime(cfg);
    try {
      await runtime.start();
      assert.equal(
        runtime.upstreams.health().find((h) => h.server === "alpha")?.state,
        "ready",
      );
      await delay(Math.max(0, alpha.credentialsExpireAt - Date.now()) + 100);
      assert.equal(
        runtime.upstreams.health().find((h) => h.server === "alpha")?.state,
        "offline",
      );
      assert.equal(runtime.gateway("developer").searchTools("echo").length, 0);
      assert.ok(
        runtime.incidents
          .list()
          .some(
            (i) => i.server === "alpha" && i.reason === "credentials_expired",
          ),
      );
      await assert.rejects(
        runtime.gateway("developer").callTool("alpha:echo", { text: "late" }),
        { code: "NOT_AVAILABLE" },
      );
    } finally {
      await runtime.close();
      delete process.env.BETTERWAY_TEST_EXPIRY;
    }
  },
);
