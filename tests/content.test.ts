import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { parseConfig,TokenAuth } from "../src/config.ts";
import { Runtime } from "../src/runtime.ts";
import { serveHttp } from "../src/mcp/http.ts";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createContentServer } from "../src/fixtures/content-upstream.ts";

const fixture=(server:string)=>({transport:"stdio",command:process.execPath,args:["src/fixtures/content-upstream.ts",server],cwd:process.cwd()});
const config={
  servers:{alpha:fixture("alpha"),beta:fixture("beta"),wrong:fixture("wrong")},
  profiles:{reader:{tokenEnv:"READER"},other:{tokenEnv:"OTHER"},empty:{tokenEnv:"EMPTY"},limited:{tokenEnv:"LIMITED",maxCalls:1}},
  http:{adminTokenEnv:"ADMIN"},
  resources:["alpha","beta","wrong"].map(server=>({server,uri:"docs://public",profiles:server==="alpha"?["reader","limited"]:["reader"]})),
  prompts:[{server:"alpha",name:"summary",profiles:["reader","limited"]},{server:"beta",name:"summary",profiles:["other"]}],
};
const tokens={READER:"R".repeat(32),OTHER:"O".repeat(32),EMPTY:"E".repeat(32),LIMITED:"L".repeat(32),ADMIN:"A".repeat(32)};
test("content grants and telemetry configuration are explicit and bounded",()=>{
  for(const entry of [{server:"no",uri:"docs://abc",profiles:["reader"]},{server:"alpha",uri:"file",profiles:["reader"]},{server:"alpha",uri:"docs://abc",profiles:["unknown"]}])
    assert.throws(()=>parseConfig({...config,resources:[entry]}));
  assert.throws(()=>parseConfig({...config,resources:[...config.resources,...config.resources]}));
  assert.throws(()=>parseConfig({...config,http:{},telemetry:{prometheus:true}}));
  for(const otlpEndpoint of ["http://example.test/v1/traces","https://user@host/v1/traces","http://localhost:4318/other","https://host/v1/traces?key=value"])
    assert.throws(()=>parseConfig({...config,telemetry:{otlpEndpoint}}));
});

