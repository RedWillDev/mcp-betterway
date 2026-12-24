import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry, toolId } from "../src/core/registry.ts";
import { AccessPolicy } from "../src/core/policy.ts";
import { Gateway } from "../src/core/gateway.ts";
import { GatewayError } from "../src/core/errors.ts";
import type { Grant, ToolAdapter } from "../src/core/types.ts";
import { demoAdapter, demoTools, demoValidator } from "../src/fixtures/demo-tools.ts";
import { ApprovalQueue } from "../src/core/approvals.ts";
import { AuditLog } from "../src/core/audit.ts";
import { parseConfig, policyFor, TokenAuth, metadataFor } from "../src/config.ts";
import { readFileSync } from "node:fs";

const withRegistry = async (fn: (registry: ToolRegistry) => unknown | Promise<unknown>) => {
  const registry = new ToolRegistry();
  try {
    registry.replaceServer("alpha", demoTools);
    registry.replaceServer("beta", demoTools);
    await fn(registry);
  } finally { registry.close(); }
};

function makeGateway(registry: ToolRegistry, grants: Grant[], adapter = demoAdapter,
  options: { maxConcurrent?: number; timeoutMs?: number } = {}) {
  return new Gateway({registry, policy: new AccessPolicy(grants),
    adapters: new Map<string, ToolAdapter>([["alpha", adapter], ["beta", adapter]]),
    validate: demoValidator, ...options});
}
const read: Grant = {toolId: "alpha:echo", effect: "read"};
const code = (expected: string) => (error: unknown) => error instanceof GatewayError && error.code === expected;

test("homonymous tools are namespaced; server deletion is isolated", () => withRegistry((registry) => {
  assert.notEqual(toolId("alpha", "echo"), toolId("beta", "echo"));
  assert.equal(registry.get("alpha:echo")?.server, "alpha");
  assert.equal(registry.get("beta:echo")?.server, "beta");
  registry.replaceServer("alpha", []);
  assert.equal(registry.get("alpha:echo"), undefined);
  assert.ok(registry.get("beta:echo"));
}));

test("invalid snapshot keeps the previous catalog intact", () => withRegistry((registry) => {
  assert.throws(() => registry.replaceServer("alpha", [demoTools[0], demoTools[0]]));
  assert.ok(registry.get("alpha:uppercase"));
  assert.throws(() => registry.replaceServer("alpha", [{name: "bad", inputSchema: {type: "string"}}]));
  assert.ok(registry.get("alpha:echo"));
}));

test("FTS only returns authorized tools and reflects replacement", () => withRegistry((registry) => {
  const gateway = makeGateway(registry, [read]);
  assert.deepEqual(gateway.searchTools("text").map(t => t.id), ["alpha:echo"]);
  assert.equal(gateway.searchTools("uppercase").length, 0);
  registry.replaceServer("alpha", [demoTools[1]]);
  assert.equal(gateway.searchTools("text").length, 0);
  assert.equal(registry.search("text", ["beta:echo"]).length, 1);
}));

test("search escapes FTS syntax and enforces bounded parameters", () => withRegistry((registry) => {
  const gateway = makeGateway(registry, [read]);
  assert.doesNotThrow(() => gateway.searchTools('"text": OR (echo*)'));
  assert.throws(() => gateway.searchTools("text", 500));
  assert.throws(() => gateway.searchTools("a".repeat(257)));
}));

test("search ranking and filters preserve lexical scores and authorization", () => withRegistry(registry => {
  const tool = (name: string, description: string, tags: string[], groups: string[]) => ({name, description, tags, groups, inputSchema: {type: "object"}});
  registry.replaceServer("alpha", [tool("weather", "Données", [], ["core"]), tool("metadata", "weather météo", ["Weather"], ["core"]), tool("hidden", "weather météo", ["weather"], ["core"])]);
  registry.replaceServer("beta", [tool("weather", "Données", [], ["other"])]);
  const ids = ["alpha:weather", "alpha:metadata", "beta:weather"];
  assert.deepEqual(registry.search("weather", ids).map(row => row.id), ["alpha:weather", "beta:weather", "alpha:metadata"]);
  assert.deepEqual(registry.search("MÉTÉO", ids, 10, {group: "core"}).map(row => row.id), ["alpha:metadata"]);
  assert.deepEqual(registry.search("weather", ids, 10, {server: "beta"}).map(row => row.id), ["beta:weather"]);
  assert.deepEqual(registry.search("", ids, 2).map(row => row.id), ["alpha:metadata", "alpha:weather"]);
}));

