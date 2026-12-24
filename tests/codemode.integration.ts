import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { parseConfig, TokenAuth } from "../src/config.ts";
import { Runtime } from "../src/runtime.ts";
import { serveHttp } from "../src/mcp/http.ts";

const image=process.env.BETTERWAY_SANDBOX_IMAGE;
assert.match(image??"",/^sha256:[a-f0-9]{64}$/,"Build the sandbox image and supply BETTERWAY_SANDBOX_IMAGE");
const config=()=>{
  const raw=JSON.parse(readFileSync(new URL("../config.example.json",import.meta.url),"utf8"));
  raw.profiles.developer.groups.push("research");
  raw.profiles.limited={groups:["core"],tokenEnv:"LIMITED_TOKEN"};
  raw.profiles.developer.tokenEnv="DEV_TOKEN";raw.profiles.researcher.tokenEnv="RESEARCH_TOKEN";
  raw.http.adminTokenEnv="ADMIN_TOKEN";
  raw.codeMode={image,profiles:["developer","limited"]};
  return parseConfig(raw);
};
function value(result:Awaited<ReturnType<Client["callTool"]>>){
  assert.equal(Boolean(result.isError),false,JSON.stringify(result.content));
  const item=result.content[0];assert.equal(item.type,"text");
  return JSON.parse((item as {text:string}).text);
}
const jobContainers=()=>execFileSync("docker",["ps","-a","--filter","name=betterway-job-","--format","{{.ID}}"],{encoding:"utf8",timeout:5000}).trim().split(/\s+/).filter(Boolean);

