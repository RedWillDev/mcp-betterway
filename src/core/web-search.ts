import type { WebSearchConfig, WebSearchProviderConfig } from "../config.ts";
import { GatewayError } from "./errors.ts";
import type { Gateway } from "./gateway.ts";
import type { Json, JsonObject } from "./types.ts";

export const WEB_SEARCH_NAME = "universal.web_search";
const webSearchTool = {
  name: WEB_SEARCH_NAME,
  description: "Search the web using an authorized provider. Auto ranks providers by configured estimated cost; explicit provider selection never falls back.",
  inputSchema: {
    type: "object" as const,
    properties: {
      query: {type: "string", minLength: 1, maxLength: 500},
      limit: {type: "integer", minimum: 1, maximum: 10},
      provider: {type: "string", minLength: 1, maxLength: 64},
    },
    required: ["query"], additionalProperties: false,
  },
  outputSchema: {
    type: "object" as const,
    properties: {
      provider: {type: "string"}, toolId: {type: "string"},
      reason: {type: "string", enum: ["explicit", "configured_cost", "fallback"]},
      results: {type: "array", maxItems: 10, items: {type: "object", properties: {
        title: {type: "string"}, url: {type: "string"}, snippet: {type: "string"},
      }, required: ["title", "url", "snippet"], additionalProperties: false}},
      attempts: {type: "array", maxItems: 2, items: {type: "object", properties: {
        provider: {type: "string"}, toolId: {type: "string"}, estimatedCostMicrosUsd: {type: ["integer", "null"]},
        durationMs: {type: "integer"}, outcome: {type: "string"},
      }, required: ["provider", "toolId", "estimatedCostMicrosUsd", "durationMs", "outcome"], additionalProperties: false}},
    },
    required: ["provider", "toolId", "reason", "results", "attempts"], additionalProperties: false,
  },
};

interface SearchHit { title: string; url: string; snippet: string }
interface SearchAttempt {
  provider: string;
  toolId: string;
  estimatedCostMicrosUsd: number | null;
  durationMs: number;
  outcome: string;
}
interface SearchResult {
  provider: string;
  toolId: string;
  reason: "explicit" | "configured_cost" | "fallback";
  results: SearchHit[];
  attempts: SearchAttempt[];
}