test("ungranted tools cannot be discovered, inspected, or called", () => withRegistry(async (registry) => {
  let invocations = 0;
  const gateway = makeGateway(registry, [], {async call(){ invocations++; return null; }});
  assert.deepEqual(gateway.searchTools("text"), []);
  assert.throws(() => gateway.getToolSchema("alpha:echo"), code("NOT_AVAILABLE"));
  await assert.rejects(gateway.callTool("alpha:echo", {text: "test"}), code("NOT_AVAILABLE"));
  assert.equal(invocations, 0);
}));

test("trusted read grant receives exact schema and routes only to its server", () => withRegistry(async (registry) => {
  const gateway = makeGateway(registry, [read]);
  assert.deepEqual(gateway.getToolSchema(read.toolId).inputSchema, demoTools[0].inputSchema);
  assert.deepEqual(await gateway.callTool(read.toolId, {text: "hello"}), {text: "hello"});
  await assert.rejects(gateway.callTool("beta:echo", {text: "hello"}), code("NOT_AVAILABLE"));
}));

test("large profile quota charges only authorized dispatches and recovers at the exact boundary", () => withRegistry(async registry => {
  let now = 1000, dispatched = 0;
  const gateway = new Gateway({registry, policy: new AccessPolicy([read]),
    adapters: new Map([["alpha", {async call(){ dispatched++; return {ok: true}; }}]]),
    validate: demoValidator, maxCalls: 128, windowMs: 100, clock: () => now});
  await assert.rejects(gateway.callTool("beta:echo", {text: "denied"}), code("NOT_AVAILABLE"));
  await assert.rejects(gateway.callTool(read.toolId, {}), code("INVALID_ARGUMENTS"));
  for (let i = 0; i < 128; i++) await gateway.callTool(read.toolId, {text: "permitted"});
  assert.equal(dispatched, 128);
  now = 1099;
  await assert.rejects(gateway.callTool(read.toolId, {text: "limited"}), code("RATE_LIMIT"));
  now = 1100;
  await gateway.callTool(read.toolId, {text: "recovered"});
  assert.equal(dispatched, 129);
}));

test("homonymous calls target their own upstream adapter", () => withRegistry(async (registry) => {
  const gateway = new Gateway({registry, policy:new AccessPolicy([read,{toolId:"beta:echo",effect:"read"}]),
    adapters:new Map<string,ToolAdapter>([
      ["alpha",{async call(name){return {server:"alpha",name};}}],
      ["beta",{async call(name){return {server:"beta",name};}}],
    ]),validate:demoValidator});
  assert.deepEqual(await gateway.callTool("alpha:echo",{text:"test"}),{server:"alpha",name:"echo"});
  assert.deepEqual(await gateway.callTool("beta:echo",{text:"test"}),{server:"beta",name:"echo"});
}));

test("SQLite catalog and FTS survive re-opening the database", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-betterway-test-"));
  const file = join(dir,"registry.sqlite");
  try {
    let registry = new ToolRegistry(file);
    try { registry.replaceServer("alpha", demoTools); } finally { registry.close(); }
    registry = new ToolRegistry(file);
    try {
      assert.equal(registry.get(read.toolId)?.name,"echo");
      assert.equal(registry.search("text",[read.toolId]).length,1);
    } finally { registry.close(); }
  } finally { rmSync(file,{force:true}); rmdirSync(dir); }
});

