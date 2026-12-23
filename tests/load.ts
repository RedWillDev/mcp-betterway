import assert from "node:assert/strict";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { parseConfig, TokenAuth } from "../src/config.ts";
import { Runtime } from "../src/runtime.ts";
import { serveHttp } from "../src/mcp/http.ts";
import { ToolRegistry, toolAlias } from "../src/core/registry.ts";
import { Gateway } from "../src/core/gateway.ts";
import { AccessPolicy } from "../src/core/policy.ts";

const percentile = (values: number[], p: number) =>
  Number(
    [...values]
      .sort((a, b) => a - b)
      [Math.ceil(values.length * p) - 1].toFixed(3),
  );
function microbenchmark() {
  const registry = new ToolRegistry();
  try {
    const ids = Array.from({ length: 1000 }, (_, i) => `bulk:tool_${i}`);
    registry.replaceServer(
      "bulk",
      Array.from({ length: 1000 }, (_, i) => ({
        name: `tool_${i}`,
        description: `Search catalog data and ${i % 5 === 0 ? "weather" : "documents"} metadata`,
        inputSchema: { type: "object" },
        tags: ["search"],
        groups: ["core"],
      })),
    );
    const gateway = new Gateway({
      registry,
      policy: new AccessPolicy(
        ids.map((toolId) => ({ toolId, effect: "read" })),
      ),
      adapters: new Map(),
      validate: () => true,
    });
    const alias = toolAlias(ids.at(-1)!);
    const search: number[] = [],
      resolve: number[] = [];
    for (let i = 0; i < 120; i++) {
      let start = performance.now();
      assert.equal(registry.search("search weather", ids, 10).length, 10);
      if (i >= 20) search.push(performance.now() - start);
      start = performance.now();
      assert.equal(gateway.resolveAlias(alias)?.id, ids.at(-1));
      if (i >= 20) resolve.push(performance.now() - start);
    }
    return {
      catalog: 1000,
      samples: 100,
      searchP50Ms: percentile(search, 0.5),
      searchP95Ms: percentile(search, 0.95),
      aliasP50Ms: percentile(resolve, 0.5),
      aliasP95Ms: percentile(resolve, 0.95),
    };
  } finally {
    registry.close();
  }
}
const workers = 10,
  perWorker = 100;
const cfg = parseConfig({
  servers: Object.fromEntries(
    ["alpha", "beta"].map((name) => [
      name,
      {
        transport: "stdio",
        command: process.execPath,
        args: ["src/fixtures/load-upstream.ts", name],
      },
    ]),
  ),
  tools: ["alpha", "beta"].flatMap((server) =>
    Array.from({ length: 500 }, (_, i) => ({
      id: `${server}:tool_${i}`,
      groups: ["load"],
      effect: "read",
      direct: i < 10,
    })),
  ),
  profiles: {
    load: {
      groups: ["load"],
      maxCalls: 2000,
      maxConcurrent: 16,
      tokenEnv: "LOAD_TOKEN",
    },
    limited: {
      groups: ["load"],
      maxCalls: 5,
      maxConcurrent: 2,
      tokenEnv: "LIMIT_TOKEN",
    },
    burst: {
      groups: ["load"],
      maxCalls: 100,
      maxConcurrent: 2,
      tokenEnv: "BURST_TOKEN",
    },
  },
  http: { adminTokenEnv: "ADMIN_TOKEN" },
  administration: { maxEvents: 2000 },
});
const token = "L".repeat(32),
  limited = "Q".repeat(32),
  burstToken = "B".repeat(32),
  admin = "A".repeat(32),
  runtime = new Runtime(cfg);
await runtime.start();
const http = await serveHttp(
    runtime,
    new TokenAuth(cfg, {
      LOAD_TOKEN: token,
      LIMIT_TOKEN: limited,
      BURST_TOKEN: burstToken,
      ADMIN_TOKEN: admin,
    }),
    0,
  ),
  base = `http://127.0.0.1:${http.port}`;
