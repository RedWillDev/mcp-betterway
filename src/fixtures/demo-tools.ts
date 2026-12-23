import type { ArgumentValidator, JsonObject, ToolAdapter, ToolDefinition } from "../core/types.ts";

const ECHO_SCHEMA: JsonObject = {
  type: "object", properties: { text: { type: "string", maxLength: 100 } },
  required: ["text"], additionalProperties: false,
};

export const demoTools: readonly ToolDefinition[] = [
  { name: "echo", description: "Return the supplied text unchanged", inputSchema: ECHO_SCHEMA },
  { name: "uppercase", description: "Convert text to uppercase", inputSchema: ECHO_SCHEMA },
];

/** Fixture-only validator. Deliberately rejects every schema except the exact demo contract. */
export const demoValidator: ArgumentValidator = (definition, args) =>
  JSON.stringify(definition) === JSON.stringify(ECHO_SCHEMA) &&
  Object.keys(args).length === 1 && typeof args.text === "string" && [...args.text].length <= 100;

export const demoAdapter: ToolAdapter = {
  async call(name, args) {
    if (typeof args.text !== "string") throw new Error("Invalid demo input");
    if (name === "echo") return { text: args.text };
    if (name === "uppercase") return { text: args.text.toUpperCase() };
    throw new Error("Unknown fixture tool");
  },
};
