import { newAcceleratorInstance } from "./accelerator.ts";
import type { ToolSummary } from "./types.ts";

type SummaryRow = Omit<ToolSummary, "tags" | "groups"> & {tags: string; groups: string};
const MAX_INDEX_BYTES = 8 * 1024 * 1024;
const MAX_INDEX_ROWS = 10_000;
const encoder = new TextEncoder();
const field = (value: string) => value.toLowerCase().replaceAll("\0", "\x01");

/** Index only metadata. SQLite still resolves candidates against the current profile's grants. */
export function buildRankIndex(rows: Iterable<SummaryRow>) {
  const wasm = newAcceleratorInstance();
  if (!wasm) return null;
  const records: {tool: ToolSummary; packed: string}[] = [];
  let bytes = 0;
  for (const row of rows) {
    if (records.length === MAX_INDEX_ROWS) return null;
    let tags: string[], groups: string[];
    try { tags = JSON.parse(row.tags); groups = JSON.parse(row.groups); }
    catch { return null; }
    if (!Array.isArray(tags) || !Array.isArray(groups) ||
      tags.some(tag => typeof tag !== "string") || groups.some(group => typeof group !== "string")) return null;
    const tool = {...row, tags, groups};
    const packed = [field(tool.name), field(tool.description), tool.tags.map(field).join("\x01"),
      tool.groups.map(field).join("\x01"), field(tool.server), ""].join("\0");
    bytes += Buffer.byteLength(packed);
    if (bytes > MAX_INDEX_BYTES) return null;
    records.push({tool, packed});
  }
  if (!records.length) return null;
  records.sort((a, b) => a.tool.id.localeCompare(b.tool.id));
  const start = wasm.catalog_buffer(bytes);
  if (!start) return null;
  const memory = new Uint8Array(wasm.memory.buffer, start, bytes);
  const tools: ToolSummary[] = [], ordinals = new Map<string, number>();
  let offset = 0;
  for (const {tool, packed} of records) {
    if (tools.length && tools[tools.length - 1].id.localeCompare(tool.id) === 0) return null;
    const {read, written} = encoder.encodeInto(packed, memory.subarray(offset));
    if (read !== packed.length) return null;
    offset += written;
    ordinals.set(tool.id, tools.length);
    tools.push(tool);
  }
  if (offset !== bytes || wasm.catalog_index(tools.length) !== 1) return null;

  return {
    rank(ids: readonly {id: string}[], query: string, terms: readonly string[], limit: number,
      filters: {server?: string; group?: string}): ToolSummary[] | null {
      const candidates: number[] = [];
      for (const {id} of ids) {
        const index = ordinals.get(id);
        if (index === undefined) return null;
        const tool = tools[index];
        if ((filters.server === undefined || tool.server === filters.server) &&
          (filters.group === undefined || tool.groups.includes(filters.group))) candidates.push(index);
      }
      if (!candidates.length) return [];
      // The exact name can never contain a delimiter. A search term consists only of letters or numbers.
      const encodedQuery = Buffer.from([field(query), ...terms].join("\0"));
      // Rust needs a nonempty buffer even for a query with no tokens or exact name.
      const queryBytes = encodedQuery.length ? encodedQuery : Buffer.from("\x01");
      const queryStart = wasm.catalog_query(queryBytes.length);
      const candidateStart = wasm.catalog_candidates(candidates.length);
      if (!queryStart || !candidateStart) return null;
      new Uint8Array(wasm.memory.buffer, queryStart, queryBytes.length).set(queryBytes);
      new Uint32Array(wasm.memory.buffer, candidateStart, candidates.length).set(candidates);
      const count = wasm.catalog_rank(limit);
      if (count !== Math.min(candidates.length, limit)) return null;
      const results = new Uint32Array(wasm.memory.buffer, candidateStart, count);
      const selected: ToolSummary[] = [];
      for (const position of results) {
        if (position >= candidates.length) return null;
        const tool = tools[candidates[position]];
        selected.push({...tool, description: tool.description.slice(0, 320), tags: [...tool.tags], groups: [...tool.groups]});
      }
      return selected;
    },
  };
}
