import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
    await runtime.upstreams.refresh("alpha");
    const note=await c.callTool({name:"call_tool",arguments:{id:"alpha:recent_note",arguments:{}}});assert.equal(body(note),"note");
    const replay=await c.callTool({name:"call_tool",arguments:{id:"alpha:write_note",arguments:{text:"note"}}});assert.equal(replay.isError,true);
    const audit=await fetch(`${base}/admin/audit`,{headers:{Authorization:`Bearer ${admin}`}});assert.equal(audit.status,200);assert.ok(!(await audit.text()).includes('"text":"note"'));
  }finally{
    await Promise.all([c.close().catch(()=>{}),r.close().catch(()=>{}),n.close().catch(()=>{})]);
    await http?.close();await runtime.close();
  }
});
