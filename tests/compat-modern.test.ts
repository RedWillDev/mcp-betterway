import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { parseConfig, TokenAuth } from "../src/config.ts";
import { Runtime } from "../src/runtime.ts";
import { serveHttp } from "../src/mcp/http.ts";
import { VERSION } from "../src/version.ts";

const config = () =>
  parseConfig(
    JSON.parse(
      readFileSync(new URL("../config.example.json", import.meta.url), "utf8"),
    ),
  );
test(
  "release version matches the package and modern MCP negotiates and calls via stdio and HTTP",
  { timeout: 40_000 },
  async () => {
    assert.equal(
      VERSION,
      JSON.parse(
        readFileSync(new URL("../package.json", import.meta.url), "utf8"),
      ).version,
    );
    const cfg = config();
    cfg.profiles.developer.tokenEnv = "DEV_TOKEN";
    const token = "M".repeat(32);
    const runtime = new Runtime(cfg);
    await runtime.start();
    const http = await serveHttp(
      runtime,
      new TokenAuth(cfg, { DEV_TOKEN: token }),
      0,
    );
    const clients = [0, 1].map(
      () =>
        new Client(
          { name: "modern-compat", version: "1.0.0" },
          { versionNegotiation: { mode: { pin: "2026-07-28" } } },
        ),
    );
    try {
      await clients[0].connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [
            "src/main.ts",
            "--profile",
            "developer",
            "--mode",
            "discovery",
          ],
          stderr: "ignore",
        }),
      );
      await clients[1].connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${http.port}/mcp/discovery`),
          { requestInit: { headers: { Authorization: `Bearer ${token}` } } },
        ),
      );
      for (const client of clients) {
        assert.equal(client.getProtocolEra(), "modern");
        assert.ok(
          (await client.listTools()).tools.some((t) => t.name === "call_tool"),
        );
        const result = await client.callTool({
          name: "call_tool",
          arguments: { id: "alpha:echo", arguments: { text: "modern" } },
        });
        assert.equal(Boolean(result.isError), false);
        assert.match(JSON.stringify(result.content), /alpha:modern/);
        assert.equal(
          (
            await client.callTool({
              name: "call_tool",
              arguments: { id: "beta:echo", arguments: { text: "denied" } },
            })
          ).isError,
          true,
        );
      }
    } finally {
      await Promise.all(clients.map((c) => c.close().catch(() => {})));
      await http.close();
      await runtime.close();
    }
  },
);
