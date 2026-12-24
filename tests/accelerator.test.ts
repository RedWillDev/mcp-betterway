import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, readFileSync, mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accelerator, createCallQuota, percentiles } from "../src/core/accelerator.ts";
import { McpWireResult } from "../src/core/wire-result.ts";
import { HttpMetrics, summarize } from "../src/core/observability.ts";
import type { AuditRecord } from "../src/core/audit.ts";
import { ToolRegistry } from "../src/core/registry.ts";
import { isSafeSchema } from "../src/mcp/validator.ts";
import type { JsonObject } from "../src/core/types.ts";

const binary = new URL("../dist/betterway_accelerator.wasm", import.meta.url);
const available = existsSync(binary);

function mode<T>(engine: string, operation: () => T): T {
  const previous = process.env.BETTERWAY_ACCELERATOR;
  process.env.BETTERWAY_ACCELERATOR = engine;
  try { return operation(); }
  finally {
    if (previous === undefined) delete process.env.BETTERWAY_ACCELERATOR;
    else process.env.BETTERWAY_ACCELERATOR = previous;
  }
}

test("fallback preserves exact percentile selection and does not mutate input", () => {
  assert.throws(() => mode("invalid", () => accelerator()), /Invalid BETTERWAY_ACCELERATOR/);
  assert.equal(mode("typescript", () => accelerator()), null);
  assert.deepEqual(mode("typescript", () => percentiles([])), { p50: null, p95: null });
  const values = [5, 1, 4, 2, 3];
  assert.deepEqual(mode("typescript", () => percentiles(values)), { p50: 3, p95: 5 });
  assert.deepEqual(values, [5, 1, 4, 2, 3]);
});

test("missing artifact falls back only in automatic mode", {skip: available}, () => {
  assert.equal(mode("auto", () => accelerator()), null);
  assert.throws(() => mode("rust", () => accelerator()), /unavailable/);
});

test("Rust artifact ABI is isolated and bounded", {skip: !available}, () => {
  const module = new WebAssembly.Module(Uint8Array.from(readFileSync(binary)));
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  const instance = new WebAssembly.Instance(module);
  const memory = instance.exports.memory as WebAssembly.Memory;
  assert.throws(() => memory.grow(257), RangeError);
  assert.ok(mode("rust", () => accelerator()));
});

test("Rust and TypeScript return identical percentiles for boundary sizes and data", {skip: !available}, () => {
  for (const size of [0, 1, 2, 127, 128, 129, 999, 1000, 9999, 10000, 10001]) {
    const samples = Array.from({length: size}, (_, i) => ((i * 7919) % 10000) / 13);
    for (const values of [samples, [...samples].reverse(), samples.map(() => 0), samples.map((value, i) => i % 2 ? value : 1)]) {
      assert.deepEqual(mode("rust", () => percentiles(values)), mode("typescript", () => percentiles(values)));
    }
  }
  for (const value of [-1, -0, Infinity, NaN]) {
    const values = Array.from({length: 256}, () => value);
    assert.deepEqual(mode("rust", () => percentiles(values)), mode("typescript", () => percentiles(values)));
  }
});

test("Rust acceleration preserves audit and HTTP metrics", {skip: !available}, () => {
  const events: AuditRecord[] = Array.from({length: 10000}, (_, i) => ({
    profile: `profile${i % 3}`, toolId: `server:tool${i % 4}`, outcome: i % 5 ? "ok" : "BUSY",
    durationMs: (i * 7919) % 10000 / 13, timestamp: i, dispatched: i % 5 !== 0,
    estimatedCostMicrosUsd: i % 3 === 0 ? 10 : null,
  }));
  const metrics = new HttpMetrics(10000, 100000, () => 1);
  for (const event of events) metrics.record("native", event.dispatched ? 200 : 429, event.durationMs);
  assert.deepEqual(mode("rust", () => summarize(events)), mode("typescript", () => summarize(events)));
  assert.deepEqual(mode("rust", () => metrics.summary()), mode("typescript", () => metrics.summary()));
});

test("quota engines preserve window boundaries, rejection and independent profiles", () => {
  for (const engine of available ? ["typescript", "rust"] : ["typescript"]) mode(engine, () => {
    const quota = createCallQuota(128, 100), other = createCallQuota(128, 100);
    for (let i = 0; i < 128; i++) {
      assert.equal(quota.available(100 - (i % 5)), true);
      assert.equal(quota.record(100 - (i % 5)), true);
    }
    assert.equal(quota.available(195), false);
    assert.equal(quota.record(195), false);
    assert.equal(other.available(195), true);
    assert.equal(quota.available(196), true);
    assert.equal(quota.record(196), true);
    assert.equal(quota.available(200), true);
  });
});

