import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { TokenAuth } from "../config.ts";
import type { Runtime } from "../runtime.ts";
import { buildServer } from "./surface.ts";
import type { Mode } from "./surface.ts";

function send(res:ServerResponse,status:number,value:unknown){
  res.writeHead(status,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"});res.end(JSON.stringify(value));
}

/** Local-only HTTP mode. No profile token or operator token is inferred from requests. */
export async function serveHttp(runtime:Runtime,auth:TokenAuth,port=runtime.config.http.port){
  const handlers=new Map<string,ReturnType<typeof createMcpHandler>>();
  const routes=new Map<string,ReturnType<typeof toNodeHandler>>();
  for(const name of Object.keys(runtime.config.profiles))for(const mode of ["native","discovery","codemode"] as const){
    const codeMode=runtime.codeMode(name);
    if(mode==="codemode"&&!codeMode)continue;
    const key=`${name}:${mode}`,handler=createMcpHandler(()=>buildServer(runtime.gateway(name),mode,runtime.webSearch(name),codeMode));
    handlers.set(key,handler);routes.set(key,toNodeHandler(handler,{maxRequestBodySize:128*1024}));
  }
  const server=createServer({requestTimeout:20_000,headersTimeout:10_000,maxHeaderSize:8192},async(req,res)=>{
    res.setHeader("Cache-Control","no-store");
    // Binding loopback is necessary but not sufficient: protect against DNS rebinding and browser origins.
    const actualPort=req.socket.localPort;
    const hosts=[`127.0.0.1:${actualPort}`,`localhost:${actualPort}`];
    if(!req.headers.host||!hosts.includes(req.headers.host.toLowerCase())||
      (req.headers.origin!==undefined&&!hosts.map(h=>`http://${h}`).includes(req.headers.origin))){send(res,403,{error:"Forbidden host or origin"});return;}
    const path=req.url??"";
    const principal=auth.authenticate(req.headers.authorization);
    if(!principal){res.setHeader("WWW-Authenticate","Bearer");send(res,401,{error:"Unauthorized"});return;}
    if(path==="/admin/approvals"&&req.method==="GET"&&principal==="admin"){send(res,200,runtime.approvals.list());return;}
    if(path==="/admin/audit"&&req.method==="GET"&&principal==="admin"){send(res,200,runtime.audit.list());return;}
    if(path==="/admin/health"&&req.method==="GET"&&principal==="admin"){send(res,200,runtime.upstreams.health());return;}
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
  await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(port,"127.0.0.1",()=>{server.off("error",reject);resolve();});});
  const address=server.address();if(!address||typeof address==="string")throw new Error("Missing server address");
  return {port:address.port,async close(){await Promise.all([...handlers.values()].map(h=>h.close()));server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(err=>err?reject(err):resolve()));}};
}
