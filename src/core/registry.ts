import { DatabaseSync } from "node:sqlite";
import type { JsonObject, RegisteredTool, ToolDefinition, ToolSummary } from "./types.ts";

const SERVER_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const TOOL_NAME = /^[a-zA-Z0-9_.-]{1,128}$/;
const MAX_SCHEMA_BYTES = 64 * 1024;

export function toolId(server: string, name: string): string {
  if (!SERVER_ID.test(server) || !TOOL_NAME.test(name)) throw new Error("Invalid server or tool name");
  return `${server}:${name}`;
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
}

function parseRow(row: ToolRow): RegisteredTool {
  return {
    id: row.id, server: row.server, name: row.name, description: row.description,
    inputSchema: JSON.parse(row.input_schema) as JsonObject,
    ...(row.output_schema ? { outputSchema: JSON.parse(row.output_schema) as JsonObject } : {}),
  };
}

function tokens(query: string): string[] {
  return [...new Set((query.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []))].slice(0, 16);
}

/** Local persistent catalog; no credentials or runtime connections are stored here. */
export class ToolRegistry {
  #db: DatabaseSync;
  constructor(path = ":memory:") {
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS tools (
        id TEXT PRIMARY KEY, server TEXT NOT NULL, name TEXT NOT NULL,
        description TEXT NOT NULL, input_schema TEXT NOT NULL, output_schema TEXT
      );
      CREATE INDEX IF NOT EXISTS tools_server ON tools(server);
      CREATE VIRTUAL TABLE IF NOT EXISTS tool_search USING fts5(id UNINDEXED, server, name, description);
    `);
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
      return { id, name: tool.name, description, input: encodeSchema(tool.inputSchema),
        output: tool.outputSchema ? encodeSchema(tool.outputSchema) : null };
    });
    if (new Set(prepared.map((tool) => tool.id)).size !== prepared.length) throw new Error("Duplicate tool name");

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.prepare("DELETE FROM tool_search WHERE server = ?").run(server);
      this.#db.prepare("DELETE FROM tools WHERE server = ?").run(server);
      const insert = this.#db.prepare("INSERT INTO tools VALUES (?, ?, ?, ?, ?, ?)");
      const index = this.#db.prepare("INSERT INTO tool_search VALUES (?, ?, ?, ?)");
      for (const tool of prepared) {
        insert.run(tool.id, server, tool.name, tool.description, tool.input, tool.output);
        index.run(tool.id, server, tool.name, tool.description);
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  get(id: string): RegisteredTool | undefined {
    const row = this.#db.prepare("SELECT * FROM tools WHERE id = ?").get(id) as unknown as ToolRow | undefined;
    return row && parseRow(row);
  }

  /** SQL filters the trusted grant list before materializing any results. */
  search(query: string, grantedIds: readonly string[], limit = 10): ToolSummary[] {
    if (typeof query !== "string" || query.length > 256 || !Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new Error("Invalid search parameters (query <= 256, limit 1..50)");
    }
    if (grantedIds.length === 0) return [];
    const terms = tokens(query);
    const allowed = JSON.stringify(grantedIds);
    // Expose no global BM25 statistics: rank only the authorized matches locally.
    const rows = (terms.length ? this.#db.prepare(`
      SELECT t.id, t.server, t.name, t.description FROM tool_search
      JOIN tools t ON t.id = tool_search.id
      WHERE tool_search MATCH ? AND t.id IN (SELECT value FROM json_each(?))
    `).all(terms.map((term) => `"${term}"*`).join(" OR "), allowed) : this.#db.prepare(`
      SELECT id, server, name, description FROM tools WHERE id IN (SELECT value FROM json_each(?))
    `).all(allowed)) as unknown as ToolSummary[];
    const score = (tool: ToolSummary) => {
      const name = tool.name.toLowerCase();
      const description = tool.description.toLowerCase();
      return (name === query.toLowerCase() ? 100 : 0) + terms.reduce((sum, term) =>
        sum + (name.includes(term) ? 8 : 0) + (description.includes(term) ? 2 : 0) +
          (tool.server.toLowerCase().includes(term) ? 1 : 0), 0);
    };
    return rows.sort((a, b) => score(b) - score(a) || a.id.localeCompare(b.id))
      .slice(0, limit).map((tool) => ({ ...tool, description: tool.description.slice(0, 320) }));
  }

  close(): void { this.#db.close(); }
}
