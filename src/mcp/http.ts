import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { TokenAuth } from "../config.ts";
import type { Runtime } from "../runtime.ts";
import { buildServer } from "./surface.ts";
import type { Mode } from "./surface.ts";
import type { HttpSurface } from "../core/observability.ts";

function send(res:ServerResponse,status:number,value:unknown){
  res.writeHead(status,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"});res.end(JSON.stringify(value));
}

/** Local-only HTTP mode. No profile token or operator token is inferred from requests. */
export async function serveHttp(runtime:Runtime,auth:TokenAuth,port=runtime.config.http.port){
  const assets=new Map([
    ["/admin",{type:"text/html; charset=utf-8",body:readFileSync(new URL("../admin/index.html",import.meta.url))}],
    ["/admin/dashboard.css",{type:"text/css; charset=utf-8",body:readFileSync(new URL("../admin/dashboard.css",import.meta.url))}],
    ["/admin/dashboard.js",{type:"text/javascript; charset=utf-8",body:readFileSync(new URL("../admin/dashboard.js",import.meta.url))}],
  ]);
  const handlers=new Map<string,ReturnType<typeof createMcpHandler>>();
  const routes=new Map<string,ReturnType<typeof toNodeHandler>>();
  for(const name of Object.keys(runtime.config.profiles))for(const mode of ["native","discovery","codemode"] as const){
    const codeMode=runtime.codeMode(name);
    if(mode==="codemode"&&!codeMode)continue;
    const key=`${name}:${mode}`,handler=createMcpHandler(()=>buildServer(runtime.gateway(name),mode,runtime.webSearch(name),codeMode));
    handlers.set(key,handler);routes.set(key,toNodeHandler(handler,{maxRequestBodySize:128*1024}));
  }
  const server=createServer({requestTimeout:20_000,headersTimeout:10_000,maxHeaderSize:8192,keepAliveTimeout:5000},async(req,res)=>{
    const path=req.url??"",start=performance.now();
    const surface:HttpSurface=path==="/mcp/native"?"native":path==="/mcp/discovery"?"discovery":path==="/mcp/codemode"?"codemode":path==="/admin"||path.startsWith("/admin/")?"admin":"other";
    let recorded=false;
    const record=(status:number)=>{if(recorded)return;recorded=true;runtime.httpMetrics.record(surface,status,Math.round(performance.now()-start));runtime.telemetry?.http(surface,status);};
    res.once("finish",()=>record(res.statusCode));res.once("close",()=>record(res.writableFinished?res.statusCode:499));
    res.setHeader("Cache-Control","no-store");
    // Binding loopback is necessary but not sufficient: protect against DNS rebinding and browser origins.
    const actualPort=req.socket.localPort;
    const hosts=[`127.0.0.1:${actualPort}`,`localhost:${actualPort}`];
    if(!req.headers.host||!hosts.includes(req.headers.host.toLowerCase())||
      (req.headers.origin!==undefined&&!hosts.map(h=>`http://${h}`).includes(req.headers.origin))){send(res,403,{error:"Forbidden host or origin"});return;}
    const asset=assets.get(path==="/admin/"?"/admin":path);
    if(asset&&req.method==="GET"){
      res.writeHead(200,{"Content-Type":asset.type,"Cache-Control":"no-store","X-Content-Type-Options":"nosniff","X-Frame-Options":"DENY","Referrer-Policy":"no-referrer","Content-Security-Policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"});res.end(asset.body);return;
    }
    const principal=auth.authenticate(req.headers.authorization);
    if(!principal){res.setHeader("WWW-Authenticate","Bearer");send(res,401,{error:"Unauthorized"});return;}
    if(path==="/metrics"&&runtime.config.telemetry?.prometheus){
      if(principal!=="admin"||req.method!=="GET"){send(res,403,{error:"Operator access required"});return;}
      const registry=runtime.telemetry!.registry;
      try {
        const body=await registry.metrics();
        res.writeHead(200,{"Content-Type":registry.contentType,"X-Content-Type-Options":"nosniff"});
        res.end(body);
      }catch{send(res,500,{error:"Metrics unavailable"});}
      return;
    }
    if(path==="/admin/approvals"&&req.method==="GET"&&principal==="admin"){send(res,200,runtime.approvals.list());return;}
    if(path==="/admin/audit"&&req.method==="GET"&&principal==="admin"){send(res,200,runtime.audit.list());return;}
    if(path==="/admin/health"&&req.method==="GET"&&principal==="admin"){send(res,200,runtime.upstreams.health());return;}
    if(path==="/admin/overview"&&req.method==="GET"&&principal==="admin"){send(res,200,runtime.adminOverview());return;}
    if((path==="/admin/catalog"||path.startsWith("/admin/catalog?"))&&req.method==="GET"&&principal==="admin"){
      const params=new URLSearchParams(path.slice("/admin/catalog".length));const query=params.get("query")??"",after=params.get("after")??"",limit=Number(params.get("limit")??50);
      if([...params.keys()].some(k=>!["query","after","limit"].includes(k)||params.getAll(k).length!==1)||query.length>256||after.length>193||!Number.isInteger(limit)||limit<1||limit>100){send(res,400,{error:"Invalid catalog parameters"});return;}
      send(res,200,runtime.adminCatalog(query,after,limit));return;
    }
    if((path==="/admin/policy"||path.startsWith("/admin/policy?"))&&req.method==="GET"&&principal==="admin"){
      const params=new URLSearchParams(path.slice("/admin/policy".length)),profile=params.get("profile")??"",after=params.get("after")??"",limit=Number(params.get("limit")??50);
      if([...params.keys()].some(k=>!["profile","after","limit"].includes(k)||params.getAll(k).length!==1)||!profile||profile.length>64||after.length>193||!Number.isInteger(limit)||limit<1||limit>100){send(res,400,{error:"Invalid policy parameters"});return;}
      const policy=runtime.adminPolicy(profile,after,limit);send(res,policy?200:404,policy??{error:"Unknown profile"});return;
    }
    const decision=/^\/admin\/approvals\/([a-f0-9-]{36})\/(approve|deny)$/.exec(path);
    if(decision&&req.method==="POST"&&principal==="admin"){
      // Operator decisions deliberately accept no request body.
      if(req.headers["transfer-encoding"]||Number(req.headers["content-length"]??0)!==0){send(res,400,{error:"Unexpected body"});return;}
      const ok=runtime.approvals.decide(decision[1],decision[2]==="approve");send(res,ok?200:404,{ok});return;
    }
    if(path.startsWith("/admin/")){send(res,403,{error:"Operator access required"});return;}
    if(!principal.startsWith("profile:")){send(res,403,{error:"Profile token required"});return;}
    if(path!=="/mcp/native"&&path!=="/mcp/discovery"&&path!=="/mcp/codemode"){send(res,404,{error:"Unknown endpoint"});return;}
    const mode=path.slice("/mcp/".length) as Mode;
    const route=routes.get(`${principal.slice("profile:".length)}:${mode}`);
    if(!route){send(res,403,{error:"Forbidden"});return;}
    try {await route(req,res);} catch(error){
      if(!res.headersSent)send(res,(error as {status?:number})?.status===413?413:500,{error:"Request failed"});
      else res.end();
    }
  });
  server.maxConnections=128;
  server.maxRequestsPerSocket=1000;
  await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(port,"127.0.0.1",()=>{server.off("error",reject);resolve();});});
  const address=server.address();if(!address||typeof address==="string")throw new Error("Missing server address");
  return {port:address.port,async close(){await Promise.all([...handlers.values()].map(h=>h.close()));server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(err=>err?reject(err):resolve()));}};
}
