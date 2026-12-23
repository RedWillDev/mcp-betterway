import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { parseConfig, TokenAuth } from "../src/config.ts";
import type { WebSearchConfig } from "../src/config.ts";
import { Gateway } from "../src/core/gateway.ts";
import { AccessPolicy } from "../src/core/policy.ts";
import { AuditLog } from "../src/core/audit.ts";
import { ToolRegistry } from "../src/core/registry.ts";
import type { Grant, Json, ToolAdapter } from "../src/core/types.ts";
import { WEB_SEARCH_NAME, WebSearchRouter } from "../src/core/web-search.ts";
import { serveHttp } from "../src/mcp/http.ts";
import { createValidator } from "../src/mcp/validator.ts";
import { Runtime } from "../src/runtime.ts";

const config = () => parseConfig(JSON.parse(readFileSync(new URL("../config.web-search.example.json", import.meta.url), "utf8")));
const exaId = "exa:web_search_exa", puriliId = "purili:web_search";
const grants: Grant[] = [{toolId: exaId, effect: "read"}, {toolId: puriliId, effect: "read"}];
const querySchema = {type:"string", minLength:1};
const exaSchema = {type:"object", properties:{query:querySchema,objective:querySchema,numResults:{type:"integer"}}, required:["query","objective","numResults"], additionalProperties:false};
const puriliSchema = {type:"object", properties:{query:querySchema,page:{type:"integer"}},required:["query","page"], additionalProperties:false};
const exaResult = {content:[{type:"text",text:"Title: First\nURL: https://example.com/first\nPublished: N/A\nAuthor: N/A\nHighlights:\nPrimary result\n\nTitle: Second\nURL: https://example.com/second\nHighlights:\nOther result"}]};
const puriliResult = {structuredContent:{results:[{title:"Purili result",url:"https://example.org/result",description:"Snippet"}]},content:[]};

async function fixture(options: {grants?: Grant[]; config?: WebSearchConfig; exa?: () => Json; purili?: () => Json; maxCalls?: number; audit?:AuditLog},
  run: (router: WebSearchRouter, gateway: Gateway, calls: {server:string; args:unknown}[], registry: ToolRegistry) => Promise<void>) {
  const registry = new ToolRegistry();
  const calls: {server:string; args:unknown}[] = [];
  const adapters = new Map<string, ToolAdapter>([
    ["exa", {call:async(_name,args)=>{calls.push({server:"exa",args});return options.exa ? options.exa() : exaResult;}}],
    ["purili", {call:async(_name,args)=>{calls.push({server:"purili",args});return options.purili ? options.purili() : puriliResult;}}],
  ]);
  try {
    registry.replaceServer("exa",[{name:"web_search_exa",inputSchema:exaSchema}]);
    registry.replaceServer("purili",[{name:"web_search",inputSchema:puriliSchema}]);
    const gateway = new Gateway({registry, policy:new AccessPolicy(options.grants??grants), adapters, validate:createValidator(), maxCalls:options.maxCalls,audit:options.audit?.record});
    await run(new WebSearchRouter(gateway,options.config??config().webSearch!),gateway,calls,registry);
  } finally {registry.close();}
}

test("web search uses configured cost, maps provider arguments and returns bounded sourced results", async()=>{
  const cfg = config().webSearch!;
  cfg.providers[0].estimatedCostMicrosUsd=50;
  await fixture({config:cfg},async(router,_gateway,calls)=>{
    const auto=await router.search({query:"node sqlite",limit:1});
    assert.equal(auto.provider,"purili");assert.equal(auto.reason,"configured_cost");
    assert.deepEqual(auto.results,[{title:"Purili result",url:"https://example.org/result",snippet:"Snippet"}]);
    assert.deepEqual(calls[0],{server:"purili",args:{query:"node sqlite",page:1}});
    const explicit=await router.search({query:"node sqlite",limit:1,provider:"exa"});
    assert.equal(explicit.reason,"explicit");assert.equal(explicit.results.length,1);
    assert.equal(explicit.results[0].snippet,"Primary result");
    assert.deepEqual(calls[1],{server:"exa",args:{query:"node sqlite",objective:"node sqlite",numResults:1}});
    assert.equal(explicit.attempts[0].estimatedCostMicrosUsd,50);
    assert.ok(explicit.attempts[0].durationMs>=0);
  });
});

