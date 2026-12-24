import { DatabaseSync } from "node:sqlite";
import type { StatementSync } from "node:sqlite";
import { createHash } from "node:crypto";
import type { JsonObject, RegisteredTool, ToolDefinition, ToolSummary } from "./types.ts";
import { accelerator } from "./accelerator.ts";
import { buildRankIndex } from "./catalog-index.ts";

const SERVER_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const TOOL_NAME = /^[a-zA-Z0-9_.-]{1,128}$/;
const MAX_SCHEMA_BYTES = 64 * 1024;

export function toolId(server: string, name: string): string {
  if (!SERVER_ID.test(server) || !TOOL_NAME.test(name)) throw new Error("Invalid server or tool name");
  return `${server}:${name}`;
}
export function toolAlias(id:string):string{
  const [server,name]=id.split(":");
  const hint=`${server}_${name}`.replace(/[^A-Za-z0-9_]/g,"_").slice(0,55);
  return `bb_${hint}_${createHash("sha256").update(id).digest("hex")}`;
}

function encodeSchema(schema: JsonObject): string {
  if (!schema || Array.isArray(schema) || typeof schema !== "object") throw new Error("Invalid schema");
  const json = JSON.stringify(schema);
  if (Buffer.byteLength(json) > MAX_SCHEMA_BYTES) throw new Error("Schema exceeds size limit");
  return json;
}

interface ToolRow {
  id: string;
  server: string;
  name: string;
  description: string;
  input_schema: string;
  output_schema: string | null;
  tags: string;
  groups: string;
}
type SummaryRow = Omit<ToolSummary, "tags" | "groups"> & {tags: string; groups: string};

function parseRow(row: ToolRow): RegisteredTool {
  return {
    id: row.id, server: row.server, name: row.name, description: row.description,
    inputSchema: JSON.parse(row.input_schema) as JsonObject,
    tags: JSON.parse(row.tags) as string[], groups: JSON.parse(row.groups) as string[],
    ...(row.output_schema ? { outputSchema: JSON.parse(row.output_schema) as JsonObject } : {}),
  };
}

function tokens(query: string): string[] {
  return [...new Set((query.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []))].slice(0, 16);
}

