import { Server } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { setTimeout as delay } from "node:timers/promises";

const tools = Array.from({ length: 500 }, (_, i) => ({
  name: `tool_${i}`,
  description: `Search catalog data and ${i % 5 === 0 ? "weather" : "documents"} metadata`,
  inputSchema: {
    type: "object" as const,
    properties: { text: { type: "string", maxLength: 100 } },
    required: ["text"],
    additionalProperties: false,
  },
}));
export function createLoadServer(label: string) {
  const server = new Server(
    { name: `load-${label}`, version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler("tools/list", async ({ params }) => {
    const offset = Number(params?.cursor ?? 0);
    return {
      tools: tools.slice(offset, offset + 100),
      ...(offset + 100 < tools.length
        ? { nextCursor: String(offset + 100) }
        : {}),
    };
  });
  server.setRequestHandler("tools/call", async ({ params }) => {
    await delay(params.arguments?.text === "burst" ? 50 : 2);
    const text = `${label}:${params.name}:${params.arguments?.text}`;
    return {
      content: [
        {
          type: "text",
          text: params.arguments?.text === "large" ? text + ":" + "é\\\"[{}]".repeat(8000) : text,
        },
      ],
    };
  });
  return server;
}

if (import.meta.main) serveStdio(() => createLoadServer(process.argv[2] ?? "fixture"));
