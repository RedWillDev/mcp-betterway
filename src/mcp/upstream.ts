import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { Config, UpstreamConfig } from "../config.ts";
import { metadataFor } from "../config.ts";
import type {
  JsonObject,
  ToolAdapter,
  ToolDefinition,
  RegisteredTool,
} from "../core/types.ts";
import type { ToolRegistry } from "../core/registry.ts";
import { toolId } from "../core/registry.ts";
import type { IncidentLog, IncidentReason } from "../core/observability.ts";
import { createOutputValidator, isSupportedSchema } from "./validator.ts";
import { VERSION } from "../version.ts";
import { McpWireResult } from "../core/wire-result.ts";
import { fetchContent, type ContentSnapshot } from "./content.ts";
import { OAuthSession } from "./oauth.ts";

interface State {
  oauth?:OAuthSession;
  content?:ContentSnapshot;
  contentRevision?:number;
  config: UpstreamConfig;
  client?: Client;
  pending?: Promise<void>;
  failures: number;
  nextRetry: number;
  state: "offline" | "ready";
  tools: number;
  rejectedTools: number;
  lastRefresh: number | null;
  expired?: boolean;
  expiryTimer?: ReturnType<typeof setTimeout>;
  notificationTimer?: ReturnType<typeof setTimeout>;
}
const TIMEOUT = 10_000;
const MAX_RESPONSE = 4 * 1024 * 1024,
  MAX_CATALOG = 8 * 1024 * 1024;
function secret(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error("Required upstream credential is missing");
  return value;
}

/** Limit decoded HTTP bodies before SDK JSON/SSE parsing, including chunked responses. */
const boundedFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, { ...init, redirect: "error" });
  if (!response.body) return response;
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE) {
    await response.body.cancel();
    throw new Error("Upstream response exceeds size limit");
  }
  let bytes = 0;
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > MAX_RESPONSE)
          throw new Error("Upstream response exceeds size limit");
        controller.enqueue(chunk);
      },
    }),
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
};

function transport(config: UpstreamConfig,oauth?:OAuthSession) {
  if (config.transport === "stdio") {
    const env = Object.fromEntries(
      config.envFrom.map((name) => [name, secret(name)]),
    );
    return new StdioClientTransport({
      command: config.command,
      args: config.args,
      cwd: config.cwd,
      env,
      stderr: "ignore",
      maxBufferSize: 4 * 1024 * 1024,
    });
  }
  const headers: Record<string, string> = config.tokenEnv
    ? { Authorization: `Bearer ${secret(config.tokenEnv)}` }
    : {};
  return new StreamableHTTPClientTransport(new URL(config.url), {
    requestInit: { headers, redirect: "error" },
    ...(oauth?{authProvider:{token:()=>oauth.token()}}:{}),
    fetch: oauth ? async(input,init)=>{
      if(new URL(input instanceof Request?input.url:input).href!==config.url)throw new Error("OAuth resource mismatch");
      const response=await boundedFetch(input,init);
      if(response.status===401)oauth.invalidate(new Headers(init?.headers).get("authorization"));
      return response;
    } : boundedFetch,
  });
}

