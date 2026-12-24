import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { defaultAdministration,parseConfig,TokenAuth } from "../src/config.ts";
import { Runtime } from "../src/runtime.ts";
import { serveHttp } from "../src/mcp/http.ts";
import { HistoryStore } from "../src/core/history.ts";

test("replay skips committed rows and expired events, retaining only the newest pending entries",()=>{
  const dir=mkdtempSync(join(tmpdir(),"betterway-replay-")),file=join(dir,"history.sqlite");
  const options={...defaultAdministration,maxEvents:3,retentionMs:60000};
  const store=new HistoryStore(file,options);
  const db=new DatabaseSync(file);
  const journal=new DatabaseSync(file+".pending.sqlite");
  const event=(durationMs:number,timestamp=Date.now())=>({timestamp,durationMs,surface:"native" as const,status:200});
  try{
    store.append("http",event(1));
    const seq=db.prepare("SELECT seq FROM betterway_history_checkpoint").get()!.seq!;
    // Reproduce a crash between the main commit and deletion from the journal.
    journal.prepare("INSERT INTO pending VALUES (?,?,?,?)").run(seq,"http",Date.now(),JSON.stringify(event(1)));
    db.exec("BEGIN IMMEDIATE");
    const locked=new HistoryStore(file,options);
    try{
      assert.equal(locked.load("http",()=>{}).length,1);
      store.append("http",event(2,Date.now()-120000));
      store.append("http",event(3));
    }finally{locked.close();}
    db.exec("ROLLBACK");
    store.prune();
    assert.deepEqual(store.load("http",()=>{}).map(row=>row.durationMs),[1,3]);
    db.exec("BEGIN IMMEDIATE");
    for(let i=4;i<=9;i++)store.append("http",event(i));
    assert.equal(journal.prepare("SELECT COUNT(*) AS n FROM pending").get()?.n,3);
    db.exec("ROLLBACK");
    store.prune();
    assert.deepEqual(store.load("http",()=>{}).map(row=>row.durationMs),[7,8,9]);
    assert.equal(journal.prepare("SELECT COUNT(*) AS n FROM pending").get()?.n,0);
  }finally{store.close();journal.close();db.close();rmSync(dir,{recursive:true});}
});

test("journal recovery keeps bounded events and skips a batch already transferred",()=>{
  const dir=mkdtempSync(join(tmpdir(),"betterway-recovery-")),file=join(dir,"history.sqlite");
  const options={...defaultAdministration,maxEvents:3,retentionMs:60000};
  const store=new HistoryStore(file,options);
  const journal=new DatabaseSync(file+".pending.sqlite");
  const recovery=file+".pending.recovery";
  const event=(durationMs:number,timestamp=Date.now())=>({timestamp,durationMs,surface:"native" as const,status:200});
  try{
    journal.exec("BEGIN IMMEDIATE");
    for(let i=1;i<=5;i++)store.append("http",event(i));
    const saved=readFileSync(recovery);
    assert.equal(JSON.parse(saved.toString()).rows.length,3);
    journal.exec("ROLLBACK");
    store.prune();
    assert.equal(existsSync(recovery),false);
    // Simulate a crash after the journal commit and before unlinking the snapshot.
    writeFileSync(recovery,saved);
    journal.exec("BEGIN IMMEDIATE");
    const restarted=new HistoryStore(file,options);
    try{
      assert.deepEqual(restarted.load("http",()=>{}).map(row=>row.durationMs),[3,4,5]);
      restarted.append("http",event(6,Date.now()-120000));
      journal.exec("ROLLBACK");
      restarted.prune();
      assert.deepEqual(restarted.load("http",()=>{}).map(row=>row.durationMs),[3,4,5]);
      assert.equal(existsSync(recovery),false);
    }finally{restarted.close();}
  }finally{store.close();journal.close();rmSync(dir,{recursive:true});}
});

test("locked journal expires the recovery snapshot without new events",()=>{
  const dir=mkdtempSync(join(tmpdir(),"betterway-expired-")),file=join(dir,"history.sqlite");
  const store=new HistoryStore(file,{...defaultAdministration,retentionMs:60000});
  const journal=new DatabaseSync(file+".pending.sqlite");
  try{
    journal.exec("BEGIN IMMEDIATE");
    store.append("http",{timestamp:Date.now(),durationMs:1,surface:"native",status:200});
    assert.ok(existsSync(file+".pending.recovery"));
    const now=Date.now;
    try{
      Date.now=()=>now()+61000;
      store.prune();
    }finally{Date.now=now;}
    assert.equal(existsSync(file+".pending.recovery"),false);
    journal.exec("ROLLBACK");
    store.prune();
    assert.deepEqual(store.load("http",()=>{}),[]);
  }finally{store.close();journal.close();rmSync(dir,{recursive:true});}
});

