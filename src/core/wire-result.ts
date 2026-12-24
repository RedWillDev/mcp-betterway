import { boundedWire } from "./accelerator.ts";
import type { Json } from "./types.ts";
import { GatewayError } from "./errors.ts";

/** Transport-owned serialization. The SDK has already validated the result envelope. */
export class McpWireResult {
  #text: string;

  constructor(value: unknown) {
    const text = JSON.stringify(value);
    if (typeof text !== "string") throw new Error("Invalid MCP wire result");
    this.#text = text;
  }

  decode(): Json {
    try {
      if (!boundedWire(this.#text)) throw new Error("Wire limit exceeded");
      return JSON.parse(this.#text) as Json;
    } catch { throw new GatewayError("OUTPUT_TOO_LARGE", "Tool result exceeds limits or is not JSON"); }
  }
}
