import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { Server, createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { Client,StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { parseConfig,TokenAuth } from "../src/config.ts";
import { Runtime } from "../src/runtime.ts";
import { serveHttp } from "../src/mcp/http.ts";
import { createValidator } from "../src/mcp/validator.ts";
type ToolResult=Awaited<ReturnType<Client["callTool"]>>;
function body(result:ToolResult){const content=result.content[0];assert.equal(content.type,"text");if(content.type!=="text")throw new Error("Expected text");return content.text;}
const config=()=>parseConfig(JSON.parse(readFileSync(new URL("../config.example.json",import.meta.url),"utf8")));
const client=()=>new Client({name:"mvp-test",version:"1.0.0"});

test("Ajv accepts valid object schema, rejects invalid and unsafe/unsupported schemas",()=>{
  const validate=createValidator();const schema={type:"object",properties:{text:{type:"string",maxLength:5}},required:["text"],additionalProperties:false};
  assert.equal(validate(schema,{text:"hello"}),true);
  assert.equal(validate(schema,{text:"long text"}),false);
  assert.equal(validate(schema,{text:"hello",extra:true}),false);
  assert.equal(validate({type:"object",properties:{x:{type:"string",pattern:"(a+)+$"}}},{x:"a"}),false);
  assert.equal(validate({type:"object",$ref:"https://example.invalid/schema"},{}),false);
});

test("real stdio MCP gateway exposes both upstreams and rejects cross-profile calls",{timeout:40_000},async()=>{
  const c=client();
  try{
    await c.connect(new StdioClientTransport({command:process.execPath,args:["src/main.ts","--profile","developer","--mode","discovery"],stderr:"pipe"}));
    const listed=await c.listTools();assert.ok(listed.tools.some(t=>t.name==="search_tools"));
    const res=await c.callTool({name:"search_tools",arguments:{query:"echo"}});assert.equal(Boolean(res.isError),false);
    const found=JSON.parse(body(res));assert.deepEqual(found.map((t:{id:string})=>t.id),["alpha:echo"]);
    const alpha=await c.callTool({name:"call_tool",arguments:{id:"alpha:echo",arguments:{text:"hello"}}});assert.equal(body(alpha),"alpha:hello");
    const beta=await c.callTool({name:"call_tool",arguments:{id:"beta:echo",arguments:{text:"secret"}}});assert.equal(beta.isError,true);
    const write=await c.callTool({name:"call_tool",arguments:{id:"alpha:write_note",arguments:{text:"secret"}}});assert.equal(write.isError,true);assert.match(body(write),/APPROVAL_REQUIRED/);
    const direct=listed.tools.find(t=>t.name.startsWith("bb_"));assert.ok(direct);
    assert.equal(body(await c.callTool({name:direct.name,arguments:{text:"direct"}})),"alpha:direct");
  }finally{await c.close();}
});

test("authenticated HTTP native/discovery share quotas and operator approval, catalog refreshes",{timeout:60_000},async()=>{
  const cfg=config();cfg.profiles.developer.tokenEnv="DEV_TOKEN";cfg.profiles.researcher.tokenEnv="RESEARCH_TOKEN";cfg.http.adminTokenEnv="ADMIN_TOKEN";
  cfg.profiles.developer.maxCalls=2;
  cfg.tools.push({id:"alpha:recent_note",effect:"read",groups:["operator"],tags:["note"],direct:false});
  const dev="D".repeat(32),res="R".repeat(32),admin="A".repeat(32);
  const runtime=new Runtime(cfg,true);await runtime.start();
  let http:Awaited<ReturnType<typeof serveHttp>>|undefined;
  const c=client(),r=client(),n=client();
  try{
    assert.equal(runtime.upstreams.health().filter(x=>x.state==="ready").length,2);
    http=await serveHttp(runtime,new TokenAuth(cfg,{DEV_TOKEN:dev,RESEARCH_TOKEN:res,ADMIN_TOKEN:admin}),0);
    const base=`http://127.0.0.1:${http.port}`;
    const transport=(mode:string,token:string)=>new StreamableHTTPClientTransport(new URL(`${base}/mcp/${mode}`),{requestInit:{headers:{Authorization:`Bearer ${token}`}}});
    await c.connect(transport("discovery",dev));await r.connect(transport("discovery",res));await n.connect(transport("native",dev));
    assert.equal((await fetch(`${base}/admin/approvals`)).status,401);
    assert.equal((await fetch(`${base}/admin/approvals`,{headers:{Authorization:`Bearer ${dev}`}})).status,403);
    assert.equal((await fetch(`${base}/admin/health`,{headers:{Authorization:`Bearer ${admin}`,Origin:"https://other.invalid"}})).status,403);
    assert.equal(body(await r.callTool({name:"call_tool",arguments:{id:"beta:echo",arguments:{text:"r"}}})),"beta:r");
    assert.equal((await r.callTool({name:"get_tool_schema",arguments:{id:"alpha:echo"}})).isError,true);
    const native=await n.listTools();assert.equal(native.tools.length,2);
    const denied=await c.callTool({name:"call_tool",arguments:{id:"alpha:write_note",arguments:{text:"note"}}});
    assert.equal(denied.isError,true);const requestId=JSON.parse(body(denied)).approvalId;assert.ok(requestId);
    const pending=await fetch(`${base}/admin/approvals`,{headers:{Authorization:`Bearer ${admin}`}});assert.equal(pending.status,200);
    assert.equal((await pending.json())[0].arguments.text,"note");
    const approval=await fetch(`${base}/admin/approvals/${requestId}/approve`,{method:"POST",headers:{Authorization:`Bearer ${admin}`}});assert.equal(approval.status,200);
    const saved=await c.callTool({name:"call_tool",arguments:{id:"alpha:write_note",arguments:{text:"note"}}});assert.equal(body(saved),"Note saved");
    // The polling interval is 30 s: the catalog must refresh via notification.
    for(let i=0;i<100&&!runtime.gateway("developer").searchTools("recent_note").some(t=>t.id==="alpha:recent_note");i++)await delay(20);
    const note=await c.callTool({name:"call_tool",arguments:{id:"alpha:recent_note",arguments:{}}});assert.equal(body(note),"note");
    const replay=await c.callTool({name:"call_tool",arguments:{id:"alpha:write_note",arguments:{text:"note"}}});assert.equal(replay.isError,true);
    const echo=native.tools.find(t=>t.description?.includes("Echo text"));assert.ok(echo);
    const quota=await n.callTool({name:echo.name,arguments:{text:"rate limit"}});assert.equal(quota.isError,true);assert.match(body(quota),/RATE_LIMIT/);
    const audit=await fetch(`${base}/admin/audit`,{headers:{Authorization:`Bearer ${admin}`}});assert.equal(audit.status,200);assert.ok(!(await audit.text()).includes('"text":"note"'));
  }finally{
    await Promise.all([c.close().catch(()=>{}),r.close().catch(()=>{}),n.close().catch(()=>{})]);
    await http?.close();await runtime.close();
  }
});

test("HTTP upstream is negotiated, paginated, called and removed on refresh failure",{timeout:40_000},async()=>{
  const handler=createMcpHandler(()=>{
    const server=new Server({name:"http-fixture",version:"1.0.0"},{capabilities:{tools:{}}});
    const inputSchema={type:"object" as const,properties:{text:{type:"string"}},required:["text"]};
    server.setRequestHandler("tools/list",async({params})=>params?.cursor
      ?{tools:[{name:"second",inputSchema}]}
      :{tools:[{name:"echo",inputSchema}],nextCursor:"second"});
    server.setRequestHandler("tools/call",async({params})=>({content:[{type:"text",text:`http:${params.arguments?.text}`}]}));
    return server;
  });
  const route=toNodeHandler(handler);
  let available=true;
  const upstream=createServer((req,res)=>{
    if(!available){res.writeHead(503).end();return;}
    void route(req,res);
  });
  await new Promise<void>(resolve=>upstream.listen(0,"127.0.0.1",resolve));
  const address=upstream.address();assert.ok(address&&typeof address!=="string");
  const cfg=config();cfg.servers.alpha={transport:"http",url:`http://127.0.0.1:${address.port}/mcp`};
  cfg.tools.push({id:"alpha:second",effect:"read",groups:["core"],tags:[],direct:false});
  const runtime=new Runtime(cfg);
  try{
    await runtime.start();
    assert.equal(runtime.upstreams.health().find(h=>h.server==="alpha")?.tools,2);
    const gateway=runtime.gateway("developer");
    assert.equal(gateway.searchTools("second")[0].id,"alpha:second");
    const result=await gateway.callTool("alpha:echo",{text:"hello"});
    assert.deepEqual(result,{content:[{type:"text",text:"http:hello"}]});
    available=false;await runtime.upstreams.refresh("alpha");
    assert.equal(gateway.searchTools("echo").length,0);
    assert.equal(runtime.upstreams.health().find(h=>h.server==="alpha")?.state,"offline");
    assert.ok(runtime.incidents.list().some(i=>i.server==="alpha"&&!i.resolvedAt));
    available=true;await delay(2100);await runtime.upstreams.refresh("alpha");
    assert.equal(runtime.upstreams.health().find(h=>h.server==="alpha")?.state,"ready");
    assert.ok(runtime.incidents.list().some(i=>i.server==="alpha"&&i.resolvedAt));
    assert.equal(gateway.searchTools("echo")[0].id,"alpha:echo");
    assert.deepEqual(await gateway.callTool("alpha:echo",{text:"recovered"}),{content:[{type:"text",text:"http:recovered"}]});
  }finally{
    await runtime.close();await handler.close();upstream.closeAllConnections();
    await new Promise<void>((resolve,reject)=>upstream.close(err=>err?reject(err):resolve()));
  }
});