test("wire codec preserves JSON, Unicode and exact depth/byte limits in both engines", () => {
  const nested = (depth: number, inner: unknown): unknown => {
    for (let i = 0; i < depth; i++) inner = [inner];
    return inner;
  };
  for (const engine of available ? ["typescript", "rust"] : ["typescript"]) mode(engine, () => {
    const large = {content: [{type: "text", text: 'é\\"[{}]'.repeat(8000)}], structuredContent: {nested: nested(60, {})}};
    assert.deepEqual(new McpWireResult(large).decode(), large);
    assert.deepEqual(new McpWireResult(nested(64, "a".repeat(20000))).decode(), nested(64, "a".repeat(20000)));
    assert.deepEqual(new McpWireResult(nested(64, [])).decode(), nested(64, []));
    assert.throws(() => new McpWireResult(nested(65, "a".repeat(20000))).decode(), {code: "OUTPUT_TOO_LARGE"});
    assert.throws(() => new McpWireResult(nested(65, 1)).decode(), {code: "OUTPUT_TOO_LARGE"});
    assert.equal(new McpWireResult("é".repeat(131071)).decode(), "é".repeat(131071));
    assert.throws(() => new McpWireResult("é".repeat(131072)).decode(), {code: "OUTPUT_TOO_LARGE"});
    assert.deepEqual(new McpWireResult({ok: true}).decode(), {ok: true});
  });
});

test("Rust transport scratch is cleared after valid and rejected responses", {skip: !available}, () => mode("rust", () => {
  const wasm = accelerator()!;
  const expectCleared = () => {
    const pointer = wasm.wire_buffer();
    assert.ok(new Uint8Array(wasm.memory.buffer, pointer, 256 * 1024).every(byte => byte === 0));
  };
  new McpWireResult({content: [{type: "text", text: "test".repeat(20000)}]}).decode();
  expectCleared();
  assert.throws(() => new McpWireResult("é".repeat(140000)).decode(), {code: "OUTPUT_TOO_LARGE"});
  expectCleared();
}));

test("large Rust indexes match TypeScript authorization, search and snapshots", {skip: !available}, () => {
  const dir = mkdtempSync(join(tmpdir(), "betterway-index-"));
  const file = join(dir, "catalog.sqlite");
  const writer = new ToolRegistry(file), reader = new ToolRegistry(file);
  const tools = Array.from({length: 300}, (_, i) => ({
    name: `weather_${i}`, description: i % 2 ? "Weather MÉTÉO 🌦" : "Weather wind\0forecast",
    inputSchema: {type: "object"}, tags: ["forecast", "wind"], groups: [i % 2 ? "one" : "two"],
  }));
  const granted = tools.filter((_, i) => i % 5).map(tool => `srv:${tool.name}`);
  try {
    reader.replaceServer("srv", tools);
    const queries = ["weather", "météo", "WEATHER_42", "weather forecast", "", "☃"];
    for (const query of queries) for (const filters of [{}, {group: "two"}, {server: "elsewhere"}]) {
      assert.deepEqual(mode("rust", () => reader.search(query, granted, 12, filters)),
        mode("typescript", () => reader.search(query, granted, 12, filters)));
    }
    const exact = () => reader.search("weather_42", granted, 1)[0];
    mode("rust", () => {
      const before = exact();
      before.tags.push("caller mutation");
      assert.ok(!exact().tags.includes("caller mutation"));
      writer.replaceServer("srv", tools.map(tool => ({...tool, description: "external refresh"})));
      assert.equal(exact().description, "external refresh");
      reader.replaceServer("srv", tools);
      assert.equal(exact().description, before.description);
      assert.throws(() => reader.replaceServer("srv", [tools[0], tools[0]]));
      assert.equal(exact().id, "srv:weather_42");
      reader.replaceServer("srv", []);
      assert.deepEqual(reader.search("weather", granted), []);
    });
  } finally {
    reader.close(); writer.close();
    rmSync(file, {force: true});
    rmdirSync(dir);
  }
});

test("Rust schema graph preserves rejection of cycles, large expansions and bad refs", {skip: !available}, () => {
  const root = (defs: JsonObject, reference: string): JsonObject => ({
    type: "object", description: "a".repeat(1100), $defs: defs,
    properties: {value: {$ref: reference}},
  });
  const leaf = {type: "string", maxLength: 3};
  const shared: JsonObject = {n0: leaf};
  for (let i = 1; i <= 10; i++) shared[`n${i}`] = {allOf: [{$ref: `#/$defs/n${i-1}`}, {$ref: `#/$defs/n${i-1}`} ]};
  const deep: JsonObject = {n0: leaf};
  for (let i = 1; i <= 33; i++) deep[`n${i}`] = {$ref: `#/$defs/n${i-1}`};
  const cases: [JsonObject, boolean][] = [
    [root({"a/b~": leaf}, "#/$defs/a~1b~0"), true],
    [root({loop: {$ref: "#/$defs/loop"}}, "#/$defs/loop"), false],
    [root(shared, "#/$defs/n10"), false], [root(deep, "#/$defs/n33"), false],
    [root({leaf}, "#/$defs/absent"), false], [root({leaf}, "https://example.test/schema"), false],
    [root({leaf: {type: "string", pattern: "a"}}, "#/$defs/leaf"), false],
  ];
  for (const [schema, expected] of cases) for (const engine of ["typescript", "rust"]) {
    assert.equal(mode(engine, () => isSafeSchema(schema)), expected);
  }
});