test("read grants constrain discovery, explicit routing and fallback; writing providers cannot be selected",async()=>{
  const cfg=config().webSearch!;cfg.allowFallback=true;
  await fixture({config:cfg,grants:[{toolId:exaId,effect:"write"},{toolId:puriliId,effect:"read"}]},async(router,_gateway,calls)=>{
    assert.deepEqual(router.tool()?.inputSchema.properties.provider.enum,["auto","purili"]);
    await assert.rejects(router.search({query:"public",provider:"exa"}),{code:"NOT_AVAILABLE"});
    const result=await router.search({query:"public"});assert.equal(result.provider,"purili");
    assert.deepEqual(calls.map(c=>c.server),["purili"]);
  });
  await fixture({grants:[]},async(router,_gateway,calls)=>{
    assert.equal(router.tool(),undefined);
    await assert.rejects(router.search({query:"public"}),{code:"NOT_AVAILABLE"});
    assert.equal(calls.length,0);
  });
});

test("only opt-in auto fallback crosses providers, after provider errors or unavailable catalog entries",async()=>{
  const cfg=config().webSearch!;cfg.allowFallback=true;
  const audit=new AuditLog();
  await fixture({config:cfg,audit,exa:()=>({content:[],isError:true})},async(router,_gateway,calls,registry)=>{
    await assert.rejects(router.search({query:"public",provider:"exa"}),{code:"UPSTREAM_ERROR"});
    assert.deepEqual(calls.map(c=>c.server),["exa"]);
    const fallback=await router.search({query:"public"});
    assert.equal(fallback.reason,"fallback");assert.equal(fallback.provider,"purili");
    assert.deepEqual(fallback.attempts.map(a=>[a.provider,a.outcome]),[["exa","UPSTREAM_ERROR"],["purili","ok"]]);
    assert.deepEqual(audit.list().map(a=>[a.toolId,a.outcome]),[[exaId,"UPSTREAM_ERROR"],[exaId,"UPSTREAM_ERROR"],[puriliId,"ok"]]);
    assert.ok(!JSON.stringify(audit.list()).includes('"query"'));
    registry.replaceServer("exa",[]);
    const offline=await router.search({query:"public"});assert.equal(offline.attempts[0].outcome,"NOT_AVAILABLE");
    assert.deepEqual(calls.map(c=>c.server),["exa","exa","purili","purili"]);
  });
  await fixture({exa:()=>{throw new Error("secret");}},async(router,_gateway,calls)=>{
    await assert.rejects(router.search({query:"public"}),{code:"UPSTREAM_ERROR",message:"Tool call failed"});
    assert.deepEqual(calls.map(c=>c.server),["exa"]);
  });
  await fixture({config:cfg,grants:[grants[0]],exa:()=>({content:[],isError:true})},async(router,_gateway,calls)=>{
    await assert.rejects(router.search({query:"public"}),{code:"UPSTREAM_ERROR"});
    assert.deepEqual(calls.map(c=>c.server),["exa"]);
  });
});

test("universal calls share native quotas, reject extra options and never fallback on rate limits",async()=>{
  const cfg=config().webSearch!;cfg.allowFallback=true;
  await fixture({config:cfg,maxCalls:1},async(router,gateway,calls)=>{
    for(const args of [{query:" "},{query:"public",limit:0},{query:"public",allowFallback:true},{query:"public",provider:""}]){
      await assert.rejects(router.search(args),{code:"INVALID_ARGUMENTS"});
    }
    assert.equal(calls.length,0);
    await gateway.callTool(exaId,{query:"native",objective:"native",numResults:1});
    await assert.rejects(router.search({query:"public"}),{code:"RATE_LIMIT"});
    assert.equal(calls.length,1);
  });
  await fixture({config:cfg,maxCalls:1,exa:()=>({isError:true,content:[]})},async(router,_gateway,calls)=>{
    await assert.rejects(router.search({query:"public"}),{code:"RATE_LIMIT"});
    assert.deepEqual(calls.map(c=>c.server),["exa"]);
  });
});

