import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { parseConfig, TokenAuth } from "../src/config.ts";
import { Runtime } from "../src/runtime.ts";
import { serveHttp } from "../src/mcp/http.ts";
import { toolAlias } from "../src/core/registry.ts";

const config = () =>
  parseConfig(
    JSON.parse(
      readFileSync(new URL("../config.example.json", import.meta.url), "utf8"),
    ),
  );
test(
  "legacy MCP SDK connects via stdio and calls discovery with authorization",
  { timeout: 30_000 },
  async () => {
    const client = new Client({
      name: "legacy-compatibility",
      version: "1.0.0",
    });
    try {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          cwd: tmpdir(),
          args: [
            resolve("src/main.ts"),
            "--config",resolve("config.example.json"),
            "--profile",
            "developer",
            "--mode",
            "discovery",
          ],
          stderr: "ignore",
        }),
      );
      const list = await client.listTools();
      assert.ok(list.tools.some((t) => t.name === "call_tool"));
      const ok = await client.callTool({
        name: "call_tool",
        arguments: { id: "alpha:echo", arguments: { text: "legacy" } },
      });
      assert.equal(Boolean(ok.isError), false);
      assert.match(JSON.stringify(ok.content), /alpha:legacy/);
      const denied = await client.callTool({
        name: "call_tool",
        arguments: { id: "beta:echo", arguments: { text: "denied" } },
      });
      assert.equal(denied.isError, true);
    } finally {
      await client.close();
    }
  },
);
test(
  "legacy MCP SDK connects via authenticated Streamable HTTP and cannot use a different profile's tool",
  { timeout: 30_000 },
  async () => {
    const cfg = config();
    cfg.profiles.developer.tokenEnv = "DEV_TOKEN";
    cfg.profiles.researcher.tokenEnv = "RESEARCH_TOKEN";
    const runtime = new Runtime(cfg);
    await runtime.start();
    const token = "D".repeat(32),
      research = "R".repeat(32);
    const http = await serveHttp(
      runtime,
      new TokenAuth(cfg, { DEV_TOKEN: token, RESEARCH_TOKEN: research }),
      0,
    );
    const client = new Client({ name: "legacy-http", version: "1.0.0" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${http.port}/mcp/native`),
          { requestInit: { headers: { Authorization: `Bearer ${token}` } } },
        ),
      );
      assert.ok(
        (await client.listTools()).tools.some(
          (t) => t.name === toolAlias("alpha:echo"),
        ),
      );
      const ok = await client.callTool({
        name: toolAlias("alpha:echo"),
        arguments: { text: "legacy-http" },
      });
      assert.equal(Boolean(ok.isError), false);
      assert.match(JSON.stringify(ok.content), /alpha:legacy-http/);
      const denied = await client.callTool({
        name: toolAlias("beta:echo"),
        arguments: { text: "denied" },
      });
      assert.equal(denied.isError, true);
    } finally {
      await client.close();
      await http.close();
      await runtime.close();
    }
  },
);