/** Local persistent catalog; no credentials or runtime connections are stored here. */
export class ToolRegistry {
  #db: DatabaseSync;
  #getTool: StatementSync;
  #versionCheck?: StatementSync;
  #indexVersion?: number;
  #rankIndex?: ReturnType<typeof buildRankIndex>;
  #matchIds: StatementSync;
  #grantedIds: StatementSync;
  #metadata: StatementSync;
  #snapshots = new Map<string, string>();
  #snapshotVersion?: number;
  constructor(path = ":memory:") {
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS tools (
        id TEXT PRIMARY KEY, server TEXT NOT NULL, name TEXT NOT NULL,
        description TEXT NOT NULL, input_schema TEXT NOT NULL, output_schema TEXT,
        tags TEXT NOT NULL DEFAULT '[]', groups TEXT NOT NULL DEFAULT '[]'
      );
      CREATE INDEX IF NOT EXISTS tools_server ON tools(server);
    `);
    // Migrate the original prototype catalog, if present, without losing the tools.
    const columns = this.#db.prepare("PRAGMA table_info(tools)").all();
    for (const key of ["tags", "groups"]) {
      if (!columns.some(column => column.name === key)) this.#db.exec(`ALTER TABLE tools ADD COLUMN ${key} TEXT NOT NULL DEFAULT '[]'`);
    }
    const searchColumns = this.#db.prepare("PRAGMA table_info(tool_search)").all();
    if (!searchColumns.some(column => column.name === "tags")) this.#db.exec(`
      BEGIN IMMEDIATE;
      DROP TABLE IF EXISTS tool_search;
      CREATE VIRTUAL TABLE tool_search USING fts5(id UNINDEXED, server, name, description, tags, groups);
      INSERT INTO tool_search SELECT id, server, name, description, tags, groups FROM tools;
      COMMIT;
    `);
    this.#getTool = this.#db.prepare("SELECT * FROM tools WHERE id = ?");
    this.#metadata = this.#db.prepare("SELECT id, server, name, description, tags, groups FROM tools");
    this.#matchIds = this.#db.prepare("SELECT id FROM tool_search WHERE tool_search MATCH ? AND id IN (SELECT value FROM json_each(?))");
    this.#grantedIds = this.#db.prepare("SELECT id FROM tools WHERE id IN (SELECT value FROM json_each(?))");
    if (path !== ":memory:") this.#versionCheck = this.#db.prepare("PRAGMA data_version");
  }

  /** One atomic snapshot per upstream. A failed refresh preserves the old snapshot. */
  replaceServer(server: string, definitions: readonly ToolDefinition[]): void {
    if (!SERVER_ID.test(server)) throw new Error("Invalid server id");
    if (definitions.length > 10_000) throw new Error("Catalog exceeds size limit");
    const prepared = definitions.map((tool) => {
      const id = toolId(server, tool.name);
      const description = tool.description ?? "";
      if (typeof description !== "string" || Buffer.byteLength(description) > 16_384) {
        throw new Error("Description exceeds size limit or is invalid");
      }
      if (tool.inputSchema?.type !== "object") throw new Error("Tool inputs require an object schema");
      const labels = (values: string[] | undefined) => {
        if (values === undefined) return [];
        if (!Array.isArray(values) || values.length > 32 || values.some(v => typeof v !== "string" || v.length > 64)) throw new Error("Invalid labels");
        return [...new Set(values)];
      };
      return { id, name: tool.name, description, input: encodeSchema(tool.inputSchema),
        output: tool.outputSchema ? encodeSchema(tool.outputSchema) : null,
        tags: labels(tool.tags), groups: labels(tool.groups) };
    });
    if (new Set(prepared.map((tool) => tool.id)).size !== prepared.length) throw new Error("Duplicate tool name");
    const digest = createHash("sha256");
    for (const tool of prepared) digest.update(`${JSON.stringify(tool)}\n`);
    const signature = digest.digest("hex");

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const version = Number(this.#versionCheck?.get()?.data_version ?? 0);
      if (this.#snapshotVersion !== version) {
        this.#snapshots.clear();
        this.#snapshotVersion = version;
      }
      if (this.#snapshots.get(server) === signature) {
        this.#db.exec("COMMIT");
        return;
      }
      this.#db.prepare("DELETE FROM tool_search WHERE server = ?").run(server);
      this.#db.prepare("DELETE FROM tools WHERE server = ?").run(server);
      const insert = this.#db.prepare("INSERT INTO tools VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
      const index = this.#db.prepare("INSERT INTO tool_search VALUES (?, ?, ?, ?, ?, ?)");
      for (const tool of prepared) {
        insert.run(tool.id, server, tool.name, tool.description, tool.input, tool.output, JSON.stringify(tool.tags), JSON.stringify(tool.groups));
        index.run(tool.id, server, tool.name, tool.description, tool.tags.join(" "), tool.groups.join(" "));
      }
      this.#db.exec("COMMIT");
      this.#rankIndex = undefined;
      if (this.#snapshots.size >= 64 && !this.#snapshots.has(server)) this.#snapshots.clear();
      this.#snapshots.set(server, signature);
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  get(id: string): RegisteredTool | undefined {
    const row = this.#getTool.get(id) as unknown as ToolRow | undefined;
    return row && parseRow(row);
  }

  listGranted(grantedIds: readonly string[]): RegisteredTool[] {
    if (grantedIds.length === 0) return [];
    const rows = this.#db.prepare("SELECT * FROM tools WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id").all(JSON.stringify(grantedIds)) as unknown as ToolRow[];
    return rows.map(parseRow);
  }

  /** SQL filters the trusted grant list before materializing any results. */
  search(query: string, grantedIds: readonly string[], limit = 10, filters: {server?:string;group?:string} = {}): ToolSummary[] {
    if (typeof query !== "string" || query.length > 256 || !Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new Error("Invalid search parameters (query <= 256, limit 1..50)");
    }
    if (grantedIds.length === 0) return [];
    const terms = tokens(query);
    const allowed = JSON.stringify(grantedIds);
    const match = terms.map(term => `"${term}"*`).join(" OR ");
    if (grantedIds.length >= 128 && accelerator()) {
      const version = Number(this.#versionCheck?.get()?.data_version ?? 0);
      if (this.#indexVersion !== version) this.#rankIndex = undefined;
      if (this.#rankIndex !== null) {
        const ids = (terms.length ? this.#matchIds.all(match, allowed) : this.#grantedIds.all(allowed)) as {id: string}[];
        if (!ids.length) return [];
        if (this.#rankIndex === undefined && ids.length >= 128) {
          this.#rankIndex = buildRankIndex(this.#metadata.iterate() as unknown as Iterable<SummaryRow>);
          this.#indexVersion = version;
        }
        if (this.#rankIndex && Number(this.#versionCheck?.get()?.data_version ?? 0) === version) {
          const result = this.#rankIndex.rank(ids, query, terms, limit, filters);
          if (result !== null) return result;
        }
      }
    }
    // Expose no global BM25 statistics: rank only the authorized matches locally.
    const raw = (terms.length ? this.#db.prepare(`
      SELECT t.id, t.server, t.name, t.description, t.tags, t.groups FROM tool_search
      JOIN tools t ON t.id = tool_search.id
      WHERE tool_search MATCH ? AND tool_search.id IN (SELECT value FROM json_each(?))
    `).all(match, allowed) : this.#db.prepare(`
      SELECT id, server, name, description, tags, groups FROM tools WHERE id IN (SELECT value FROM json_each(?))
    `).all(allowed)) as unknown as SummaryRow[];
    const normalizedQuery = query.toLowerCase();
    const ranked: {tool: ToolSummary; score: number}[] = [];
    for (const row of raw) {
      if (filters.server !== undefined && row.server !== filters.server) continue;
      const groups = JSON.parse(row.groups) as string[];
      if (filters.group !== undefined && !groups.includes(filters.group)) continue;
      const tags = JSON.parse(row.tags) as string[];
      const name = row.name.toLowerCase();
      const description = row.description.toLowerCase();
      const server = row.server.toLowerCase();
      const lowerTags = tags.map(tag => tag.toLowerCase());
      const lowerGroups = groups.map(group => group.toLowerCase());
      let score = name === normalizedQuery ? 100 : 0;
      for (const term of terms) {
        score += (name.includes(term) ? 8 : 0) + (description.includes(term) ? 2 : 0) +
          (lowerTags.some(tag => tag.includes(term)) ? 5 : 0) +
          (lowerGroups.some(group => group.includes(term)) ? 3 : 0) +
          (server.includes(term) ? 1 : 0);
      }
      ranked.push({tool: {id: row.id, server: row.server, name: row.name, description: row.description, tags, groups}, score});
    }
    return ranked.sort((a,b)=>b.score-a.score||a.tool.id.localeCompare(b.tool.id))
      .slice(0, limit).map(({tool}) => ({ ...tool, description: tool.description.slice(0, 320) }));
  }

  /** Administrator-only metadata page, without materializing tool schemas. */
  catalog(servers:readonly string[],query:string,after:string,limit:number){
    const filter="server IN (SELECT value FROM json_each(?)) AND (instr(lower(id),lower(?))>0 OR instr(lower(description),lower(?))>0)";
    const args=[JSON.stringify(servers),query,query];
    const total=Number(this.#db.prepare(`SELECT count(*) AS total FROM tools WHERE ${filter}`).get(...args)?.total??0);
    const rows=this.#db.prepare(`SELECT id,server,name,substr(description,1,320) AS description,tags,groups FROM tools WHERE ${filter} AND id>? ORDER BY id LIMIT ?`).all(...args,after,limit+1) as unknown as (Omit<ToolSummary,"tags"|"groups">&{tags:string;groups:string})[];
    const items=rows.slice(0,limit).map(row=>({...row,tags:JSON.parse(row.tags) as string[],groups:JSON.parse(row.groups) as string[]}));
    return {total,items,next:rows.length>limit?items.at(-1)!.id:null};
  }

  close(): void { this.#rankIndex = undefined; this.#db.close(); }
}