test("profile-scoped MCP resources and prompts, protected metrics and OTLP export",{timeout:40000},async()=>{
  const batches:string[]=[];
  const collector=createServer(async(req,res)=>{
    assert.equal(req.url,"/v1/traces");
    assert.equal(req.method,"POST");
    let body="";
    for await(const chunk of req)body+=chunk;
    batches.push(body);
    res.writeHead(200,{"content-type":"application/json"}).end("{}");
  });
  await new Promise<void>(resolve=>collector.listen(0,"127.0.0.1",resolve));
  const port=(collector.address() as {port:number}).port;
  const handler=createMcpHandler(()=>createContentServer("beta"));
  const upstream=createServer(toNodeHandler(handler));
  await new Promise<void>(resolve=>upstream.listen(0,"127.0.0.1",resolve));
  const upstreamPort=(upstream.address() as {port:number}).port;
  const cfg=parseConfig({...config,servers:{...config.servers,beta:{transport:"http",url:"http://127.0.0.1:"+upstreamPort+"/mcp"}},
    telemetry:{prometheus:true,otlpEndpoint:"http://127.0.0.1:"+port+"/v1/traces"}});
  const runtime=new Runtime(cfg);
  await runtime.start();
  const http=await serveHttp(runtime,new TokenAuth(cfg,tokens),0);
  const base="http://127.0.0.1:"+http.port;
  const clients:Client[]=[];
  const connect=async(token:string,mode="discovery")=>{
    const client=new Client({name:"test",version:"1"});
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(base+"/mcp/"+mode),{requestInit:{headers:{Authorization:"Bearer "+token}}}));
    return client;
  };
  const dir=mkdtempSync(join(tmpdir(),"betterway-content-")),file=join(dir,"config.json");
  writeFileSync(file,JSON.stringify(config));
  try{
    const reader=await connect(tokens.READER),other=await connect(tokens.OTHER,"native"),empty=await connect(tokens.EMPTY);
    assert.equal(empty.getServerCapabilities()?.resources,undefined);
    assert.equal(empty.getServerCapabilities()?.prompts,undefined);
    const resources=(await reader.listResources()).resources;
    assert.equal(resources.length,3);
    assert.equal(new Set(resources.map(r=>r.uri)).size,3);
    assert.doesNotMatch(JSON.stringify(resources),/docs:|Secret|hidden/);
    const prompt=(await reader.listPrompts()).prompts[0];
    assert.equal((await other.listPrompts()).prompts.length,1);
    assert.notEqual((await other.listPrompts()).prompts[0].name,prompt.name);
    await assert.rejects(other.getPrompt({name:prompt.name,arguments:{topic:"denied"}}));
    await assert.rejects(reader.readResource({uri:"docs://secret"}),{code:-32602});
    await assert.rejects(reader.listResources({cursor:"bad-cursor"}));
    await assert.rejects(reader.listPrompts({cursor:"bad-cursor"}));
    await assert.rejects(reader.readResource({uri:resources[2].uri}));
    assert.deepEqual((await reader.readResource({uri:resources[0].uri})).contents,[{uri:resources[0].uri,text:"alpha_payload"}]);
    assert.match(JSON.stringify(await reader.readResource({uri:resources[1].uri})),/beta_payload/);
    const invalid:Record<string,string>[]=[{},{topic:"ok",extra:"bad"},{topic:"blocked"},{topic:"x".repeat(4097)}];
    for(const args of invalid)await assert.rejects(reader.getPrompt({name:prompt.name,arguments:args}));
    await assert.rejects(other.readResource({uri:resources[0].uri}));
    const result=await reader.getPrompt({name:prompt.name,arguments:{topic:"private_topic"}});
    assert.match(JSON.stringify(result),/alpha:private_topic/);
    assert.match(JSON.stringify(result),new RegExp(resources[0].uri));
    const limited=await connect(tokens.LIMITED);
    await limited.readResource({uri:resources[0].uri});
    await assert.rejects(limited.getPrompt({name:prompt.name,arguments:{topic:"quota"}}));
    const stdio=new Client({name:"stdio",version:"1"});
    clients.push(stdio);
    await stdio.connect(new StdioClientTransport({command:process.execPath,args:["src/main.ts","--config",file,"--profile","reader"],stderr:"ignore"}));
    assert.deepEqual((await stdio.listResources()).resources,resources);
    assert.equal((await stdio.getPrompt({name:prompt.name,arguments:{topic:"stdio"}})).messages.length,2);
    const scrape=(token?:string)=>fetch(base+"/metrics",{headers:token?{Authorization:"Bearer "+token}:{}});
    assert.equal((await scrape()).status,401);
    assert.equal((await scrape(tokens.READER)).status,403);
    const exported=await scrape(tokens.ADMIN);
    assert.equal(exported.status,200);
    const metrics=await exported.text();
    assert.match(metrics,/betterway_mcp_requests_total.*prompts\/get/);
    assert.match(metrics,/betterway_mcp_duration_seconds_bucket/);
    assert.match(metrics,/betterway_http_requests_total/);
    assert.doesNotMatch(metrics,/private_topic|alpha|reader|docs:|RRRR/);
    assert.equal((await fetch(base+"/metrics",{headers:{Authorization:"Bearer "+tokens.ADMIN,Origin:"https://example.test"}})).status,403);
  }finally{
    await Promise.all(clients.map(c=>c.close()));
    await http.close();
    await runtime.close();
    await handler.close();
    upstream.closeAllConnections();
    await new Promise<void>(resolve=>upstream.close(()=>resolve()));
    collector.closeAllConnections();
    await new Promise<void>(resolve=>collector.close(()=>resolve()));
    unlinkSync(file);rmdirSync(dir);
  }
  const spans=batches.flatMap(body=>JSON.parse(body).resourceSpans.flatMap((r:{scopeSpans:{spans:unknown[]}[]})=>r.scopeSpans.flatMap(s=>s.spans)));
  assert.ok(spans.some(s=>s.name==="resources/read"&&s.status.code===1));
  assert.ok(spans.some(s=>s.name==="prompts/get"&&s.status.code===2));
  assert.doesNotMatch(batches.join(""),/private_topic|alpha|reader|docs:|RRRR|alpha_payload|bb_prompt_/);
});