/** Manages MCP sessions, paginated lists, notifications and bounded retry polling. */
export class Upstreams {
  #config: Config;
  #registry: ToolRegistry;
  #states = new Map<string, State>();
  #timer?: ReturnType<typeof setInterval>;
  #closed = false;
  #incidents?: IncidentLog;
  #activeRefresh = 0;
  #refreshQueue: (() => void)[] = [];
  #outputValidator = createOutputValidator();
  constructor(config: Config, registry: ToolRegistry, incidents?: IncidentLog) {
    this.#config = config;
    this.#registry = registry;
    this.#incidents = incidents;
    for (const [name, server] of Object.entries(config.servers)) {
      // Stale tools from a previous process must never be exposed before negotiation.
      registry.replaceServer(name, []);
      this.#states.set(name, {
        config: server,
        failures: 0,
        nextRetry: 0,
        state: "offline",
        tools: 0,
        rejectedTools: 0,
        lastRefresh: null,
      });
    }
  }
  adapters(): Map<string, ToolAdapter> {
    return new Map(
      [...this.#states.keys()].map((server) => [
        server,
        {
          call: (name, args, signal, tool) =>
            this.#call(server, name, args, signal, tool),
        },
      ]),
    );
  }
  async start() {
    for (const [name, state] of this.#states) this.#scheduleExpiry(name, state);
    await Promise.all(
      [...this.#states.keys()].map((name) => this.refresh(name)),
    );
    this.#timer = setInterval(() => {
      void Promise.all(
        [...this.#states.keys()].map((name) => this.refresh(name)),
      );
    }, this.#config.pollIntervalMs);
    this.#timer.unref();
  }
  health() {
    return [...this.#states].map(([server, s]) => ({
      server,
      state: s.state,
      tools: s.tools,
      rejectedTools: s.rejectedTools,
      lastRefresh: s.lastRefresh,
      failures: s.failures,
    }));
  }
  #offline(name: string, s: State, reason: IncidentReason) {
    s.content=undefined;
    if (s.state !== "offline" || s.tools)
      this.#registry.replaceServer(name, []);
    s.state = "offline";
    s.tools = 0;
    s.rejectedTools = 0;
    this.#incidents?.offline(name, reason);
  }
  async #expire(name: string, s: State) {
    if (s.expired) return;
    s.expired = true;
    const client = s.client;
    s.client = undefined;
    this.#offline(name, s, "credentials_expired");
    await client?.close().catch(() => {});
  }
  #expired(s: State) {
    return (
      s.config.credentialsExpireAt !== undefined &&
      Date.now() >= s.config.credentialsExpireAt
    );
  }
  #scheduleExpiry(name: string, s: State) {
    if (this.#closed || s.expired || s.config.credentialsExpireAt === undefined)
      return;
    const remaining = s.config.credentialsExpireAt - Date.now();
    if (remaining <= 0) {
      void this.#expire(name, s);
      return;
    }
    s.expiryTimer = setTimeout(
      () => this.#scheduleExpiry(name, s),
      Math.min(remaining, 2_147_483_647),
    );
    s.expiryTimer.unref();
  }
  #scheduleNotification(name:string,s:State){
    if(this.#closed||s.expired||s.notificationTimer)return;
    s.notificationTimer=setTimeout(()=>{
      s.notificationTimer=undefined;
      if(s.pending){void s.pending.then(()=>this.#scheduleNotification(name,s),()=>this.#scheduleNotification(name,s));return;}
      void this.refresh(name);
    },500);
    s.notificationTimer.unref();
  }
  async refresh(name: string): Promise<void> {
    const s = this.#states.get(name);
    if (!s || this.#closed) return;
    if (this.#expired(s)) {
      await this.#expire(name, s);
      return;
    }
    if (Date.now() < s.nextRetry) return;
    if (s.pending) {
      await s.pending;
      return;
    }
    s.pending = this.#limitedRefresh(name, s).finally(() => {
      s.pending = undefined;
    });
    await s.pending;
  }
  async #limitedRefresh(name: string, s: State) {
    if (this.#activeRefresh < 8) this.#activeRefresh++;
    else await new Promise<void>((resolve) => this.#refreshQueue.push(resolve));
    try {
      if (!this.#closed && !s.expired) await this.#refresh(name, s);
    } finally {
      const next = this.#refreshQueue.shift();
      if (next) next();
      else this.#activeRefresh--;
    }
  }
  async #catalog(
    name: string,
    client: Client,
  ): Promise<{ definitions: ToolDefinition[]; rejectedTools: number }> {
    if (!client.getServerCapabilities()?.tools)
      return { definitions: [], rejectedTools: 0 };
    const definitions: ToolDefinition[] = [],
      seen = new Set<string>(),
      names = new Set<string>();
    const rules=new Map(this.#config.tools.map(rule=>[rule.id,rule]));
    let bytes = 0,
      count = 0,
      cursor: string | undefined;
    const signal = AbortSignal.timeout(30_000);
    for (let page = 0; page < 64; page++) {
      const result = await client.request(
        {
          method: "tools/list",
          ...(cursor === undefined ? {} : { params: { cursor } }),
        },
        { signal, timeout: TIMEOUT },
      );
      bytes += Buffer.byteLength(JSON.stringify(result));
      count += result.tools.length;
      if (bytes > MAX_CATALOG || count > 10_000)
        throw new Error("Upstream catalog exceeds size limit");
      for (const tool of result.tools) {
        if (names.has(tool.name))
          throw new Error("Duplicate upstream tool name");
        names.add(tool.name);
        // One incompatible schema must not expose unsafe declarations or hide other safe tools.
        if (
          tool.inputSchema.type !== "object" ||
          !isSupportedSchema(tool.inputSchema) ||
          (tool.outputSchema &&
            (tool.outputSchema.type !== "object" ||
              !isSupportedSchema(tool.outputSchema)))
        )
          continue;
        try {
          toolId(name, tool.name);
        } catch {
          continue;
        }
        if (tool.description && Buffer.byteLength(tool.description) > 16_384)
          continue;
        definitions.push(
          metadataFor(
            this.#config,
            name,
            JSON.parse(
              JSON.stringify({
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema,
                outputSchema: tool.outputSchema,
              }),
            ) as ToolDefinition,rules,
          ),
        );
      }
      cursor = result.nextCursor;
      if (cursor === undefined)
        return { definitions, rejectedTools: count - definitions.length };
      if (cursor.length > 4096 || seen.has(cursor))
        throw new Error("Invalid upstream catalog cursor");
      seen.add(cursor);
    }
    throw new Error("Upstream catalog page limit exceeded");
  }
  async #refresh(name: string, s: State) {
    try {
      if (!s.client) {
        const client = new Client(
          { name: "mcp-betterway", version: VERSION },
          { listMaxPages: 64, jsonSchemaValidator: this.#outputValidator },
        );
        s.client = client;
        client.onclose = () => {
          if (s.client !== client) return;
          s.client = undefined;
          if (!this.#closed) this.#offline(name, s, "connection_closed");
        };
        client.setNotificationHandler(
          "notifications/tools/list_changed",
          () => {
            if(s.client===client)this.#scheduleNotification(name,s);
          },
        );
        for(const kind of ["resources","prompts"] as const){
          if(this.#config[kind]?.some(rule=>rule.server===name))
            client.setNotificationHandler(`notifications/${kind}/list_changed`,()=>{
              if(s.client===client){s.content=undefined;s.contentRevision=(s.contentRevision??0)+1;this.#scheduleNotification(name,s);}
            });
        }
        if(s.config.transport==="http"&&s.config.oauth)
          s.oauth??=new OAuthSession(name,s.config.url,s.config.oauth,this.#config.database);
        await client.connect(transport(s.config,s.oauth), { timeout: TIMEOUT });
      }
      const client = s.client;
      const { definitions, rejectedTools } = await this.#catalog(name, client);
      const revision=s.contentRevision;
      const content=await fetchContent(this.#config,name,client).catch(()=>undefined);
      if (this.#closed || s.client !== client) return;
      if (this.#expired(s)) {
        await this.#expire(name, s);
        return;
      }
      this.#registry.replaceServer(name, definitions);
      if(revision===s.contentRevision)s.content=content;
      s.tools = definitions.length;
      s.rejectedTools = rejectedTools;
      s.state = "ready";
      s.lastRefresh = Date.now();
      s.failures = 0;
      s.nextRetry = 0;
      this.#incidents?.ready(name);
    } catch {
      if (s.expired || this.#closed) return;
      const client = s.client;
      s.client = undefined;
      s.failures++;
      s.nextRetry =
        Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(6, s.failures));
      this.#offline(name, s, "refresh_failed");
      await client?.close().catch(() => {});
    }
  }
  content(server:string){
    const s=this.#states.get(server);
    if(this.#closed||!s?.client||!s.content||s.state!=="ready"||this.#expired(s))return undefined;
    return {client:s.client,snapshot:s.content};
  }
  async #call(
    server: string,
    name: string,
    args: JsonObject,
    signal: AbortSignal,
    expected?: RegisteredTool,
  ): Promise<McpWireResult> {
    const s = this.#states.get(server);
    if (s && this.#expired(s)) {
      await this.#expire(server, s);
      throw new Error("Upstream credentials expired");
    }
    if (!s?.client || s.state !== "ready")
      throw new Error("Upstream unavailable");
    const current = this.#registry.get(toolId(server, name));
    if (
      !current ||
      !expected ||
      JSON.stringify(current.inputSchema) !==
        JSON.stringify(expected.inputSchema) ||
      JSON.stringify(current.outputSchema) !==
        JSON.stringify(expected.outputSchema)
    )
      throw new Error("Upstream schema changed");
    const definition = {
      name,
      inputSchema: { ...expected.inputSchema, type: "object" as const },
      ...(expected.outputSchema
        ? {
            outputSchema: { ...expected.outputSchema, type: "object" as const },
          }
        : {}),
    };
    const result = await s.client.callTool(
      { name, arguments: args },
      { signal, timeout: TIMEOUT, toolDefinition: definition },
    );
    // Drop protocol metadata rather than making it model-visible. Preserve result content and isError.
    const content = result.content.map((item) => {
      const copy = { ...item };
      delete copy._meta;
      return copy;
    });
    return new McpWireResult({
      content,
      structuredContent: result.structuredContent,
      isError: result.isError,
    });
  }
  async close() {
    this.#closed = true;
    clearInterval(this.#timer);
    for (const s of this.#states.values()){clearTimeout(s.expiryTimer);clearTimeout(s.notificationTimer);}
    await Promise.all([...this.#states.values()].map((s) => s.pending));
    await Promise.all(
      [...this.#states.values()].map((s) => s.client?.close().catch(() => {})),
    );
  }
}