for(const target of ["history","journal","both"]){
  for(const mode of ["IMMEDIATE","EXCLUSIVE"]){
   test("SQLite recovers a terminated writer under "+mode+" lock on "+target,{timeout:15000},async()=>{
     const dir=mkdtempSync(join(tmpdir(),"betterway-lock-")),file=join(dir,"history.sqlite");
     const cfg=parseConfig({
       servers:{alpha:{transport:"stdio",command:process.execPath,args:["src/fixtures/upstream.ts","alpha"]}},
       tools:[{id:"alpha:echo",groups:["read"],effect:"read"}],
       profiles:{reader:{groups:["read"]}},
       administration:{historyFile:file,maxEvents:3,maxIncidents:2,retentionMs:60000},
     });
     const runtime=new Runtime(cfg);
     runtime.httpMetrics.record("discovery",200,1);
     await runtime.close();
     const locks=[...(target==="journal"?[]:[new DatabaseSync(file)]),...(target==="history"?[]:[new DatabaseSync(file+".pending.sqlite")])];
     try{
       for(const lock of locks)lock.exec("BEGIN "+mode);
       const child=spawnSync(process.execPath,["--input-type=module","-e",`
         import {Runtime} from "./src/runtime.ts";
         const runtime=new Runtime(JSON.parse(process.argv[1]));
         runtime.httpMetrics.record("discovery",200,2);
         runtime.audit.record({profile:"reader",toolId:"alpha:echo",durationMs:3,outcome:"ok",args:"private_payload"});
         runtime.incidents.offline("alpha","refresh_failed");
         runtime.incidents.ready("alpha");
         process.exit(runtime.adminOverview().history==="degraded"?0:1);
       `,JSON.stringify(cfg)],{timeout:8000,encoding:"utf8"});
       assert.equal(child.status,0,child.stderr);
       const saved=target==="history"?file+".pending.sqlite":file+".pending.recovery";
       assert.doesNotMatch(readFileSync(saved).toString("latin1"),/private_payload/);
       const restarted=new Runtime(cfg);
       try{
         assert.equal(restarted.adminOverview().history,"degraded");
         const hidden=mode==="EXCLUSIVE"&&target!=="journal";
         assert.equal(restarted.httpMetrics.summary().find(row=>row.surface==="discovery")?.requests,hidden?1:2);
         assert.equal(restarted.audit.list().length,1);
         assert.equal(restarted.incidents.list().length,1);
         for(const lock of locks)lock.exec("ROLLBACK");
         for(let i=0;i<50&&restarted.adminOverview().history==="degraded";i++)await delay(100);
         assert.equal(restarted.adminOverview().history,"sqlite");
         assert.equal(restarted.httpMetrics.summary().find(row=>row.surface==="discovery")?.requests,2);
         restarted.httpMetrics.record("discovery",200,3);
       }finally{await restarted.close();}
       for(let i=0;i<2;i++){
         const restored=new Runtime(cfg);
         try{
           assert.equal(restored.httpMetrics.summary().find(row=>row.surface==="discovery")?.requests,3);
           assert.equal(restored.audit.list().length,1);
           assert.equal(restored.incidents.list().length,1);
         }finally{await restored.close();}
       }
     }finally{for(const lock of locks)lock.close();rmSync(dir,{recursive:true});}
   });
  }
}

test("SQLite history survives restart, enforces caps and stays operator-only",{timeout:20000},async()=>{
  const dir=mkdtempSync(join(tmpdir(),"betterway-history-")),file=join(dir,"history.sqlite");
  const cfg=parseConfig({
    servers:{alpha:{transport:"stdio",command:process.execPath,args:["src/fixtures/upstream.ts","alpha"]}},
    tools:[{id:"alpha:echo",groups:["read"],effect:"read"}],
    profiles:{reader:{groups:["read"],tokenEnv:"READER"}},http:{adminTokenEnv:"ADMIN"},
    administration:{historyFile:file,maxEvents:3,maxIncidents:2,retentionMs:60000},
  });
  const auth=new TokenAuth(cfg,{READER:"R".repeat(32),ADMIN:"A".repeat(32)});
  const first=new Runtime(cfg);
  try{
    await first.start();
    for(let i=0;i<5;i++){
      await first.gateway("reader").callTool("alpha:echo",{text:"private_payload"});
      first.httpMetrics.record("discovery",200,i);
      first.incidents.offline("alpha","refresh_failed");
      first.incidents.ready("alpha");
    }
    await assert.rejects(first.gateway("reader").callTool("hidden:private_id",{}));
    assert.equal(first.adminOverview().history,"sqlite");
  }finally{await first.close();}
  assert.doesNotMatch(readFileSync(file).toString("latin1"),/private_payload|private_id|AAAAAA|RRRRRR/);
  const second=new Runtime(cfg);
  const http=await serveHttp(second,auth,0);
  try{
    const endpoint="http://127.0.0.1:"+http.port+"/admin/";
    const admin={Authorization:"Bearer "+"A".repeat(32)};
    const overview=await (await fetch(endpoint+"overview",{headers:admin})).json();
    assert.equal(overview.history,"sqlite");
    assert.equal(overview.metrics.events,3);
    assert.equal(overview.metrics.successful,2);
    assert.equal(overview.recent[0].toolId,"[denied]");
    assert.equal(overview.incidents.length,2);
    assert.equal(overview.httpMetrics.find((x:{surface:string})=>x.surface==="discovery").requests,3);
    assert.ok(!JSON.stringify(overview).includes(file));
    assert.equal((await fetch(endpoint+"audit")).status,401);
    assert.equal((await fetch(endpoint+"audit",{headers:{Authorization:"Bearer "+"R".repeat(32)}})).status,403);
    assert.equal((await (await fetch(endpoint+"audit",{headers:admin})).json()).length,3);
  }finally{await http.close();await second.close();}
  const db=new DatabaseSync(file);
  for(const kind of ["audit","http","incidents"]){
    const table="betterway_history_"+kind;
    assert.equal(db.prepare("SELECT count(*) AS count FROM "+table).get()?.count,kind==="incidents"?2:3);
    db.exec("UPDATE "+table+" SET at=0");
  }
  db.close();
  const expired=new Runtime(cfg);
  try{
    assert.equal(expired.adminOverview().metrics.events,0);
    assert.equal(expired.incidents.list().length,0);
    assert.ok(expired.httpMetrics.summary().every(row=>row.requests===0));
  }finally{await expired.close();rmSync(dir,{recursive:true});}
});
