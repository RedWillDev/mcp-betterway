import type { McpWireResult } from "./wire-result.ts";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export interface ToolDefinition {
  name: string;
  description?: string;
  inputSchema: JsonObject;
  outputSchema?: JsonObject;
  /** Tags and groups are assigned by the trusted local configuration, not MCP metadata. */
  tags?: string[];
  groups?: string[];
}

export interface RegisteredTool extends ToolDefinition {
  id: string;
  server: string;
}

export type Effect = "read" | "write" | "destructive";
export interface Grant {
  toolId: string;
  effect: Effect;
  direct?: boolean;
}

export interface ToolSummary {
  id: string;
  server: string;
  name: string;
  description: string;
  tags: string[];
  groups: string[];
}

/** Local, trusted adapters, not data returned by an untrusted MCP server. */
export interface ToolAdapter {
  call(name: string, args: JsonObject, signal: AbortSignal, tool?: RegisteredTool): Promise<Json | McpWireResult>;
}

/** Must implement the tool's full input schema; unsupported schemas must reject. */
export type ArgumentValidator = (schema: JsonObject, args: JsonObject) => boolean;
