import assert from "node:assert/strict";
import { getEncoding } from "js-tiktoken";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { parseConfig, TokenAuth } from "../src/config.ts";
import { Runtime } from "../src/runtime.ts";
import { serveHttp } from "../src/mcp/http.ts";

const image=process.env.BETTERWAY_SANDBOX_IMAGE;
assert.match(image??"",/^sha256:[a-f0-9]{64}$/,"Supply the locally built sandbox image id");
const token="B".repeat(32);
const config=parseConfig({servers:Object.fromEntries(["alpha","beta"].map(name=>[name,{transport:"stdio",command:process.execPath,args:["src/fixtures/records-upstream.ts",name]}])),
  tools:["alpha","beta"].map(name=>({id:`${name}:records`,groups:["records"],effect:"read",direct:true})),profiles:{researcher:{groups:["records"],tokenEnv:"BENCH_TOKEN"}},codeMode:{image,profiles:["researcher"]}});
const runtime=new Runtime(config);await runtime.start();
const http=await serveHttp(runtime,new TokenAuth(config,{BENCH_TOKEN:token}),0);
const clients:Client[]=[];
const connect=async(mode:string)=>{const c=new Client({name:"codemode-benchmark",version:"1.0.0"});clients.push(c);await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.port}/mcp/${mode}`),{requestInit:{headers:{Authorization:`Bearer ${token}`}}}));return c;};
type Result=Awaited<ReturnType<Client["callTool"]>>;
const text=(r:Result)=>{assert.equal(Boolean(r.isError),false);const c=r.content[0];assert.equal(c.type,"text");return (c as {text:string}).text;};
const pick=(results:Result[])=>results.flatMap(r=>(JSON.parse(text(r)) as {id:string;keep:boolean}[]).filter(row=>row.keep).map(row=>row.id)).sort();
const tokenizer=getEncoding("o200k_base");
const tokens=(value:unknown)=>tokenizer.encode(JSON.stringify(value)).length;
const expected=["alpha:42","beta:42"];
const median=(values:number[])=>[...values].sort((a,b)=>a-b)[Math.floor(values.length/2)];
try{
  const native=await connect("native"),discovery=await connect("discovery"),code=await connect("codemode");
  const aliases=(await native.listTools()).tools.map(t=>t.name);assert.equal(aliases.length,2);
  const samples:{mode:string;durationMs:number;calls:number;wireResultTokens:number;selectedTokens:number}[]=[];
  for(let trial=0;trial<3;trial++){
    let start=performance.now();
    const raw=await Promise.all(aliases.map(name=>native.callTool({name,arguments:{}})));
    const nativeTime=performance.now()-start;assert.deepEqual(pick(raw),expected);
    samples.push({mode:"native",durationMs:nativeTime,calls:2,wireResultTokens:tokens(raw),selectedTokens:tokens(raw)});

    start=performance.now();
    const wrapped=await Promise.all(["alpha:records","beta:records"].map(id=>discovery.callTool({name:"call_tool",arguments:{id,arguments:{}}})));
    const clientSelection=pick(wrapped),clientTime=performance.now()-start;assert.deepEqual(clientSelection,expected);
    samples.push({mode:"client_code",durationMs:clientTime,calls:2,wireResultTokens:tokens(wrapped),selectedTokens:tokens(clientSelection)});

    start=performance.now();
    const server=await code.callTool({name:"execute_code",arguments:{code:`const results=await Promise.all([tools.call("alpha:records",{}),tools.call("beta:records",{})]);return results.flatMap(r=>JSON.parse(r.content[0].text).filter(row=>row.keep).map(row=>row.id)).sort();`}},{timeout:30_000});
    const serverTime=performance.now()-start;const selection=JSON.parse(text(server));assert.deepEqual(selection,expected);
    samples.push({mode:"server_code",durationMs:serverTime,calls:1,wireResultTokens:tokens([server]),selectedTokens:tokens(selection)});
  }
  const summary=["native","client_code","server_code"].map(mode=>{
    const group=samples.filter(s=>s.mode===mode);
    return {mode,trials:group.length,medianMs:Number(median(group.map(s=>s.durationMs)).toFixed(2)),
      calls:group[0].calls,wireResultTokens:group[0].wireResultTokens,selectedTokens:group[0].selectedTokens};
  });
  console.log(JSON.stringify({node:process.version,encoding:"o200k_base",recordsPerServer:80,summary},null,2));
}finally{await Promise.all(clients.map(c=>c.close().catch(()=>{})));await http.close();await runtime.close();}