test("isolated HTTP Code Mode aggregates two MCPs, applies shared grants, and supports operator approvals",{timeout:90_000},async()=>{
  const cfg=config(), runtime=new Runtime(cfg,true);
  const dev="D".repeat(32),limited="L".repeat(32),research="R".repeat(32),admin="A".repeat(32);
  await runtime.start();
  const http=await serveHttp(runtime,new TokenAuth(cfg,{DEV_TOKEN:dev,LIMITED_TOKEN:limited,RESEARCH_TOKEN:research,ADMIN_TOKEN:admin}),0);
  const base=`http://127.0.0.1:${http.port}`;
  const clients:Client[]=[];
  const connect=async(mode:string,token:string)=>{
    const c=new Client({name:"code-test",version:"1.0.0"});clients.push(c);
    await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/${mode}`),{requestInit:{headers:{Authorization:`Bearer ${token}`}}}));return c;
  };
  const execute=(c:Client,code:string)=>c.callTool({name:"execute_code",arguments:{code}},{timeout:30_000});
  try{
    const native=await connect("native",dev),discovery=await connect("discovery",dev),code=await connect("codemode",dev),restricted=await connect("codemode",limited);
    assert.ok(!(await native.listTools()).tools.some(t=>t.name==="execute_code"));
    assert.ok(!(await discovery.listTools()).tools.some(t=>t.name==="execute_code"));
    assert.ok((await code.listTools()).tools.some(t=>t.name==="execute_code"));
    assert.equal((await fetch(`${base}/mcp/codemode`,{headers:{Authorization:`Bearer ${research}`}})).status,403);
    assert.equal((await execute(native,"return 1;")).isError,true);
    assert.deepEqual(value(await execute(code,`const hits=await tools.search("echo");
      const schemas=await Promise.all(hits.map(hit=>tools.schema(hit.id)));
      const results=await Promise.all(schemas.map(tool=>tools.call(tool.id,{text:"hello"})));
      return results.map(r=>r.content[0].text).sort();`)),["alpha:hello","beta:hello"]);
    const denied=value(await execute(restricted,`const list=await tools.search("echo");let call,schema;
      try{await tools.call("beta:echo",{text:"denied"})}catch(e){call=e.code}
      try{await tools.schema("beta:echo")}catch(e){schema=e.code}
      return {ids:list.map(t=>t.id),call,schema};`));
    assert.deepEqual(denied,{ids:["alpha:echo"],call:"NOT_AVAILABLE",schema:"NOT_AVAILABLE"});
    const limitedNative=await connect("native",limited),limitedDiscovery=await connect("discovery",limited);
    assert.ok(!(await limitedNative.listTools()).tools.some(t=>t.description?.includes("beta")));
    assert.equal((await limitedDiscovery.callTool({name:"call_tool",arguments:{id:"beta:echo",arguments:{text:"denied"}}})).isError,true);
    const writeCode=`try{const result=await tools.call("alpha:write_note",{text:"approved"});return result.content[0].text;}catch(e){return {code:e.code,approvalId:e.approvalId}}`;
    const approval=value(await execute(code,writeCode));assert.equal(approval.code,"APPROVAL_REQUIRED");assert.ok(approval.approvalId);
    const approved=await fetch(`${base}/admin/approvals/${approval.approvalId}/approve`,{method:"POST",headers:{Authorization:`Bearer ${admin}`}});assert.equal(approved.status,200);
    assert.equal(value(await execute(code,writeCode)),"Note saved");
    assert.equal(value(await execute(code,writeCode)).code,"APPROVAL_REQUIRED");
    const uncaught=await execute(code,'return await tools.call("alpha:write_note",{text:"uncaught"})');
    assert.equal(uncaught.isError,true);
    const errorItem=uncaught.content[0];assert.equal(errorItem.type,"text");
    const errorBody=JSON.parse((errorItem as {text:string}).text);assert.equal(errorBody.code,"APPROVAL_REQUIRED");assert.ok(errorBody.approvalId);
    assert.equal(value(await execute(code,`try{await tools.call("alpha:echo",{text:123})}catch(e){return e.code}`)),"INVALID_ARGUMENTS");
    const audit=runtime.audit.list();assert.ok(audit.some(a=>a.toolId==="beta:echo"&&a.profile==="developer"));
    assert.ok(audit.some(a=>a.toolId==="execute_code"&&a.profile==="developer"));
    assert.ok(!JSON.stringify(audit).includes("approved"));
  }finally{await Promise.all(clients.map(c=>c.close().catch(()=>{})));await http.close();await runtime.close();}
});

test("sandbox refuses host APIs, environment, filesystem and direct network; jobs are isolated",{timeout:90_000},async()=>{
  const cfg=config(),runtime=new Runtime(cfg);await runtime.start();
  const dir=mkdtempSync(join(tmpdir(),"betterway-sentinel-")),file=join(dir,"secret.txt");
  const secret="BETTERWAY_PRIVATE_SENTINEL";writeFileSync(file,secret);process.env.BETTERWAY_TEST_SECRET=secret;
  try{
    const code=runtime.codeMode("developer")!;
    const result=await code.execute({code:`let fileDenied=false,networkDenied=false,importDenied=false;
      try{const fs=await import("node:fs");return fs.readFileSync(${JSON.stringify(file)},"utf8")}catch(e){fileDenied=true}
      try{await fetch("http://127.0.0.1:8765/")}catch(e){networkDenied=true}
      try{await import("node:child_process")}catch(e){importDenied=true}
      globalThis.jobSecret="job-private";
      return {fileDenied,networkDenied,importDenied,process:typeof process,require:typeof require,env:typeof Deno,raw:typeof globalThis.__betterwayRpc,worker:typeof Worker};`});
    assert.deepEqual(result,{fileDenied:true,networkDenied:true,importDenied:true,process:"undefined",require:"undefined",env:"undefined",raw:"undefined",worker:"undefined"});
    assert.ok(!JSON.stringify(result).includes(secret));
    assert.equal(await code.execute({code:"return typeof globalThis.jobSecret"}),"undefined");
    assert.equal(await runtime.codeMode("limited")!.execute({code:"return typeof globalThis.jobSecret"}),"undefined");
  }finally{delete process.env.BETTERWAY_TEST_SECRET;unlinkSync(file);rmdirSync(dir);await runtime.close();}
});

test("job bounds cover RPC count, parallelism, code length, output, heap, stack and CPU",{timeout:90_000},async()=>{
  const runtime=new Runtime(config());await runtime.start();
  const code=runtime.codeMode("developer")!;
  try{
    const calls=await code.execute({code:`let denied;for(let i=0;i<17;i++){try{await tools.schema("alpha:echo")}catch(e){denied=e.code}}return denied;`});
    assert.equal(calls,"RATE_LIMIT");
    const concurrent=await code.execute({code:`const results=await Promise.allSettled(Array.from({length:5},()=>tools.call("alpha:echo",{text:"parallel"}))); return results.map(r=>r.status);`});
    assert.deepEqual(concurrent,["fulfilled","fulfilled","fulfilled","fulfilled","rejected"]);
    await assert.rejects(code.execute({code:"x".repeat(17000)}),{code:"INVALID_ARGUMENTS"});
    await assert.rejects(code.execute({code:'return "x".repeat(70000)'}),{code:"OUTPUT_TOO_LARGE"});
    await assert.rejects(code.execute({code:'const a=[];while(true)a.push("x".repeat(10000)+a.length)'}),{code:"SCRIPT_ERROR"});
    await assert.rejects(code.execute({code:'function f(){return f()} return f()'}),{code:"SCRIPT_ERROR"});
    const start=performance.now();await assert.rejects(code.execute({code:"while(true){}"}),{code:"SCRIPT_ERROR"});
    assert.ok(performance.now()-start<15_000);
  }finally{await runtime.close();}
});

test("container restrictions are effective, cancellation cleans jobs and admission is bounded",{timeout:60_000},async()=>{
  const cfg=config();cfg.profiles.third={groups:["core"],deny:[],maxCalls:10,maxConcurrent:2};cfg.codeMode!.profiles.push("third");
  const runtime=new Runtime(cfg);await runtime.start();
  const baseline=jobContainers(),code=runtime.codeMode("developer")!,abort=new AbortController();
  const running=code.execute({code:"await new Promise(()=>{});return 1;"},abort.signal);
  const rejection=assert.rejects(running,{code:"TIMEOUT"});
  try{
    let active:string|undefined;
    for(let i=0;i<100&&!active;i++){active=jobContainers().find(id=>!baseline.includes(id));if(!active)await delay(50);}
    assert.ok(active,"Sandbox container was not created");
    const [inspect]=JSON.parse(execFileSync("docker",["inspect",active],{encoding:"utf8",timeout:5000}));
    assert.equal(inspect.HostConfig.NetworkMode,"none");assert.equal(inspect.HostConfig.ReadonlyRootfs,true);
    assert.equal(inspect.HostConfig.Privileged,false);assert.equal(inspect.Config.User,"1000:1000");
    assert.equal(inspect.HostConfig.Memory,128*1024*1024);assert.equal(inspect.HostConfig.MemorySwap,128*1024*1024);
    assert.equal(inspect.HostConfig.NanoCpus,500_000_000);assert.equal(inspect.HostConfig.PidsLimit,32);
    assert.ok(inspect.HostConfig.CapDrop.includes("ALL"));assert.ok(inspect.HostConfig.SecurityOpt.some((s:string)=>s.includes("no-new-privileges")));
    assert.equal(inspect.Mounts.length,0);assert.equal(inspect.HostConfig.LogConfig.Type,"none");
    assert.equal(inspect.HostConfig.AutoRemove,true);assert.ok(inspect.HostConfig.Ulimits.some((u:{Name:string;Hard:number})=>u.Name==="cpu"&&u.Hard===10));
    await assert.rejects(code.execute({code:"return 2"}),{code:"BUSY"});
    const another=new AbortController();
    const second=assert.rejects(runtime.codeMode("limited")!.execute({code:"await new Promise(()=>{});return 1;"},another.signal),{code:"TIMEOUT"});
    try{await assert.rejects(runtime.codeMode("third")!.execute({code:"return 2"}),{code:"BUSY"});}
    finally{another.abort();await second;}
    abort.abort();await rejection;
    assert.ok(!jobContainers().includes(active));
    assert.equal(await code.execute({code:"return 3"}),3);
    assert.equal(await code.execute({code:"return null"}),null);
    assert.equal(await code.execute({code:"return false"}),false);
  }finally{abort.abort();await rejection;await runtime.close();}
});

test("the broker rejects incomplete, duplicate and unsuccessful terminal responses",{timeout:45000},async t=>{
  const runtime=new Runtime(config());
  await runtime.start();
  const frame=JSON.stringify({type:"result",value:42})+"\n";
  const cases=[[frame,1],[frame+frame,0],[frame+"partial",0],[frame.trimEnd(),0]] as const;
  const spawn=childProcess.spawn;
  let index=0;
  // Keep Docker creation and cleanup real, but substitute the attached runner's output.
  t.mock.method(childProcess,"spawn",(command:string,args:string[])=>{
    assert.equal(command,"docker");
    assert.equal(args[0],"start");
    const [output,status]=cases[index++];
    return spawn(process.execPath,["-e","process.stdout.write(process.argv[1]);process.exitCode=Number(process.argv[2])",output,String(status)]);
  });
  syncBuiltinESMExports();
  try{
    for(const _case of cases){
      await assert.rejects(runtime.codeMode("developer")!.execute({code:"return 42"}),{code:"SCRIPT_ERROR"});
    }
    assert.equal(index,cases.length);
  }finally{
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await runtime.close();
  }
});

test("Code Mode universal search uses the same provider grants and quota as direct calls",{timeout:45_000},async()=>{
  const raw=JSON.parse(readFileSync(new URL("../config.web-search.example.json",import.meta.url),"utf8"));
  raw.codeMode={image,profiles:["researcher","restricted"]};raw.profiles.researcher.maxCalls=1;
  for(const name of ["exa","purili"])raw.servers[name]={transport:"stdio",command:process.execPath,args:["src/fixtures/search-upstream.ts",name]};
  const runtime=new Runtime(parseConfig(raw));await runtime.start();
  try{
    const result=await runtime.codeMode("researcher")!.execute({code:'const result=await tools.webSearch({query:"example",provider:"exa"});return {provider:result.provider,url:result.results[0].url};'});
    assert.deepEqual(result,{provider:"exa",url:"https://example.com/"});
    await assert.rejects(runtime.webSearch("researcher")!.search({query:"example",provider:"purili"}),{code:"RATE_LIMIT"});
    assert.equal(await runtime.codeMode("restricted")!.execute({code:'try{await tools.webSearch({query:"example"})}catch(e){return e.code}'}),"NOT_AVAILABLE");
  }finally{await runtime.close();}
});

test("missing immutable sandbox image fails closed without running code on the host",{timeout:30_000},async()=>{
  const cfg=config();cfg.codeMode!.image=`sha256:${"0".repeat(64)}`;
  const runtime=new Runtime(cfg);await runtime.start();const before=jobContainers();
  try{
    await assert.rejects(runtime.codeMode("developer")!.execute({code:"return typeof process"}),{code:"NOT_AVAILABLE"});
    assert.deepEqual(jobContainers().filter(id=>!before.includes(id)),[]);
  }finally{await runtime.close();}
});

test("the absolute job deadline aborts an unresolved promise and removes its container",{timeout:45_000},async()=>{
  const runtime=new Runtime(config());await runtime.start();const before=jobContainers();
  try{
    const start=performance.now();
    await assert.rejects(runtime.codeMode("developer")!.execute({code:"await new Promise(()=>{});return 1;"}),{code:"TIMEOUT"});
    assert.ok(performance.now()-start<35_000);
    assert.deepEqual(jobContainers().filter(id=>!before.includes(id)),[]);
  }finally{await runtime.close();}
});

test("Code Mode works via stdio with the explicit configured profile",{timeout:45_000},async()=>{
  const dir=mkdtempSync(join(tmpdir(),"betterway-code-config-")),file=join(dir,"config.json");
  const cfg=config();delete cfg.profiles.developer.tokenEnv;delete cfg.profiles.limited.tokenEnv;delete cfg.profiles.researcher.tokenEnv;delete cfg.http.adminTokenEnv;
  for(const server of Object.values(cfg.servers))if(server.transport==="stdio")server.cwd=process.cwd();
  writeFileSync(file,JSON.stringify(cfg));
  const client=new Client({name:"code-stdio",version:"1.0.0"});
  try{
    await client.connect(new StdioClientTransport({command:process.execPath,args:["src/main.ts","--config",file,"--mode","codemode","--profile","developer"],stderr:"ignore"}));
    const result=await client.callTool({name:"execute_code",arguments:{code:'const r=await tools.call("alpha:echo",{text:"stdio"});return r.content[0].text;'}},{timeout:30_000});
    assert.equal(value(result),"alpha:stdio");
  }finally{await client.close();unlinkSync(file);rmdirSync(dir);}
});
