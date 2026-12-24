import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync,readFileSync,unlinkSync,rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createLoadServer } from "../src/fixtures/load-upstream.ts";
import { Runtime } from "../src/runtime.ts";
import { parseConfig } from "../src/config.ts";
import { login } from "../src/mcp/login.ts";
import { OAuthSession } from "../src/mcp/oauth.ts";

const machine={flow:"client_credentials",issuer:"https://issuer.example",clientId:"example",clientSecretEnv:"TEST_OAUTH_SECRET",scope:"read"};
const server={transport:"http",url:"https://mcp.example/mcp",oauth:machine};
const config={servers:{docs:server},profiles:{reader:{groups:["read"]}},tools:[{id:"docs:tool_1",groups:["read"],effect:"read"}]};
test("OAuth rejects mixed credentials, insecure issuers and untrusted fields",()=>{
  for(const s of [{...server,tokenEnv:"OLD"},{...server,oauth:{...machine,issuer:"http://issuer.example"}},
    {...server,oauth:{...machine,issuer:"https://name:pass@issuer.example"}},{...server,oauth:{...machine,clientSecret:"bad"}},
    {...server,oauth:{...machine,scope:"read\nwrite"}},{...server,oauth:{flow:"authorization_code",issuer:machine.issuer,clientId:"test",scope:"read",redirectPort:12345,keyEnv:"KEY"}}])
    assert.throws(()=>parseConfig({...config,servers:{docs:s}}));
});

