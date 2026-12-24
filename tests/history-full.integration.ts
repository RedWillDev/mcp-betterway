import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { statfsSync,unlinkSync,writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { HistoryStore } from "../src/core/history.ts";
import { defaultAdministration } from "../src/config.ts";

// Only run on the isolated 4 MiB tmpfs supplied by the CI container.
const volume="/scratch";
const stat=()=>statfsSync(volume);
assert.equal(stat().type,0x01021994);
assert.equal(stat().blocks*stat().bsize,4*1024*1024);
assert.equal(stat().bavail,stat().blocks);
const file=volume+"/history.sqlite";
const filler=volume+"/filler";
const options={...defaultAdministration,maxEvents:40,maxIncidents:10};
const initial=new HistoryStore(file,options);
initial.append("http",{timestamp:Date.now(),durationMs:0,surface:"native",status:200});
initial.close();

function verify(store:HistoryStore){
  assert.deepEqual(store.load("http",()=>{}).map(e=>e.durationMs),Array.from({length:40},(_,i)=>i));
  assert.equal(store.load("audit",()=>{}).length,1);
  assert.equal(store.load("incidents",()=>{}).length,1);
}

const journal=new DatabaseSync(file+".pending.sqlite");
try{
  journal.exec("BEGIN IMMEDIATE");
  writeFileSync(filler,Buffer.alloc(stat().bavail*stat().bsize),{flag:"wx"});
  assert.equal(stat().bavail,0);
  const child=spawnSync(process.execPath,["--input-type=module","-e",`
    import {HistoryStore} from "./src/core/history.ts";
    const store=new HistoryStore(process.argv[1],JSON.parse(process.argv[2]));
    for(let i=1;i<=39;i++)store.append("http",{timestamp:Date.now(),durationMs:i,surface:"native",status:200});
    store.append("audit",{timestamp:Date.now(),profile:"reader",outcome:"ok",toolId:"alpha:echo",durationMs:2});
    const now=Date.now();
    store.append("incidents",{server:"alpha",reason:"refresh_failed",openedAt:now,updatedAt:now,resolvedAt:now,failures:1});
    process.kill(process.pid,"SIGKILL");
  `,file,JSON.stringify(options)],{encoding:"utf8",timeout:10000});
  assert.equal(child.signal,"SIGKILL",child.stderr);
  assert.equal(stat().bavail,0);
  const restored=new HistoryStore(file,options);
  try{
    verify(restored);
    assert.equal(restored.degraded,true);
    unlinkSync(filler);
    journal.exec("ROLLBACK");
    restored.prune();
    assert.equal(restored.degraded,false);
  }finally{restored.close();}
}finally{journal.close();}

const restarted=new HistoryStore(file,options);
try{verify(restarted);}
finally{restarted.close();}
console.log("42 events recovered after SIGKILL with zero free blocks and verified after replay.");
