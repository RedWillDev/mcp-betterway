import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { Server, createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createValidator, isSafeSchema } from "../src/mcp/validator.ts";
import type { JsonObject } from "../src/core/types.ts";
import { parseConfig } from "../src/config.ts";
import { Runtime } from "../src/runtime.ts";

test("schema validator blocks recursion, exponential references, unbounded uniqueness and data complexity while supporting safe pointers and formats", () => {
  const validate = createValidator();
  assert.equal(isSafeSchema({ type: "object", $ref: "#" }), false);
  assert.equal(
    isSafeSchema({
      type: "object",
      $defs: { loop: { $ref: "#/$defs/loop" } },
      $ref: "#/$defs/loop",
    }),
    false,
  );
  const defs: JsonObject = { leaf: { type: "object" } };
  for (let i = 0; i < 20; i++) {
    const previous = i ? `n${i - 1}` : "leaf";
    defs[`n${i}`] = {
      allOf: [{ $ref: `#/$defs/${previous}` }, { $ref: `#/$defs/${previous}` }],
    };
  }
  assert.equal(
    isSafeSchema({ type: "object", $defs: defs, $ref: "#/$defs/n19" }),
    false,
  );
  assert.equal(
    isSafeSchema({
      type: "object",
      properties: { values: { type: "array", uniqueItems: true } },
    }),
    false,
  );
  const schema = {
    type: "object",
    properties: {
      pattern: { type: "string" },
      url: { $ref: "#/$defs/address" },
    },
    $defs: { address: { type: "string", format: "uri" } },
    required: ["url"],
  };
  assert.equal(
    validate(schema, { url: "https://example.org", pattern: "name" }),
    true,
  );
  assert.equal(validate(schema, { url: "invalid" }), false);
  assert.equal(
    validate(
      { type: "object" },
      { values: Array.from({ length: 1025 }, () => 0) },
    ),
    false,
  );
  assert.equal(
    isSafeSchema({ type: "object", $id: "https://example.org/schema" }),
    false,
  );
  assert.equal(
    validate({ type: "object" }, JSON.parse('{"__proto__":{"polluted":true}}')),
    false,
  );
});

test(
  "a repeated upstream pagination cursor aborts synchronization without exposing a partial catalog",
  { timeout: 20_000 },
  async () => {
    const handler = createMcpHandler(() => {
      const server = new Server(
        { name: "looping-catalog", version: "1.0.0" },
        { capabilities: { tools: {} } },
      );
      let page = 0;
      server.setRequestHandler("tools/list", async () => ({
        tools: [{ name: `tool_${page++}`, inputSchema: { type: "object" } }],
        nextCursor: "repeated",
      }));
      return server;
    });
    const route = toNodeHandler(handler),
      http = createServer((req, res) => {
        void route(req, res);
      });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const address = http.address();
    assert.ok(address && typeof address !== "string");
    const runtime = new Runtime(
      parseConfig({
        servers: {
          test: {
            transport: "http",
            url: `http://127.0.0.1:${address.port}/mcp`,
          },
        },
        tools: [{ id: "test:tool_0", groups: ["read"], effect: "read" }],
        profiles: { tester: { groups: ["read"] } },
      }),
    );
    try {
      await runtime.start();
      assert.equal(runtime.upstreams.health()[0].state, "offline");
      assert.deepEqual(runtime.gateway("tester").listTools(), []);
    } finally {
      await runtime.close();
      await handler.close();
      http.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        http.close((e) => (e ? reject(e) : resolve())),
      );
    }
  },
);

