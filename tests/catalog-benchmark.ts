import assert from "node:assert/strict";
import { ToolRegistry } from "../src/core/registry.ts";
import { createValidator, isSafeSchema } from "../src/mcp/validator.ts";
import type { JsonObject } from "../src/core/types.ts";

const median = (values: number[]) => Number([...values].sort((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(3));
const timed = (work: () => void) => { const start = performance.now(); work(); return performance.now() - start; };
const catalogs = [];
for (const size of [1000, 10000]) {
  const registry = new ToolRegistry();
  const definitions = Array.from({length: size}, (_, i) => ({
    name: `weather_${i}`,
    description: `Search weather and ${i % 5 === 0 ? "calendar météo" : "document"} records.`,
    inputSchema: {type: "object"},
    groups: [i % 5 === 0 ? "calendar" : "files"], tags: ["info", "forecast"],
  }));
  const grants = definitions.filter((_, i) => i % 10 !== 0).map(tool => `bulk:${tool.name}`);
  const allowed = new Set(grants);
  const queries = ["weather", "forecast weather", "météo calendar", "weather_42", "weather document"];
  const search = (query: string) => {
    const matches = registry.search(query, grants, 10);
    assert.equal(matches.length, 10);
    assert.ok(matches.every(tool => allowed.has(tool.id)));
  };
  try {
    const indexMs = timed(() => registry.replaceServer("bulk", definitions));
    const firstSearchMs = timed(() => search(queries[0]));
    const samples = Array.from({length: 5}, () => timed(() => queries.forEach(search)) / queries.length);
    const refreshMs = median(Array.from({length: 5}, () => timed(() => registry.replaceServer("bulk", definitions))));
    catalogs.push({size, indexMs: Number(indexMs.toFixed(3)), firstSearchMs: Number(firstSearchMs.toFixed(3)), warmSearchMs: median(samples), refreshMs});
  } finally { registry.close(); }
}

const refs: JsonObject = {
  type: "object", $defs: {leaf: {type: "string", maxLength: 80}},
  properties: Object.fromEntries(Array.from({length: 50}, (_, i) => [`p${i}`, {allOf: Array.from({length: 4}, () => ({$ref: "#/$defs/leaf"}))}])),
};
const schemas: JsonObject[] = Array.from({length: 256}, (_, i) => ({
  type: "object", properties: {value: {type: "string", maxLength: 32 + i}}, required: ["value"], additionalProperties: false,
}));
const graphMs = median(Array.from({length: 5}, () => timed(() => { for(let i = 0; i < 200; i++) assert.ok(isSafeSchema(refs)); })));
const validate = createValidator();
const compileMs = timed(() => { for(const schema of schemas) assert.ok(validate(schema, {value: "test"})); });
console.log(JSON.stringify({node: process.version, engine: process.env.BETTERWAY_ACCELERATOR ?? "auto", catalogs, schema: {preflight200Ms: graphMs, compile256Ms: Number(compileMs.toFixed(3))}}, null, 2));
