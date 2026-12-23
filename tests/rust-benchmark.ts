import assert from "node:assert/strict";
import { accelerator, percentiles } from "../src/core/accelerator.ts";
import { summarize, HttpMetrics } from "../src/core/observability.ts";
import type { AuditRecord } from "../src/core/audit.ts";

process.env.BETTERWAY_ACCELERATOR = "rust";
assert.ok(accelerator());

function measure<T>(operation: () => T, iterations: number) {
  const results: Record<string, number[]> = {typescript: [], rust: []};
  for (const engine of ["typescript", "rust", "rust", "typescript", "typescript", "rust"]) {
    process.env.BETTERWAY_ACCELERATOR = engine;
    for (let i = 0; i < 10; i++) operation();
    const start = performance.now();
    for (let i = 0; i < iterations; i++) operation();
    results[engine].push((performance.now() - start) / iterations);
  }
  const median = (values: number[]) => [...values].sort((a, b) => a - b)[1];
  const ts = median(results.typescript), rust = median(results.rust);
  return {typescriptMs: Number(ts.toFixed(5)), rustMs: Number(rust.toFixed(5)), speedup: Number((ts / rust).toFixed(2))};
}

const results = [];
for (const size of [128, 1000, 10000]) {
  const values = Array.from({length: size}, (_, i) => (i * 7919) % 10000 / 13);
  const events: AuditRecord[] = values.map((durationMs, i) => ({
    profile: `profile${i % 3}`, toolId: `server:tool${i % 4}`, outcome: i % 5 ? "ok" : "BUSY",
    durationMs, timestamp: i, dispatched: i % 5 !== 0, estimatedCostMicrosUsd: i % 3 === 0 ? 10 : null,
  }));
  const http = new HttpMetrics(size, 10000, () => 1);
  for (const event of events) http.record("native", event.dispatched ? 200 : 429, event.durationMs);
  results.push({size, percentiles: measure(() => percentiles(values), 200), auditSummary: measure(() => summarize(events), 50), httpSummary: measure(() => http.summary(), 50)});
}
console.log(JSON.stringify({node: process.version, os: process.platform, results}, null, 2));