function record(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function hit(title: unknown, url: unknown, snippet: unknown): SearchHit | undefined {
  if(typeof title !== "string" || typeof url !== "string" || !title.trim() || url.length > 2000) return;
  try {
    const parsed = new URL(url);
    if(!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.href.length>2000) return;
    return {title: title.trim().slice(0, 300), url: parsed.href, snippet: typeof snippet === "string" ? snippet.trim().slice(0, 1000) : ""};
  } catch { return; }
}

function providerArguments(adapter: WebSearchProviderConfig["adapter"], query: string, limit: number): JsonObject {
  return adapter === "exa" ? {query, objective: query, numResults: limit} : {query, page: 1};
}

function normalize(adapter: WebSearchProviderConfig["adapter"], raw: Json, limit: number): SearchHit[] {
  const result = record(raw);
  const failure = () => new GatewayError("UPSTREAM_ERROR", "Web search provider returned an unsupported result");
  if(!result || result.isError === true) throw failure();
  const hits: SearchHit[] = [];
  if(adapter === "purili") {
    const rows = record(result.structuredContent)?.results;
    if(!Array.isArray(rows)) throw failure();
    for(const row of rows) {
      const item = record(row);
      const normalized = item && hit(item.title, item.url, item.description);
      if(normalized) hits.push(normalized);
    }
    if(rows.length && !hits.length) throw failure();
  } else {
    if(!Array.isArray(result.content)) throw failure();
    for(const block of result.content) {
      const item = record(block);
      if(item?.type !== "text" || typeof item.text !== "string") continue;
      const matches = [...item.text.matchAll(/^Title: ([^\r\n]+)\r?\nURL: ([^\r\n]+)\r?\n/gm)];
      for(const [index, match] of matches.entries()) {
        const snippet = item.text.slice(match.index! + match[0].length, matches[index + 1]?.index ?? item.text.length);
        const normalized = hit(match[1], match[2], snippet.replace(/^(?:Published:.*\r?\n)?(?:Author:.*\r?\n)?(?:Highlights:\r?\n)?/, ""));
        if(normalized) hits.push(normalized);
      }
    }
    if(result.content.length && !hits.length) throw failure();
  }
  const unique = new Map<string, SearchHit>();
  for(const item of hits) {
    if(!unique.has(item.url)) unique.set(item.url, item);
    if(unique.size===limit) break;
  }
  return [...unique.values()];
}

const fallbackCodes = new Set(["NOT_AVAILABLE", "UPSTREAM_ERROR", "TIMEOUT", "OUTPUT_TOO_LARGE"]);

/** A read-only adapter over the same gateway, policy, validator, quota and audit as native calls. */
export class WebSearchRouter {
  #gateway: Gateway;
  #config: WebSearchConfig;
  constructor(gateway: Gateway, config: WebSearchConfig) {
    this.#gateway = gateway;
    this.#config = config;
  }

  #authorized() {
    return this.#config.providers.filter(provider => this.#gateway.hasReadGrant(provider.toolId));
  }

  tool() {
    const providers = this.#authorized();
    if(!providers.length) return undefined;
    return {...webSearchTool, inputSchema: {...webSearchTool.inputSchema, properties: {
      ...webSearchTool.inputSchema.properties,
      provider: {...webSearchTool.inputSchema.properties.provider, enum: ["auto", ...providers.map(p => p.id)]},
    }}};
  }

  async search(args: unknown, signal?: AbortSignal): Promise<SearchResult> {
    const input = record(args);
    if(!input || Object.keys(input).some(key => !["query", "limit", "provider"].includes(key)) ||
      typeof input.query !== "string" || !input.query.trim() || input.query.length > 500 ||
      (input.limit !== undefined && (typeof input.limit !== "number" || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > 10)) ||
      (input.provider !== undefined && (typeof input.provider !== "string" || !input.provider.length || input.provider.length > 64))) {
      throw new GatewayError("INVALID_ARGUMENTS", "Invalid web search arguments");
    }
    const query = input.query.trim(), limit = input.limit ?? 5, requested = input.provider ?? "auto";
    const automatic = requested === "auto";
    const candidates = this.#authorized().filter(p => automatic || p.id === requested)
      .sort((a,b) => (a.estimatedCostMicrosUsd ?? Number.MAX_SAFE_INTEGER) - (b.estimatedCostMicrosUsd ?? Number.MAX_SAFE_INTEGER));
    if(!candidates.length) throw new GatewayError("NOT_AVAILABLE", "Web search provider not available");
    // At most two attempts; an explicit choice never forwards the query to another provider.
    const attempts: SearchAttempt[] = [];
    const maximum = automatic && this.#config.allowFallback ? 2 : 1;
    for(const provider of candidates.slice(0, maximum)) {
      const start = performance.now();
      const attempt = {provider: provider.id, toolId: provider.toolId, estimatedCostMicrosUsd: provider.estimatedCostMicrosUsd};
      try {
        const raw = await this.#gateway.callTool(provider.toolId, providerArguments(provider.adapter, query, limit),signal);
        const results = normalize(provider.adapter, raw, limit);
        attempts.push({...attempt, durationMs: Math.round(performance.now()-start), outcome: "ok"});
        return {provider: provider.id, toolId: provider.toolId, reason: attempts.length > 1 ? "fallback" : automatic ? "configured_cost" : "explicit", results, attempts};
      } catch(error) {
        if(signal?.aborted || !(error instanceof GatewayError) || !fallbackCodes.has(error.code)) throw error;
        attempts.push({...attempt, durationMs: Math.round(performance.now()-start), outcome: error.code});
        if(attempts.length >= Math.min(maximum, candidates.length)) throw error;
      }
    }
    throw new GatewayError("NOT_AVAILABLE", "Web search provider not available");
  }
}
