import { readFileSync } from "node:fs";

const MAX_VALUES = 10_000;

interface AcceleratorExports {
  memory: WebAssembly.Memory;
  abi_version(): number;
  reserve_values(len: number): number;
  percentile_pair(): number;
}

let cached: AcceleratorExports | null | undefined;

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
      if (!(exports.memory instanceof WebAssembly.Memory) || exports.memory.buffer.byteLength > 4 * 1024 * 1024 ||
        typeof exports.abi_version !== "function" || exports.abi_version() !== 1 ||
        typeof exports.reserve_values !== "function" || typeof exports.percentile_pair !== "function") {
        throw new Error("Incompatible accelerator ABI");
      }
      cached = exports;
    } else cached = null;
  }
  if (!cached && mode === "rust") throw new Error("Rust accelerator is unavailable; run npm run build:rust");
  return cached;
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

