import assert from "node:assert/strict";
import { getEncoding } from "js-tiktoken";
import { ToolRegistry } from "../src/core/registry.ts";

const registry = new ToolRegistry();
const tokenizer = getEncoding("o200k_base");
const count = (value: unknown) => tokenizer.encode(JSON.stringify(value)).length;
const topics = ["weather", "calendar", "files", "issues", "documentation"];
try {
  registry.replaceServer("bulk", Array.from({length: 1000}, (_, i) => ({
    name: `${topics[i % topics.length]}_${i}`,
    description: `Search ${topics[i % topics.length]} records for a text query and return matching items.`,
    inputSchema: {type: "object", properties: {query: {type: "string"}}, required: ["query"]},
    tags: [topics[i % topics.length]], groups: ["search"],
  })));
  const allowed = Array.from({length: 999}, (_, i) => `bulk:${topics[i % topics.length]}_${i}`);
  const nativeTokens = count(registry.listGranted(allowed));
  const results = topics.map(topic => {
    const start = performance.now();
    const matches = registry.search(topic, allowed, 10);
    const elapsedMs = performance.now() - start;
    assert.equal(matches.length, 10);
    assert.ok(matches.every(m => m.tags.includes(topic) && allowed.includes(m.id)));
    return {query: topic, elapsedMs: Number(elapsedMs.toFixed(2)),
      discoveryTokens: count(matches) + count(registry.get(matches[0].id))};
  });
  console.log(JSON.stringify({node: process.version, encoding: "o200k_base", catalog: 1000,
    authorized: allowed.length, nativeTokens, results}, null, 2));
} finally {
  registry.close();
}
