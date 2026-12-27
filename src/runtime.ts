import type { Config } from "./config.ts";
import { defaultAdministration, policyFor } from "./config.ts";
import { Gateway } from "./core/gateway.ts";
import { ToolRegistry } from "./core/registry.ts";
import { ApprovalQueue } from "./core/approvals.ts";
import { AuditLog } from "./core/audit.ts";
import { Upstreams } from "./mcp/upstream.ts";
import { createValidator } from "./mcp/validator.ts";
import { WebSearchRouter } from "./core/web-search.ts";
import { CodeModeService } from "./core/codemode.ts";
import { HttpMetrics, IncidentLog, summarize } from "./core/observability.ts";
import type { AccessPolicy } from "./core/policy.ts";
import type { AuditSink } from "./core/audit.ts";
import { accelerator } from "./core/accelerator.ts";
import { ProfileContent } from "./mcp/content.ts";
import { Telemetry } from "./core/telemetry.ts";
import { HistoryStore } from "./core/history.ts";

/** One connection pool, catalog and policy-bound Gateway per configured identity. */
export class Runtime {
  #history?: HistoryStore;
  readonly telemetry?: Telemetry;
  readonly config: Config;
  readonly approvals: ApprovalQueue;
  readonly audit: AuditLog;
  readonly incidents: IncidentLog;
  readonly httpMetrics: HttpMetrics;
  readonly upstreams: Upstreams;
  #registry: ToolRegistry;
  #gateways = new Map<string, Gateway>();
  #policies = new Map<string, AccessPolicy>();
  #webSearch = new Map<string, WebSearchRouter>();
  #codeMode?: CodeModeService;
  #closed = false;
  #retentionTimer?: ReturnType<typeof setInterval>;
  #startedAt = Date.now();
  constructor(config: Config, enableApprovals = false) {
    accelerator();
    this.config = config;
    if(config.telemetry)this.telemetry=new Telemetry(config.telemetry);
    this.#registry = new ToolRegistry(config.database);
    const admin = config.administration ?? defaultAdministration;
    if(admin.historyFile)this.#history=new HistoryStore(admin.historyFile,admin);
    this.audit = new AuditLog(admin.maxEvents, admin.retentionMs,Date.now,this.#history);
    this.incidents = new IncidentLog(admin.maxIncidents, admin.retentionMs,Date.now,this.#history);
    this.httpMetrics = new HttpMetrics(admin.maxEvents, admin.retentionMs,Date.now,this.#history);
    this.approvals = new ApprovalQueue({ ttlMs: admin.approvalTtlMs });
    if (config.codeMode)
      this.#codeMode = new CodeModeService(config.codeMode, this.audit.record);
    this.upstreams = new Upstreams(config, this.#registry, this.incidents);
    const adapters = this.upstreams.adapters(),
      validate = createValidator();
    const costs = new Map(
      config.webSearch?.providers.map((p) => [
        p.toolId,
        p.estimatedCostMicrosUsd,
      ]),
    );
    const audit: AuditSink = (event) =>
      this.audit.record({
        ...event,
        ...(event.dispatched
          ? { estimatedCostMicrosUsd: costs.get(event.toolId) ?? null }
          : {}),
      });
    for (const [profile, p] of Object.entries(config.profiles)) {
      const policy = policyFor(config, profile);
      this.#policies.set(profile, policy);
      const gateway = new Gateway({
        content:new ProfileContent(config,profile,server=>this.upstreams.content(server)),
        telemetry:this.telemetry,
        profile,
        registry: this.#registry,
        policy,
        adapters,
        validate,
        maxCalls: p.maxCalls,
        maxConcurrent: p.maxConcurrent,
        approvals: enableApprovals ? this.approvals : undefined,
        audit,
        canDispatch:()=>!this.#history?.blocked,
      });
      this.#gateways.set(profile, gateway);
      if (config.webSearch)
        this.#webSearch.set(
          profile,
          new WebSearchRouter(gateway, config.webSearch),
        );
    }
  }
  async start() {
    await this.upstreams.start();
    const admin = this.config.administration ?? defaultAdministration;
    this.#retentionTimer = setInterval(
      () => {
        this.audit.prune();
        this.incidents.prune();
        this.httpMetrics.prune();
        this.#history?.prune();
        this.approvals.prune();
      },
      Math.min(admin.retentionMs, admin.approvalTtlMs, 60_000),
    );
    this.#retentionTimer.unref();
  }
  gateway(profile: string): Gateway {
    const gateway = this.#gateways.get(profile);
    if (!gateway) throw new Error("Unknown profile");
    return gateway;
  }
  webSearch(profile: string): WebSearchRouter | undefined {
    return this.#webSearch.get(profile);
  }
  codeMode(profile: string) {
    return this.#codeMode?.executor(
      profile,
      this.gateway(profile),
      this.webSearch(profile),
    );
  }
  adminCatalog(query: string, after: string, limit: number) {
    const page = this.#registry.catalog(
      Object.keys(this.config.servers),
      query,
      after,
      limit,
    );
    const rules = new Map(this.config.tools.map((rule) => [rule.id, rule]));
    return {
      ...page,
      items: page.items.map((item) => ({
        ...item,
        effect: rules.get(item.id)?.effect ?? null,
        direct: rules.get(item.id)?.direct ?? false,
        profiles: [...this.#policies]
          .filter(([, policy]) => policy.effect(item.id))
          .map(([profile]) => profile),
      })),
    };
  }
  adminPolicy(profile: string, after: string, limit: number) {
    const config = this.config.profiles[profile],
      policy = this.#policies.get(profile);
    if (!config || !policy) return;
    const rules = new Map(this.config.tools.map((rule) => [rule.id, rule])),
      denied = new Set(config.deny),
      ids = [...new Set([...rules.keys(), ...denied])].sort();
    const page = ids.filter((id) => id > after).slice(0, limit + 1);
    return {
      profile,
      total: ids.length,
      items: page.slice(0, limit).map((id) => {
        const rule = rules.get(id);
        return {
          id,
          groups: rule?.groups ?? [],
          effect: rule?.effect ?? null,
          direct: rule?.direct ?? false,
          decision: denied.has(id)
            ? "denied"
            : policy.effect(id)
              ? "allowed"
              : "no_group",
        };
      }),
      next: page.length > limit ? page[limit - 1] : null,
    };
  }
  adminOverview() {
    const events = this.audit.list(),
      metrics = summarize(events),
      health = this.upstreams.health();
    const credential = (configured: boolean, expiresAt?: number) => ({
      configured,
      expiresAt: expiresAt ?? null,
      status: !configured
        ? "not_configured"
        : expiresAt === undefined
          ? "unbounded"
          : expiresAt <= Date.now()
            ? "expired"
            : expiresAt - Date.now() <= 7 * 86_400_000
              ? "expiring"
              : "valid",
    });
    const profiles = Object.entries(this.config.profiles).map(([name, p]) => {
      const policy = this.#policies.get(name)!;
      return {
        name,
        groups: p.groups,
        deniedCount: p.deny.length,
        grantedCount: policy.discoverableIds().length,
        directCount: policy.directIds().length,
        maxCalls: p.maxCalls,
        maxConcurrent: p.maxConcurrent,
        codeMode: !!this.codeMode(name),
        credential: credential(!!p.tokenEnv, p.tokenExpiresAt),
      };
    });
    const groupCounts = new Map<
      string,
      { name: string; tools: number; profiles: number }
    >();
    const countGroup = (name: string, kind: "tools" | "profiles") => {
      const counts = groupCounts.get(name) ?? { name, tools: 0, profiles: 0 };
      counts[kind]++;
      groupCounts.set(name, counts);
    };
    for (const tool of this.config.tools)
      for (const group of new Set(tool.groups)) countGroup(group, "tools");
    for (const profile of profiles)
      for (const group of new Set(profile.groups))
        countGroup(group, "profiles");
    const groups = [...groupCounts.values()]
      .sort((a, b) => b.tools - a.tools || a.name.localeCompare(b.name))
      .slice(0, 100);
    const rules = new Map(this.config.tools.map((t) => [t.id, t]));
    const recommendations = metrics.byTool
      .filter((t) => {
        const rule = rules.get(t.toolId);
        return (
          rule?.effect === "read" && !rule.direct && t.successfulDispatches >= 3
        );
      })
      .slice(0, 20)
      .map((t) => ({
        toolId: t.toolId,
        successfulCalls: t.successfulDispatches,
        p95Ms: t.p95Ms,
        reason: "frequent_read",
      }));
    const {historyFile:_historyFile,...retention}=this.config.administration??defaultAdministration;
    return {
      startedAt: this.#startedAt,
      retention,
      history:this.#history?(this.#history.degraded?"degraded":"sqlite"):"memory",
      servers: health.map((s) => {
        const c = this.config.servers[s.server];
        return {
          ...s,
          transport: c.transport,
          credential: credential(
            c.transport === "stdio" ? c.envFrom.length > 0 : !!(c.tokenEnv||c.oauth),
            c.credentialsExpireAt,
          ),
        };
      }),
      profiles,
      groups,
      groupCount: groupCounts.size,
      adminCredential: credential(
        !!this.config.http.adminTokenEnv,
        this.config.http.adminTokenExpiresAt,
      ),
      configuredRules: this.config.tools.length,
      metrics: { ...metrics, byTool: metrics.byTool.slice(0, 50) },
      httpMetrics: this.httpMetrics.summary(),
      recommendations,
      incidents: this.incidents.list(),
      recent: events.slice(-50).reverse(),
      providers:
        this.config.webSearch?.providers.map((p) => ({
          id: p.id,
          toolId: p.toolId,
          estimatedCostMicrosUsd: p.estimatedCostMicrosUsd,
        })) ?? [],
    };
  }
  async close() {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#retentionTimer);
    await this.#codeMode?.close();
    await this.upstreams.close();
    await this.telemetry?.close();
    this.#history?.close();
    this.#registry.close();
  }
}
