import assert from "node:assert/strict";
import { accelerator, boundedWire, createCallQuota } from "../src/core/accelerator.ts";
import { McpWireResult } from "../src/core/wire-result.ts";

process.env.BETTERWAY_ACCELERATOR = "rust";
assert.ok(accelerator());

function measure(operations: Record<string, () => unknown>, repetitions: number, warmup: number) {
  const keys = Object.keys(operations);
  const samples = Object.fromEntries(keys.map(key => [key, [] as number[]]));
  for (let block = 0; block < 3; block++) {
    for (const key of block % 2 ? [...keys].reverse() : keys) {
      process.env.BETTERWAY_ACCELERATOR = key === "rust" ? "rust" : "typescript";
      const operation = operations[key];
      for (let i = 0; i < warmup; i++) operation();
      const start = performance.now();
      for (let i = 0; i < repetitions; i++) operation();
      samples[key].push((performance.now() - start) / repetitions);
    }
  }
  return Object.fromEntries(keys.map(key => [key, Number(samples[key].sort((a, b) => a - b)[1].toFixed(5))]));
}

// Reproduce the v1.1 wire roundtrip, including the recursive snapshot inspection.
function legacyDecode(value: unknown) {
  const result = JSON.parse(JSON.stringify(value));
  const active = new Set<object>();
  const inspect = (v: unknown, depth: number): void => {
    if (depth > 64) throw new Error("Depth exceeded");
    if (v === null || typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) return;
    if (typeof v !== "object" || !v || active.has(v)) throw new Error("Invalid JSON");
    if (!Array.isArray(v) && ![Object.prototype, null].includes(Object.getPrototypeOf(v))) throw new Error("Invalid prototype");
    active.add(v);
    for (const entry of Object.values(v)) inspect(entry, depth + 1);
    active.delete(v);
  };
  inspect(result, 0);
  const text = JSON.stringify(result);
  if (Buffer.byteLength(text) > 256 * 1024) throw new Error("Size exceeded");
  return JSON.parse(text);
}

const quota = [1000, 10000].map(count => {
  const run = () => {
    const window = createCallQuota(count, 60000);
    for (let i = 0; i < count; i++) if (!window.available(i) || !window.record(i)) throw new Error("Unexpected rejection");
    assert.equal(window.available(count), false);
    assert.equal(window.available(60000), true);
  };
  return {count, totalMs: measure({typescript: run, rust: run}, 5, 1)};
});

const wire = [100, 1000, 3000].map(count => {
  const value = {content: [{type: "text", text: "ok"}], structuredContent: {items: Array.from({length: count}, (_, i) => ({id: i, text: 'é test \\" quote', flags: [true, false]}))}};
  const text = JSON.stringify(value);
  const decode = () => new McpWireResult(value).decode();
  assert.deepEqual(decode(), legacyDecode(value));
  const guard = () => { if (!boundedWire(text)) throw new Error("Wire guard rejected fixture"); };
  return {count, bytes: Buffer.byteLength(text), guardMs: measure({typescript: guard, rust: guard}, 100, 10), decodeMs: measure({legacy: () => legacyDecode(value), typescript: decode, rust: decode}, 100, 10)};
});
console.log(JSON.stringify({node: process.version, os: process.platform, quota, wire}, null, 2));
