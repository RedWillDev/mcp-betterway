import { createServer } from "node:http";
import { randomBytes,timingSafeEqual } from "node:crypto";
import { OAuthSession } from "./oauth.ts";
import type { Config } from "../config.ts";

/** One local operator-initiated PKCE flow. No authorization URL or code in logs. */
export async function login(config:Config,name:string,show:(url:string)=>void){
  const server=config.servers[name];
  if(server?.transport!=="http"||server.oauth?.flow!=="authorization_code"||
    (server.credentialsExpireAt!==undefined&&server.credentialsExpireAt<=Date.now()))throw new Error("Invalid OAuth server");
  const session=new OAuthSession(name,server.url,server.oauth,config.database,true);
  const target=await session.startLogin();
  const port=server.oauth.redirectPort;
  const address="127.0.0.1:"+port;
  const launch="/login/"+randomBytes(32).toString("hex");
  let used=false,started=false;
  const result=Promise.withResolvers<void>();
  const http=createServer({requestTimeout:10000,headersTimeout:5000,maxHeaderSize:8192},async(req,res)=>{
    res.setHeader("Cache-Control","no-store");
    res.setHeader("Referrer-Policy","no-referrer");
    res.setHeader("Content-Type","text/plain; charset=utf-8");
    res.setHeader("Content-Security-Policy","default-src 'none'; frame-ancestors 'none'");
    const reject=()=>res.writeHead(400).end("Invalid request");
    if(req.headers.host!==address||req.method!=="GET"||!req.url||req.url.length>8192||used)return reject();
    if(req.url===launch&&!started){
      started=true;
      res.writeHead(302,{Location:target.href}).end();
      return;
    }
    if(!started||!req.url.startsWith("/callback?"))return reject();
    const query=new URLSearchParams(req.url.slice(10));
    const state=Buffer.from(query.get("state")??""),expected=Buffer.from(session.state());
    if(state.length!==expected.length||!timingSafeEqual(state,expected)||
      ["state","code","iss","error"].some(key=>query.getAll(key).length>1))return reject();
    used=true;
    try{
      if(query.has("error"))throw new Error("Denied");
      await session.finishLogin(query.get("code")??"",query.get("iss")??undefined);
      res.end("Authorization complete. You can close this window.");
      result.resolve();
    }catch{
      res.writeHead(400).end("Authorization failed");
      result.reject(new Error("OAuth login failed"));
    }
  });
  http.maxConnections=8;
  await new Promise<void>((resolve,reject)=>{
    http.once("error",reject);
    http.listen(port,"127.0.0.1",resolve);
  });
  const timer=setTimeout(()=>{
    // Once the callback is consumed, the token exchange has its own deadline.
    if(!used){
      used=true;
      result.reject(new Error("OAuth login timed out"));
    }
  },180000);
  try{
    show("http://"+address+launch);
    await result.promise;
  }finally{
    clearTimeout(timer);
    await new Promise<void>(resolve=>{
      http.close(()=>resolve());
      http.closeAllConnections();
    });
  }
}
