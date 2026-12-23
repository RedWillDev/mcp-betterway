import type { Effect, Grant } from "./types.ts";
import { GatewayError } from "./errors.ts";

/** Constructed by a trusted configuration owner, never from tool-call arguments. */
export class AccessPolicy {
  #grants: ReadonlyMap<string, Effect>;

  constructor(grants: readonly Grant[] = []) {
    const map = new Map<string, Effect>();
    for (const grant of grants) {
      if (!grant.toolId || !["read", "write", "destructive"].includes(grant.effect)) {
        throw new Error("Invalid grant");
      }
      if (map.has(grant.toolId)) throw new Error("Duplicate grant");
      map.set(grant.toolId, grant.effect);
    }
    this.#grants = map;
  }

  discoverableIds(): string[] { return [...this.#grants.keys()]; }

  assertDiscoverable(id: string): void {
    if (!this.#grants.has(id)) throw new GatewayError("NOT_AVAILABLE", "Tool not available");
  }

  assertCallable(id: string): void {
    this.assertDiscoverable(id);
    // Fail closed until an actual approval mechanism exists.
    if (this.#grants.get(id) !== "read") {
      throw new GatewayError("APPROVAL_REQUIRED", "Write operations are not enabled in the prototype");
    }
  }
}
