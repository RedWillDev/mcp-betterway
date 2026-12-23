import type { AuditRecord } from "./audit.ts";

export type IncidentReason =
  "refresh_failed" | "connection_closed" | "credentials_expired";
export interface Incident {
  server: string;
  reason: IncidentReason;
  openedAt: number;
  updatedAt: number;
  failures: number;
  resolvedAt?: number;
}

/** Active server incidents and expiring bounded resolved history, without raw errors. */
export class IncidentLog {
  #active = new Map<string, Incident>();
  #resolved: Incident[] = [];
  #max: number;
  #retention: number;
  #clock: () => number;
  constructor(
    max = 256,
    retention = 86_400_000,
    clock: () => number = Date.now,
  ) {
    this.#max = max;
    this.#retention = retention;
    this.#clock = clock;
  }
  offline(server: string, reason: IncidentReason) {
    const now = this.#clock(),
      existing = this.#active.get(server);
    if (existing) {
      existing.updatedAt = now;
      existing.reason = reason;
      existing.failures++;
    } else
      this.#active.set(server, {
        server,
        reason,
        openedAt: now,
        updatedAt: now,
        failures: 1,
      });
  }
  ready(server: string) {
    const incident = this.#active.get(server);
    if (!incident) return;
    this.#active.delete(server);
    this.#resolved.push({ ...incident, resolvedAt: this.#clock() });
    if (this.#resolved.length > this.#max) this.#resolved.shift();
  }
  prune() {
    const cutoff = this.#clock() - this.#retention;
    this.#resolved = this.#resolved.filter((e) => e.resolvedAt! >= cutoff);
  }
  list() {
    this.prune();
    return [...this.#active.values(), ...this.#resolved]
      .map((e) => ({ ...e }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }
}

function percentile(values: number[], p: number) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * p) - 1];
}
function stats(events: AuditRecord[]) {
  const outcomes: Record<string, number> = Object.create(null);
  let cost = 0,
    knownCostCalls = 0,
    unknownCostCalls = 0;
  for (const event of events) {
    outcomes[event.outcome] = (outcomes[event.outcome] ?? 0) + 1;
    if (event.dispatched) {
      if (event.estimatedCostMicrosUsd == null) unknownCostCalls++;
      else {
        cost += event.estimatedCostMicrosUsd;
        knownCostCalls++;
      }
    }
  }
  const durations = events.map((e) => e.durationMs);
  return {
    events: events.length,
    successful: outcomes.ok ?? 0,
    outcomes,
    p50Ms: percentile(durations, 0.5),
    p95Ms: percentile(durations, 0.95),
    estimatedCostMicrosUsd: cost,
    knownCostCalls,
    unknownCostCalls,
    dispatched: knownCostCalls + unknownCostCalls,
  };
}

/** Aggregates only retained expurgated observations. No unbounded metric label storage. */
export function summarize(events: AuditRecord[]) {
  const tools = new Map<string, AuditRecord[]>(),
    profiles = new Map<string, AuditRecord[]>();
  for (const event of events) {
    if (!tools.has(event.toolId)) tools.set(event.toolId, []);
    tools.get(event.toolId)!.push(event);
    if (!profiles.has(event.profile)) profiles.set(event.profile, []);
    profiles.get(event.profile)!.push(event);
  }
  const byTool = [...tools]
    .map(([toolId, rows]) => ({
      toolId,
      ...stats(rows),
      successfulDispatches: rows.filter(
        (r) => r.dispatched && r.outcome === "ok",
      ).length,
    }))
    .sort((a, b) => b.events - a.events || a.toolId.localeCompare(b.toolId));
  const byProfile = [...profiles]
    .map(([profile, rows]) => ({ profile, ...stats(rows) }))
    .sort((a, b) => b.events - a.events);
  return {
    ...stats(events),
    from: events[0]?.timestamp ?? null,
    to: events.at(-1)?.timestamp ?? null,
    byTool,
    byProfile,
  };
}

export type HttpSurface =
  "native" | "discovery" | "codemode" | "admin" | "other";
/** Fixed labels and bounded observations, including requests rejected before the gateway. */
export class HttpMetrics {
  #events: {
    surface: HttpSurface;
    status: number;
    durationMs: number;
    timestamp: number;
  }[] = [];
  #max: number;
  #retention: number;
  #clock: () => number;
  constructor(
    max = 1000,
    retention = 86_400_000,
    clock: () => number = Date.now,
  ) {
    this.#max = max;
    this.#retention = retention;
    this.#clock = clock;
  }
  record(surface: HttpSurface, status: number, durationMs: number) {
    this.#events.push({
      surface,
      status,
      durationMs,
      timestamp: this.#clock(),
    });
    if (this.#events.length > this.#max) this.#events.shift();
  }
  prune() {
    const cutoff = this.#clock() - this.#retention;
    this.#events = this.#events.filter((e) => e.timestamp >= cutoff);
  }
  summary() {
    this.prune();
    const surfaces: HttpSurface[] = [
      "native",
      "discovery",
      "codemode",
      "admin",
      "other",
    ];
    return surfaces.map((surface) => {
      const rows = this.#events.filter((e) => e.surface === surface);
      return {
        surface,
        requests: rows.length,
        clientErrors: rows.filter((r) => r.status >= 400 && r.status < 500)
          .length,
        serverErrors: rows.filter((r) => r.status >= 500).length,
        p95Ms: percentile(
          rows.map((r) => r.durationMs),
          0.95,
        ),
      };
    });
  }
}
