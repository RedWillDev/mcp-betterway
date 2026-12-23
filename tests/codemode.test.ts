import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { parseConfig } from "../src/config.ts";
import { AccessPolicy } from "../src/core/policy.ts";
import { Gateway } from "../src/core/gateway.ts";
import { ToolRegistry } from "../src/core/registry.ts";

test("Code Mode is opt-in and accepts only immutable image ids and configured profiles",()=>{
  const raw=JSON.parse(readFileSync(new URL("../config.example.json",import.meta.url),"utf8"));
  assert.equal(parseConfig(raw).codeMode,undefined);
  const image=`sha256:${"a".repeat(64)}`;
  raw.codeMode={image,profiles:["developer"]};
  assert.deepEqual(parseConfig(raw).codeMode,{image,profiles:["developer"]});
  for(const codeMode of [{image:"node:latest",profiles:["developer"]},{image,profiles:["unknown"]},{image,profiles:[]},{image,profiles:["developer","developer"]},{image,profiles:["developer"],network:true}]){
    assert.throws(()=>parseConfig({...raw,codeMode}));
  }
});

test("Gateway cancellation reaches upstream and retains concurrency until the operation settles",async()=>{
  const registry=new ToolRegistry();
  let release!:()=>void, observed=false;
  const settled=new Promise<void>(resolve=>{release=resolve;});
  try{
    registry.replaceServer("alpha",[{name:"echo",inputSchema:{type:"object"}}]);
    const gateway=new Gateway({registry,policy:new AccessPolicy([{toolId:"alpha:echo",effect:"read"}]),validate:()=>true,maxConcurrent:1,
      adapters:new Map([["alpha",{call:async(_name,_args,signal)=>{signal.addEventListener("abort",()=>{observed=true;});await settled;return {};}}]])});
    const controller=new AbortController();
    const call=gateway.callTool("alpha:echo",{},controller.signal);
    await Promise.resolve();controller.abort();
    await assert.rejects(call,{code:"TIMEOUT"});assert.equal(observed,true);
    await assert.rejects(gateway.callTool("alpha:echo",{}),{code:"BUSY"});
    release();await settled;await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(await gateway.callTool("alpha:echo",{}),{});
  }finally{release();registry.close();}
});
