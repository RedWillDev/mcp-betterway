import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { WEB_SEARCH_NAME } from "../src/core/web-search.ts";

const client = new Client({name: "betterway-live-smoke", version: "1.0.0"});
try {
  await client.connect(new StdioClientTransport({command: process.execPath, args: [
    "src/main.ts", "--config", "config.web-search.example.json", "--profile", "researcher", "--mode", "discovery",
  ], stderr: "ignore"}), {timeout: 30_000});
  assert.ok((await client.listTools()).tools.some(tool => tool.name === WEB_SEARCH_NAME));
  for(const provider of ["exa", "purili"]) {
    const response = await client.callTool({name: WEB_SEARCH_NAME, arguments: {
      provider, query: "Node.js official SQLite documentation", limit: 2,
    }}, {timeout: 20_000});
    assert.equal(Boolean(response.isError), false, `${provider} live call failed`);
    const result = response.structuredContent as {provider: string; results: {url: string}[]; attempts: {durationMs: number}[]};
    assert.equal(result.provider, provider);
    assert.ok(result.results.length > 0 && result.results.length <= 2);
    assert.ok(result.results.every(hit => ["http:", "https:"].includes(new URL(hit.url).protocol)));
    console.log(`${provider}: ${result.results.length} sourced hits, ${result.attempts[0].durationMs} ms`);
  }
  const stats = await client.callTool({name: "call_tool", arguments: {id: "purili:get_index_stats", arguments: {}}});
  assert.equal(Boolean(stats.isError), false, "Native provider-specific statistics failed");
  console.log("Purili provider-specific statistics: OK");
} finally {
  await client.close();
}
