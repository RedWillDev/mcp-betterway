import { readFileSync } from "node:fs";

const MAX_VALUES = 10_000;

interface AcceleratorExports {
  memory: WebAssembly.Memory;
  abi_version(): number;
  reserve_values(len: number): number;
  percentile_pair(): number;
  quota_init(limit: number, windowMs: number): number;
  quota_available(now: number): number;
  quota_record(now: number): number;
  wire_buffer(): number;
  wire_depth_ok(length: number): number;
  catalog_buffer(length: number): number;
  catalog_index(count: number): number;
  catalog_candidates(count: number): number;
  catalog_query(length: number): number;
  catalog_rank(limit: number): number;
  schema_buffer(length: number): number;
  schema_check(nodes: number): number;
}

let cached: AcceleratorExports | null | undefined;
let compiled: WebAssembly.Module | undefined;

export function accelerator(): AcceleratorExports | null {
  const mode = process.env.BETTERWAY_ACCELERATOR ?? "auto";
  if (mode === "typescript") return null;
  if (mode !== "auto" && mode !== "rust") throw new Error("Invalid BETTERWAY_ACCELERATOR");
  if (cached === undefined) {
    let bytes: Buffer | undefined;
    try { bytes = readFileSync(new URL("../../dist/betterway_accelerator.wasm", import.meta.url)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (bytes) {
      if (bytes.length > 1024 * 1024) throw new Error("Accelerator exceeds size limit");
      const module = new WebAssembly.Module(Uint8Array.from(bytes));
      if (WebAssembly.Module.imports(module).length) throw new Error("Accelerator must have no imports");
      const exports = new WebAssembly.Instance(module).exports as unknown as AcceleratorExports;
      if (!(exports.memory instanceof WebAssembly.Memory) || exports.memory.buffer.byteLength > 16 * 1024 * 1024 ||
        typeof exports.abi_version !== "function" || exports.abi_version() !== 3 ||
        typeof exports.reserve_values !== "function" || typeof exports.percentile_pair !== "function" ||
        typeof exports.quota_init !== "function" || typeof exports.quota_available !== "function" ||
        typeof exports.quota_record !== "function" || typeof exports.wire_buffer !== "function" ||
        typeof exports.wire_depth_ok !== "function" || typeof exports.catalog_buffer !== "function" ||
        typeof exports.catalog_index !== "function" || typeof exports.catalog_candidates !== "function" ||
        typeof exports.catalog_query !== "function" || typeof exports.catalog_rank !== "function" ||
        typeof exports.schema_buffer !== "function" || typeof exports.schema_check !== "function") {
        throw new Error("Incompatible accelerator ABI");
      }
      compiled = module;
      cached = exports;
    } else cached = null;
  }
  if (!cached && mode === "rust") throw new Error("Rust accelerator is unavailable; run npm run build:rust");
  return cached;
}

export function newAcceleratorInstance(): AcceleratorExports | null {
  return accelerator() && compiled ? new WebAssembly.Instance(compiled).exports as unknown as AcceleratorExports : null;
}

export interface CallQuota {
  available(now: number): boolean;
  record(now: number): boolean;
}

/** One independent Wasm state per gateway/profile. No profile IDs or arguments cross the ABI. */
export function createCallQuota(limit: number, windowMs: number): CallQuota {
  if (limit >= 128 && accelerator() && compiled) {
    const quota = new WebAssembly.Instance(compiled).exports as unknown as AcceleratorExports;
    if (!quota.quota_init(limit, windowMs)) throw new Error("Invalid quota limits");
    return { available: now => quota.quota_available(now) === 1, record: now => quota.quota_record(now) === 1 };
  }
  // The fallback preserves the original sliding-window semantics, even if the clock regresses.
  let times: number[] = [];
  return {
    available(now) { times = times.filter(time => time > now - windowMs); return times.length < limit; },
    record(now) { if (times.length >= limit) return false; times.push(now); return true; },
  };
}

const MAX_WIRE_BYTES = 256 * 1024;
const encoder = new TextEncoder();

/** JSON from the trusted SDK serializer, bounded before handing it back to the protocol layer. */
export function boundedWire(text: string): boolean {
  const wasm = text.length >= 16 * 1024 ? accelerator() : null;
  if (wasm) {
    const pointer = wasm.wire_buffer();
    const buffer = new Uint8Array(wasm.memory.buffer, pointer, MAX_WIRE_BYTES);
    const {read, written} = encoder.encodeInto(text, buffer);
    try { return read === text.length && wasm.wire_depth_ok(written) === 1; }
    finally { buffer.fill(0, 0, written); }
  }
  if (Buffer.byteLength(text) > MAX_WIRE_BYTES) return false;
  let depth = 0, quoted = false, escaped = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (depth > 64 && char !== "]" && char !== "}" && char !== " " && char !== "\n" && char !== "\r" && char !== "\t") return false;
    if (char === '"') quoted = true;
    else if (char === "[" || char === "{") depth++;
    else if (char === "]" || char === "}") { if (--depth < 0) return false; }
  }
  return depth === 0 && !quoted;
}

export function percentiles(values: readonly number[]): {p50: number | null; p95: number | null} {
  if (!values.length) return { p50: null, p95: null };
  const wasm = values.length >= 128 && values.length <= MAX_VALUES &&
    values.every(value => Number.isFinite(value) && value >= 0 && !Object.is(value, -0)) ? accelerator() : null;
  if (wasm) {
    const pointer = wasm.reserve_values(values.length);
    if (!pointer) throw new Error("Accelerator rejected value count");
    new Float64Array(wasm.memory.buffer, pointer, values.length).set(values);
    if (wasm.percentile_pair()) {
      const result = new Float64Array(wasm.memory.buffer, pointer, 2);
      return { p50: result[0], p95: result[1] };
    }
  }
  const sorted = [...values].sort((a, b) => a - b);
  return { p50: sorted[Math.ceil(sorted.length * 0.5) - 1], p95: sorted[Math.ceil(sorted.length * 0.95) - 1] };
}