test(
  "untrusted upstream unsafe schemas are excluded, output is validated, and oversized HTTP bodies fail closed",
  { timeout: 40_000 },
  async () => {
    const input = {
      type: "object" as const,
      properties: {},
      additionalProperties: false,
    };
    const output = {
      type: "object" as const,
      properties: { value: { type: "string" } },
      required: ["value"],
      additionalProperties: false,
    };
    const called: string[] = [];
    const handler = createMcpHandler(() => {
      const server = new Server(
        { name: "security-fixture", version: "1.0.0" },
        { capabilities: { tools: {} } },
      );
      server.setRequestHandler("tools/list", async () => ({
        tools: [
          { name: "valid", inputSchema: input, outputSchema: output },
          { name: "wrong_output", inputSchema: input, outputSchema: output },
          {
            name: "invalid_output_schema",
            inputSchema: input,
            outputSchema: {
              type: "object",
              properties: { value: { type: "unrecognized" } },
            },
          },
          {
            name: "unsafe_input",
            inputSchema: {
              type: "object",
              properties: { x: { type: "string", pattern: "(a+)+$" } },
            },
          },
          {
            name: "unsafe_output",
            inputSchema: input,
            outputSchema: {
              type: "object",
              properties: { x: { type: "string", pattern: "(a+)+$" } },
            },
          },
          { name: "large", inputSchema: input },
          { name: "wire_oversize", inputSchema: input },
        ],
      }));
      server.setRequestHandler("tools/call", async ({ params }) => {
        called.push(params.name);
        if (params.name === "large")
          return {
            content: [{ type: "text", text: "x".repeat(4 * 1024 * 1024 + 1) }],
          };
        if (params.name === "wire_oversize")
          return {content: [{type: "text", text: "é".repeat(140000)}]};
        return {
          content: [],
          structuredContent: {
            value: params.name === "wrong_output" ? 123 : "ok",
          },
        };
      });
      return server;
    });
    const route = toNodeHandler(handler),
      http = createServer((req, res) => {
        void route(req, res);
      });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const address = http.address();
    assert.ok(address && typeof address !== "string");
    const config = parseConfig({
      servers: {
        test: {
          transport: "http",
          url: `http://127.0.0.1:${address.port}/mcp`,
        },
      },
      tools: [
        "valid",
        "wrong_output",
        "unsafe_input",
        "unsafe_output",
        "invalid_output_schema",
        "large",
        "wire_oversize",
      ].map((name) => ({
        id: `test:${name}`,
        groups: ["read"],
        effect: "read",
      })),
      profiles: { tester: { groups: ["read"] } },
    });
    const runtime = new Runtime(config);
    try {
      await runtime.start();
      const gateway = runtime.gateway("tester");
      assert.deepEqual(
        gateway.listTools().map((t) => t.name),
        ["large", "valid", "wire_oversize", "wrong_output"],
      );
      assert.equal(runtime.upstreams.health()[0].rejectedTools, 3);
      await assert.rejects(gateway.callTool("test:unsafe_input", {}), {
        code: "NOT_AVAILABLE",
      });
      await assert.rejects(gateway.callTool("test:wrong_output", {}), {
        code: "UPSTREAM_ERROR",
        message: "Tool call failed",
      });
      await assert.rejects(gateway.callTool("test:invalid_output_schema", {}), {
        code: "NOT_AVAILABLE",
      });
      assert.ok(!called.includes("invalid_output_schema"));
      await assert.rejects(gateway.callTool("test:wire_oversize", {}), {code: "OUTPUT_TOO_LARGE"});
      await assert.rejects(gateway.callTool("test:large", {}), {
        code: /^(UPSTREAM_ERROR|TIMEOUT)$/,
      });
      assert.deepEqual(await gateway.callTool("test:valid", {}), {
        content: [],
        structuredContent: { value: "ok" },
      });
      const schema = gateway.getToolSchema("test:valid");
      await assert.rejects(
        runtime.upstreams
          .adapters()
          .get("test")!
          .call("valid", {}, new AbortController().signal, {
            ...schema,
            inputSchema: {
              type: "object",
              properties: { changed: { type: "boolean" } },
            },
          }),
        /schema changed/,
      );
    } finally {
      await runtime.close();
      await handler.close();
      http.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        http.close((e) => (e ? reject(e) : resolve())),
      );
    }
  },
);
test("schema compilation keeps local reference scopes and cached validators independent", () => {
  const validate = createValidator();
  const plain = {type: "object", properties: {value: {type: "string", maxLength: 3}}, required: ["value"]};
  assert.equal(validate(plain, {value: "abc"}), true);
  for (const draft of ["http://json-schema.org/draft-07/schema#", "https://json-schema.org/draft/2020-12/schema"]) {
    const schema = (type: string) => ({
      $schema: draft, type: "object", definitions: {value: {type}},
      properties: {value: {$ref: "#/definitions/value"}}, required: ["value"],
    });
    assert.equal(validate(schema("string"), {value: "abc"}), true);
    assert.equal(validate(schema("integer"), {value: 1}), true);
    assert.equal(validate(schema("integer"), {value: "abc"}), false);
    assert.equal(validate(schema("string"), {value: 1}), false);
  }
  assert.equal(validate(plain, {value: "abcd"}), false);
});