const clients: Client[] = [];
async function connect(mode: string, key: string) {
  const c = new Client({ name: "load-test", version: "1.0.0" });
  clients.push(c);
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp/${mode}`), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
    }),
  );
  return c;
}
function text(result: Awaited<ReturnType<Client["callTool"]>>) {
  const item = result.content[0];
  assert.equal(item.type, "text");
  return (item as { text: string }).text;
}
try {
  const pool = await Promise.all(
    Array.from({ length: workers }, (_, i) =>
      connect(i % 2 ? "discovery" : "native", token),
    ),
  );
  const listed = await pool[0].listTools();
  assert.equal(listed.tools.length, 1000);
  assert.equal(new Set(listed.tools.map((t) => t.name)).size, 1000);
  const timings: number[] = [];
  const start = performance.now();
  await Promise.all(
    pool.map(async (client, worker) => {
      for (let i = 0; i < perWorker; i++) {
        const server = i % 2 ? "alpha" : "beta",
          name = `tool_${(i * workers + worker) % 500}`,
          id = `${server}:${name}`,
          input = `${worker}-${i}`;
        const begin = performance.now();
        const result = await client.callTool(
          worker % 2
            ? {
                name: "call_tool",
                arguments: { id, arguments: { text: input } },
              }
            : { name: toolAlias(id), arguments: { text: input } },
        );
        timings.push(performance.now() - begin);
        assert.equal(Boolean(result.isError), false);
        assert.equal(text(result), `${server}:${name}:${input}`);
      }
    }),
  );
  const elapsed = performance.now() - start;
  const metrics = await (
    await fetch(`${base}/admin/overview`, {
      headers: { Authorization: `Bearer ${admin}` },
    })
  ).json();
  assert.equal(metrics.metrics.dispatched, workers * perWorker);
  assert.equal(metrics.metrics.successful, workers * perWorker);
  assert.ok(
    metrics.servers.every((s: { state: string }) => s.state === "ready"),
  );
  const limitedClient = await connect("discovery", limited);
  let rateLimited = 0;
  for (let i = 0; i < 8; i++) {
    const result = await limitedClient.callTool({
      name: "call_tool",
      arguments: { id: "alpha:tool_0", arguments: { text: "quota" } },
    });
    if (result.isError) {
      assert.match(text(result), /RATE_LIMIT/);
      rateLimited++;
    }
  }
  assert.equal(rateLimited, 3);
  const burstClient = await connect("discovery", burstToken);
  const burstResults = await Promise.all(
    Array.from({ length: 8 }, () =>
      burstClient.callTool({
        name: "call_tool",
        arguments: { id: "alpha:tool_1", arguments: { text: "burst" } },
      }),
    ),
  );
  const busy = burstResults.filter((r) => r.isError);
  assert.ok(busy.length > 0 && busy.length < 8);
  for (const r of busy) assert.match(text(r), /BUSY/);
  const recovered = await burstClient.callTool({
    name: "call_tool",
    arguments: { id: "alpha:tool_1", arguments: { text: "recovered" } },
  });
  assert.equal(Boolean(recovered.isError), false);
  console.log(
    JSON.stringify(
      {
        node: process.version,
        microbenchmark: microbenchmark(),
        load: {
          catalog: 1000,
          workers,
          calls: timings.length,
          successful: timings.length,
          elapsedMs: Number(elapsed.toFixed(2)),
          callsPerSecond: Number(
            ((timings.length * 1000) / elapsed).toFixed(2),
          ),
          p50Ms: percentile(timings, 0.5),
          p95Ms: percentile(timings, 0.95),
          rateLimited,
          busy: busy.length,
          recovered: true,
        },
      },
      null,
      2,
    ),
  );
} finally {
  await Promise.all(clients.map((c) => c.close().catch(() => {})));
  await http.close();
  await runtime.close();
}