test("OAuth provider login, PKCE, refresh, SQLite encryption and real MCP requests",{timeout:30000},async()=>{
  const dir=mkdtempSync(join(tmpdir(),"betterway-oauth-")),file=join(dir,"vault.sqlite");
  process.env.TEST_OAUTH_SECRET="machine_test_secret";
  process.env.TEST_OAUTH_KEY=randomBytes(32).toString("hex");
  let issuer="",challenge="",access="",tokenCalls=0,refreshes=0,requests=0,foreign=false;
  const handler=createMcpHandler(()=>createLoadServer("docs"));
  const route=toNodeHandler(handler);
  const http=createServer(async(req,res)=>{
    const json=(data:unknown)=>res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify(data));
    if(req.url?.startsWith("/.well-known/oauth-protected-resource"))return json({resource:issuer+"/mcp",authorization_servers:[issuer]});
    if(req.url==="/.well-known/oauth-authorization-server")return json({issuer,authorization_endpoint:issuer+"/authorize",
      authorization_response_iss_parameter_supported:true,
      token_endpoint:foreign?"https://elsewhere.invalid/token":issuer+"/token",response_types_supported:["code"],
      code_challenge_methods_supported:["S256"],token_endpoint_auth_methods_supported:["none","client_secret_basic"],
      grant_types_supported:["authorization_code","client_credentials","refresh_token"]});
    if(req.url==="/token"){
      let body="";
      for await(const part of req)body+=part;
      const params=new URLSearchParams(body);
      if(params.get("resource")!==issuer+"/mcp")return res.writeHead(400).end();
      const grant=params.get("grant_type");
      if(grant==="client_credentials"){
        if(req.headers.authorization!=="Basic "+Buffer.from("example:machine_test_secret").toString("base64"))return res.writeHead(401).end();
      }else if(grant==="authorization_code"){
        if(params.get("code")!=="valid_code"||createHash("sha256").update(params.get("code_verifier")??"").digest("base64url")!==challenge)return res.writeHead(400).end();
      }else if(grant==="refresh_token"&&params.get("refresh_token")==="refresh_secret")refreshes++;
      else return res.writeHead(400).end();
      access="test_access_"+(++tokenCalls);
      return json({access_token:access,token_type:"Bearer",expires_in:grant==="authorization_code"?1:3600,
        ...(grant==="authorization_code"?{refresh_token:"refresh_secret"}:{})});
    }
    if(req.url==="/mcp"){
      requests++;
      if(req.headers.authorization!=="Bearer "+access)return res.writeHead(401).end();
      return route(req,res);
    }
    res.writeHead(404).end();
  });
  const bind=async(s:ReturnType<typeof createServer>)=>{
    await new Promise<void>(resolve=>s.listen(0,"127.0.0.1",resolve));
    return (s.address() as {port:number}).port;
  };
  issuer="http://127.0.0.1:"+await bind(http);
  const portProbe=createServer(),redirectPort=await bind(portProbe);
  await new Promise<void>(resolve=>portProbe.close(()=>resolve()));
  const setup=(oauth:unknown)=>parseConfig({...config,database:file,servers:{docs:{transport:"http",url:issuer+"/mcp",oauth}}});
  const run=async(oauth:unknown)=>{
    const runtime=new Runtime(setup(oauth));
    try{
      await runtime.start();
      assert.equal(runtime.upstreams.health()[0].state,"ready");
      const result=await runtime.gateway("reader").callTool("docs:tool_1",{text:"ok"});
      assert.match(JSON.stringify(result),/docs:tool_1:ok/);
      if(oauth===machineConfig){
        const before=requests;
        access="revoked";
        await assert.rejects(runtime.gateway("reader").callTool("docs:tool_1",{text:"once"}),{code:"UPSTREAM_ERROR"});
        assert.equal(requests,before+1);
        await runtime.gateway("reader").callTool("docs:tool_1",{text:"again"});
      }
    }finally{await runtime.close();}
  };
  const machineConfig={...machine,issuer};
  try{
    await run(machineConfig);
    assert.equal(tokenCalls,2);
    foreign=true;
    const rejected=new OAuthSession("docs",issuer+"/mcp",{...machine,flow:"client_credentials",issuer},file);
    await assert.rejects(rejected.token());
    assert.equal(tokenCalls,2);
    foreign=false;
    const oauth={flow:"authorization_code" as const,clientId:"public",issuer,scope:"read",keyEnv:"TEST_OAUTH_KEY",redirectPort};
    const ready=Promise.withResolvers<string>();
    const pending=login(setup(oauth),"docs",ready.resolve);
    const link=await Promise.race([ready.promise,pending.then(()=>"")]);
    const redirect=await fetch(link,{redirect:"manual"});
    const url=new URL(redirect.headers.get("location")!);
    challenge=url.searchParams.get("code_challenge")!;
    assert.equal(url.searchParams.get("code_challenge_method"),"S256");
    const callback=url.searchParams.get("redirect_uri")!;
    assert.equal((await fetch(callback+"?state=wrong&code=valid_code")).status,400);
    const state=url.searchParams.get("state")!;
    assert.equal((await fetch(callback+"?state="+state+"&code=valid_code&code=duplicate")).status,400);
    assert.equal(tokenCalls,2);
    assert.equal((await fetch(callback+"?state="+state+"&code=valid_code&iss="+encodeURIComponent(issuer))).status,200);
    await pending;
    assert.doesNotMatch(readFileSync(file).toString("latin1"),/refresh_secret|test_access_|valid_code|machine_test_secret/);
    const session=new OAuthSession("docs",issuer+"/mcp",oauth,file);
    await Promise.all([session.token(),session.token(),session.token()]);
    assert.equal(refreshes,1);
    await run(oauth);
    assert.equal(refreshes,1);
    assert.ok(requests>0);
    assert.throws(()=>new OAuthSession("docs",issuer+"/mcp",{...oauth,clientId:"other"},file));
    const stale=new OAuthSession("docs",issuer+"/mcp",oauth,file);
    const rejectedHeader="Bearer "+await session.token();
    session.invalidate(rejectedHeader);
    const restarted=new OAuthSession("docs",issuer+"/mcp",oauth,file);
    const renewed=await restarted.token();
    assert.equal(refreshes,2);
    assert.notEqual("Bearer "+renewed,rejectedHeader);
    restarted.invalidate(rejectedHeader);
    assert.equal(await restarted.token(),renewed);
    assert.equal(refreshes,2);
    assert.throws(()=>stale.invalidate(rejectedHeader),/OAuth authorization unavailable/);
    assert.equal(await new OAuthSession("docs",issuer+"/mcp",oauth,file).token(),renewed);
    const interactive=new OAuthSession("docs",issuer+"/mcp",oauth,file,true);
    await interactive.startLogin();
    const beforeMismatch=tokenCalls;
    await assert.rejects(interactive.finishLogin("valid_code"));
    await assert.rejects(interactive.finishLogin("valid_code","https://other.invalid"));
    assert.equal(tokenCalls,beforeMismatch);
  }finally{
    await handler.close();
    http.closeAllConnections();
    await new Promise<void>(resolve=>http.close(()=>resolve()));
    delete process.env.TEST_OAUTH_KEY;
    delete process.env.TEST_OAUTH_SECRET;
    unlinkSync(file);rmdirSync(dir);
  }
});
