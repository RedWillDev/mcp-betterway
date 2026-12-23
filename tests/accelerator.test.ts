import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { accelerator, percentiles } from "../src/core/accelerator.ts";
import { HttpMetrics, summarize } from "../src/core/observability.ts";
import type { AuditRecord } from "../src/core/audit.ts";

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
  assert.throws(() => memory.grow(65), RangeError);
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
