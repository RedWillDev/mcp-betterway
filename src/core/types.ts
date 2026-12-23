export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export interface ToolDefinition {
  name: string;
  description?: string;
  inputSchema: JsonObject;
  outputSchema?: JsonObject;
}

export interface RegisteredTool extends ToolDefinition {
  id: string;
  server: string;
}

export type Effect = "read" | "write" | "destructive";
export interface Grant {
  toolId: string;
  effect: Effect;
}

export interface ToolSummary {
  id: string;
  server: string;
  name: string;
  description: string;
}

/** Local, trusted adapters, not data returned by an untrusted MCP server. */
export interface ToolAdapter {
  call(name: string, args: JsonObject, signal: AbortSignal): Promise<Json>;
}

/** Must implement the tool's full input schema; unsupported schemas must reject. */
export type ArgumentValidator = (schema: JsonObject, args: JsonObject) => boolean;