test("write and destructive calls fail closed even with a grant", () => withRegistry(async (registry) => {
  let invocations = 0;
  const gateway = makeGateway(registry,[{toolId:read.toolId,effect:"write"},{toolId:"beta:echo",effect:"destructive"}],
    {async call(){ invocations++; return null; }});
  await assert.rejects(gateway.callTool(read.toolId, {text:"test"}), code("APPROVAL_REQUIRED"));
  await assert.rejects(gateway.callTool("beta:echo", {text:"test"}), code("APPROVAL_REQUIRED"));
  assert.equal(invocations, 0);
}));

test("invalid and oversized inputs never reach adapter", () => withRegistry(async (registry) => {
  let invocations = 0;
  const gateway = makeGateway(registry, [read], { async call(){ invocations++; return null; } });
  for (const args of [null, [], {}, {text: 42}, {text: "ok",extra:true}, {text:"x".repeat(80_000)}]) {
    await assert.rejects(gateway.callTool(read.toolId,args), code("INVALID_ARGUMENTS"));
  }
  assert.equal(invocations, 0);
}));

test("unsupported schemas are rejected by fixture validator", () => withRegistry(async (registry) => {
  registry.replaceServer("alpha", [{name:"echo",inputSchema:{type:"object",additionalProperties:true}}]);
  await assert.rejects(makeGateway(registry,[read]).callTool(read.toolId,{text:"test"}), code("INVALID_ARGUMENTS"));
}));

test("oversized outputs and sensitive upstream error messages are not returned", () => withRegistry(async (registry) => {
  const big = makeGateway(registry, [read], {async call(){return "x".repeat(300_000);}});
  await assert.rejects(big.callTool(read.toolId,{text:"test"}), code("OUTPUT_TOO_LARGE"));
  const failing = makeGateway(registry, [read], {async call(){throw new Error("sentinel-sensitive");}});
  await assert.rejects(failing.callTool(read.toolId,{text:"test"}), (error: unknown) =>
    error instanceof GatewayError && error.code === "UPSTREAM_ERROR" && !error.message.includes("sentinel-sensitive"));
}));

test("timed-out operation retains concurrency slot until settled", () => withRegistry(async (registry) => {
  let finish: (() => void) | undefined;
  let signal: AbortSignal | undefined;
  const gateway = makeGateway(registry, [read], { async call(_n,_a,s){
    signal=s; await new Promise<void>(resolve => {finish=resolve;}); return null;
  }}, {maxConcurrent:1, timeoutMs:15});
  await assert.rejects(gateway.callTool(read.toolId,{text:"test"}), code("TIMEOUT"));
  assert.ok(signal?.aborted);
  await assert.rejects(gateway.callTool(read.toolId,{text:"test"}), code("BUSY"));
  finish?.();
  await new Promise(resolve => setImmediate(resolve));
}));

test("search across 1000 synthetic tools does not expose ungranted definitions", async () => {
  const registry = new ToolRegistry();
  try {
    registry.replaceServer("bulk", Array.from({length: 1000}, (_, i) => ({
      name: `tool_${i}`, description: i===734 ? "unique weather forecast" : "weather synthetic", inputSchema:{type:"object"},
    })));
    const result = registry.search("unique weather", ["bulk:tool_734","bulk:tool_1"], 10);
    assert.equal(result[0].id, "bulk:tool_734");
    assert.equal(result.length, 2);
  } finally {registry.close();}
});

const config = parseConfig(JSON.parse(readFileSync(new URL("../config.example.json",import.meta.url),"utf8")));
test("trusted profile groups, denies and metadata isolate discovery",()=>withRegistry(registry=>{
  registry.replaceServer("alpha",demoTools.map(t=>metadataFor(config,"alpha",t)));
  registry.replaceServer("beta",demoTools.map(t=>metadataFor(config,"beta",t)));
  const developer=new Gateway({registry,policy:policyFor(config,"developer"),adapters:new Map(),validate:demoValidator});
  const researcher=new Gateway({registry,policy:policyFor(config,"researcher"),adapters:new Map(),validate:demoValidator});
  assert.deepEqual(developer.searchTools("core").map(t=>t.id),["alpha:echo"]);
  assert.deepEqual(researcher.searchTools("research").map(t=>t.id),["beta:echo"]);
  assert.deepEqual(researcher.searchTools("text",10,{server:"alpha"}),[]);
  assert.deepEqual(developer.listTools(true).map(t=>t.id),["alpha:echo"]);
  assert.throws(()=>policyFor(config,"untrusted"));
  assert.throws(()=>parseConfig({servers:{},profiles:{},unexpected:true}));
}));