test("normalization rejects unsafe URLs and malformed results without leaking raw payloads",async()=>{
  await fixture({purili:()=>({structuredContent:{results:[
    {title:"Unsafe",url:"javascript:alert(1)",description:""},
    {title:"Credentials",url:"https://user:password@example.org",description:""},
    {title:"Valid",url:"https://example.org",description:"a".repeat(5000)},
    {title:"Duplicate",url:"https://example.org",description:""},
  ]},content:[]})},async(router)=>{
    const result=await router.search({query:"public",provider:"purili"});
    assert.equal(result.results.length,1);assert.equal(result.results[0].url,"https://example.org/");
    assert.equal(result.results[0].snippet.length,1000);
    assert.ok(!JSON.stringify(result).includes("password"));
  });
  await fixture({exa:()=>({content:[{type:"text",text:"unrecognized secret payload"}]})},async(router)=>{
    await assert.rejects(router.search({query:"public",provider:"exa"}),{code:"UPSTREAM_ERROR",message:"Web search provider returned an unsupported result"});
  });
});

test("config rejects write targets, duplicate providers and unsupported adapters",()=>{
  const mutate=(change:(raw:ReturnType<typeof config>)=>void)=>{const raw=config();change(raw);assert.throws(()=>parseConfig(raw));};
  mutate(raw=>{raw.tools[0].effect="write";});
  mutate(raw=>{raw.webSearch!.providers.push(raw.webSearch!.providers[0]);});
  mutate(raw=>{raw.webSearch!.providers[0].id="auto";});
  mutate(raw=>{Object.assign(raw.webSearch!.providers[0],{adapter:"unknown"});});
  mutate(raw=>{Object.assign(raw.webSearch!.providers[0],{estimatedCostMicrosUsd:-1});});
});

test("real MCP HTTP surfaces expose universal search only to authorized profiles and preserve native tools",{timeout:40_000},async()=>{
  const cfg=config();
  for(const name of ["exa","purili"])cfg.servers[name]={transport:"stdio",command:process.execPath,args:["src/fixtures/search-upstream.ts",name],envFrom:[]};
  cfg.profiles.researcher.tokenEnv="SEARCH_TOKEN";cfg.profiles.restricted.tokenEnv="RESTRICTED_TOKEN";
  cfg.profiles.researcher.maxCalls=2;
  const runtime=new Runtime(cfg);await runtime.start();
  const token="S".repeat(32),restricted="R".repeat(32);
  const clients=["native","discovery","native"].map(mode=>({mode,client:new Client({name:"search-test",version:"1.0.0"})}));
  let http:Awaited<ReturnType<typeof serveHttp>>|undefined;
  try{
    http=await serveHttp(runtime,new TokenAuth(cfg,{SEARCH_TOKEN:token,RESTRICTED_TOKEN:restricted}),0);
    for(const [index,{mode,client}] of clients.entries())await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.port}/mcp/${mode}`),{requestInit:{headers:{Authorization:`Bearer ${index===2?restricted:token}`}}}));
    const [native,discovery,denied]=clients.map(c=>c.client);
    assert.ok((await native.listTools()).tools.some(t=>t.name===WEB_SEARCH_NAME));
    assert.ok((await discovery.listTools()).tools.some(t=>t.name===WEB_SEARCH_NAME));
    assert.ok(!(await denied.listTools()).tools.some(t=>t.name===WEB_SEARCH_NAME));
    assert.equal((await denied.callTool({name:WEB_SEARCH_NAME,arguments:{query:"test"}})).isError,true);
    const result=await native.callTool({name:WEB_SEARCH_NAME,arguments:{query:"test",provider:"exa"}});
    assert.equal(Boolean(result.isError),false);assert.equal((result.structuredContent as {provider:string})?.provider,"exa");
    const stats=await discovery.callTool({name:"call_tool",arguments:{id:"purili:get_index_stats",arguments:{}}});
    assert.equal(Boolean(stats.isError),false);
    const quota=await discovery.callTool({name:WEB_SEARCH_NAME,arguments:{query:"test",provider:"purili"}});
    assert.equal(quota.isError,true);assert.match(JSON.stringify(quota.content),/RATE_LIMIT/);
  }finally{
    await Promise.all(clients.map(c=>c.client.close().catch(()=>{})));
    await http?.close();await runtime.close();
  }
});