test("Bearer auth separates admin and profiles, rejects duplicates and unknown tokens",()=>{
  const c=structuredClone(config); c.profiles.developer.tokenEnv="DEV_TOKEN";c.profiles.researcher.tokenEnv="RESEARCH_TOKEN";c.http.adminTokenEnv="ADMIN_TOKEN";
  const dev="D".repeat(32),res="R".repeat(32),adm="A".repeat(32);
  const auth=new TokenAuth(c,{DEV_TOKEN:dev,RESEARCH_TOKEN:res,ADMIN_TOKEN:adm});
  assert.equal(auth.authenticate(`Bearer ${dev}`),"profile:developer");
  assert.equal(auth.authenticate(`Bearer ${res}`),"profile:researcher");
  assert.equal(auth.authenticate(`Bearer ${adm}`),"admin");
  assert.equal(auth.authenticate("Bearer not-a-token"),undefined);
  assert.throws(()=>new TokenAuth(c,{DEV_TOKEN:dev,RESEARCH_TOKEN:dev,ADMIN_TOKEN:adm}));
});

test("approval is scoped to profile, tool, schema and exact arguments, expires and is single-use",()=>withRegistry(async registry=>{
  let now=100;let hits=0;const approvals=new ApprovalQueue({ttlMs:100,clock:()=>now});
  const adapter={async call(){hits++;return null;}};
  const grant:Grant={toolId:read.toolId,effect:"write"};
  const make=(profile:string)=>new Gateway({registry,policy:new AccessPolicy([grant]),adapters:new Map([["alpha",adapter]]),validate:demoValidator,approvals,profile});
  const a=make("dev"),b=make("other");
  await assert.rejects(a.callTool(read.toolId,{text:"exact"}),code("APPROVAL_REQUIRED"));
  const request=approvals.list()[0];assert.equal(request.arguments.text,"exact");
  assert.ok(approvals.decide(request.id,true));
  await assert.rejects(b.callTool(read.toolId,{text:"exact"}),code("APPROVAL_REQUIRED"));
  await assert.rejects(a.callTool(read.toolId,{text:"different"}),code("APPROVAL_REQUIRED"));
  assert.equal(hits,0);
  await a.callTool(read.toolId,{text:"exact"});assert.equal(hits,1);
  await assert.rejects(a.callTool(read.toolId,{text:"exact"}),code("APPROVAL_REQUIRED"));
  now=200;assert.equal(approvals.list().length,0);
  assert.equal(approvals.decide(request.id,true),false);
}));

test("quota and audit are per profile, without arguments or denied identifiers",()=>withRegistry(async registry=>{
  let now=100; const audit=new AuditLog(); const g=new Gateway({registry,policy:new AccessPolicy([read]),adapters:new Map([["alpha",demoAdapter]]),validate:demoValidator,maxCalls:1,windowMs:10,clock:()=>now,audit:audit.record,profile:"developer"});
  await g.callTool(read.toolId,{text:"private argument"});
  await assert.rejects(g.callTool(read.toolId,{text:"private argument"}),code("RATE_LIMIT"));
  await assert.rejects(g.callTool("private-id",{}),code("NOT_AVAILABLE"));
  now=110;await g.callTool(read.toolId,{text:"test"});
  assert.deepEqual(audit.list().map(e=>e.outcome),["ok","RATE_LIMIT","NOT_AVAILABLE","ok"]);
  assert.equal(audit.list()[2].toolId,"[denied]");
  assert.ok(!JSON.stringify(audit.list()).includes("private"));
}));
