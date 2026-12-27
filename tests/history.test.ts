import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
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

test("SQLite page exhaustion and ENOSPC preserve a bounded batch in the reserve",{timeout:12000},async t=>{
  const dir=mkdtempSync(join(tmpdir(),"betterway-full-")),file=join(dir,"history.sqlite");
  const recovery=file+".pending.recovery";
  const options={...defaultAdministration,maxEvents:40};
  const connections:DatabaseSync[]=[];
  const exec=DatabaseSync.prototype.exec;
  const capture=t.mock.method(DatabaseSync.prototype,"exec",function(this:DatabaseSync,sql:string){
    if(this.location()===file+".pending.sqlite")connections.push(this);
    return exec.call(this,sql);
  });
  const store=new HistoryStore(file,options);
  capture.mock.restore();
  const journal=connections[0];
  const lock=new DatabaseSync(file);
  try{
    lock.exec("BEGIN IMMEDIATE");
    const pages=journal.prepare("PRAGMA page_count").get()!.page_count;
    journal.exec("PRAGMA max_page_count="+pages);
    const event=(durationMs:number)=>({timestamp:Date.now(),durationMs,profile:"reader",outcome:"ok",toolId:"alpha:"+"a".repeat(128)});
    for(let i=0;i<80;i++)store.append("audit",event(i));
    const saved=readFileSync(recovery);
    const write=fs.writeFileSync;
    const full=t.mock.method(fs,"writeFileSync",(fd:number)=>{
      write(fd,"partial");
      throw Object.assign(new Error("No space left"),{code:"ENOSPC"});
    });
    syncBuiltinESMExports();
    try{
      for(let i=80;i<95;i++)store.append("audit",event(i));
      assert.equal(full.mock.callCount(),1);
      assert.deepEqual(readFileSync(recovery),saved);
      assert.equal(store.degraded,true);
      assert.deepEqual(store.load("audit",()=>{}).map(e=>e.durationMs),Array.from({length:40},(_,i)=>55+i));
    }finally{full.mock.restore();syncBuiltinESMExports();}
    // Both databases remain unable to accept the batch. The last regular snapshot is stale.
    const beforeRestart=new HistoryStore(file,options);
    try{
      assert.deepEqual(beforeRestart.load("audit",()=>{}).map(e=>e.durationMs),Array.from({length:40},(_,i)=>55+i));
    }finally{beforeRestart.close();}
    journal.exec("PRAGMA max_page_count=1000");
    lock.exec("ROLLBACK");
    for(let i=0;i<50&&store.degraded;i++)await delay(100);
    assert.equal(store.degraded,false);
    assert.equal(existsSync(recovery),false);
    const restarted=new HistoryStore(file,options);
    try{
      assert.deepEqual(restarted.load("audit",()=>{}).map(e=>e.durationMs),Array.from({length:40},(_,i)=>55+i));
    }finally{restarted.close();}
  }finally{lock.close();store.close();rmSync(dir,{recursive:true});}
});

test("failed replacement is retried on shutdown and recovered after restart",t=>{
  const dir=mkdtempSync(join(tmpdir(),"betterway-write-")),file=join(dir,"history.sqlite");
  const store=new HistoryStore(file,defaultAdministration);
  const journal=new DatabaseSync(file+".pending.sqlite");
  const primary=new DatabaseSync(file);
  try{
    primary.exec("BEGIN IMMEDIATE");
    journal.exec("BEGIN IMMEDIATE");
    const rename=t.mock.method(fs,"renameSync",()=>{throw Object.assign(new Error("Write failed"),{code:"EIO"});});
    syncBuiltinESMExports();
    try{
      store.append("http",{timestamp:Date.now(),durationMs:1,surface:"native",status:200});
      assert.equal(rename.mock.callCount(),1);
      assert.equal(existsSync(file+".pending.recovery"),false);
    }finally{rename.mock.restore();syncBuiltinESMExports();}
    store.close();
    assert.equal(existsSync(file+".pending.recovery"),true);
    primary.exec("ROLLBACK");
    journal.exec("ROLLBACK");
    const restarted=new HistoryStore(file,defaultAdministration);
    try{
      assert.equal(restarted.degraded,false);
      assert.deepEqual(restarted.load("http",()=>{}).map(e=>e.durationMs),[1]);
    }finally{restarted.close();}
  }finally{store.close();primary.close();journal.close();rmSync(dir,{recursive:true});}
});

test("an abrupt exit during ENOSPC recovers both the saved and the new event",{timeout:10000},()=>{
  const dir=mkdtempSync(join(tmpdir(),"betterway-crash-")),file=join(dir,"history.sqlite");
  const journal=new DatabaseSync(file+".pending.sqlite");
  try{
    journal.exec("BEGIN IMMEDIATE");
    const child=spawnSync(process.execPath,["--input-type=module","-e",`
      import fs from "node:fs";
      import {syncBuiltinESMExports} from "node:module";
      import {HistoryStore} from "./src/core/history.ts";
      import {defaultAdministration} from "./src/config.ts";
      const store=new HistoryStore(process.argv[1],defaultAdministration);
      const event=durationMs=>({timestamp:Date.now(),durationMs,surface:"native",status:200});
      store.append("http",event(1));
      const write=fs.writeFileSync;
      fs.writeFileSync=fd=>{write(fd,"partial");throw Object.assign(new Error("No space left"),{code:"ENOSPC"});};
      syncBuiltinESMExports();
      store.append("http",event(2));
      process.exit(store.load("http",()=>{}).length===2?0:1);
    `,file],{encoding:"utf8",timeout:8000});
    assert.equal(child.status,0,child.stderr);
    journal.exec("ROLLBACK");
    const restarted=new HistoryStore(file,defaultAdministration);
    try{
      assert.deepEqual(restarted.load("http",()=>{}).map(e=>e.durationMs),[1,2]);
      assert.equal(restarted.degraded,false);
    }finally{restarted.close();}
  }finally{journal.close();rmSync(dir,{recursive:true});}
});

test("failed reserve allocation does not block history and is retried when storage recovers",t=>{
  const dir=mkdtempSync(join(tmpdir(),"betterway-allocation-")),file=join(dir,"history.sqlite");
  const reserve=file+".pending.reserve";
  const fail=t.mock.method(fs,"writeSync",()=>{throw Object.assign(new Error("allocation failed"),{code:"EIO"});});
  syncBuiltinESMExports();
  let store:HistoryStore;
  try{store=new HistoryStore(file,defaultAdministration);}
  finally{fail.mock.restore();syncBuiltinESMExports();}
  try{
    assert.ok(fail.mock.callCount()>0);
    assert.equal(existsSync(reserve),false);
    assert.equal(store.degraded,true);
    const journal=new DatabaseSync(file+".pending.sqlite");
    try{
      journal.exec("BEGIN IMMEDIATE");
      store.append("http",{timestamp:Date.now(),durationMs:1,surface:"native",status:200});
      assert.ok(fs.statSync(reserve).size>0);
    }finally{journal.close();}
    store.prune();
    assert.equal(store.degraded,false);
    assert.equal(store.load("http",()=>{}).length,1);
  }finally{store.close();rmSync(dir,{recursive:true});}
});

test("a failed reserve rewrite falls back to the newer regular snapshot across a restart",t=>{
  const dir=mkdtempSync(join(tmpdir(),"betterway-rewrite-")),file=join(dir,"history.sqlite");
  const store=new HistoryStore(file,defaultAdministration);
  const journal=new DatabaseSync(file+".pending.sqlite");
  const event=(durationMs:number)=>({timestamp:Date.now(),durationMs,surface:"native" as const,status:200});
  try{
    journal.exec("BEGIN IMMEDIATE");
    const full=t.mock.method(fs,"writeFileSync",()=>{throw Object.assign(new Error("Full"),{code:"ENOSPC"});});
    syncBuiltinESMExports();
    try{store.append("http",event(1));}
    finally{full.mock.restore();syncBuiltinESMExports();}
    const fail=t.mock.method(fs,"writeSync",()=>{throw Object.assign(new Error("Unavailable"),{code:"EIO"});});
    syncBuiltinESMExports();
    try{
      store.append("http",event(2));
      assert.ok(existsSync(file+".pending.recovery"));
      store.close();
      journal.exec("ROLLBACK");
      const restarted=new HistoryStore(file,defaultAdministration);
      try{
        assert.equal(restarted.degraded,true);
        assert.deepEqual(restarted.load("http",()=>{}).map(e=>e.durationMs),[1,2]);
        const primary=new DatabaseSync(file);
        try{assert.equal(primary.prepare("SELECT count(*) n FROM betterway_history_http").get()?.n,2);}
        finally{primary.close();}
        fail.mock.restore();
        syncBuiltinESMExports();
        restarted.prune();
        assert.equal(restarted.degraded,false);
      }finally{restarted.close();}
    }finally{fail.mock.restore();syncBuiltinESMExports();}
    const final=new HistoryStore(file,defaultAdministration);
    try{assert.deepEqual(final.load("http",()=>{}).map(e=>e.durationMs),[1,2]);}
    finally{final.close();}
  }finally{store.close();journal.close();rmSync(dir,{recursive:true});}
});

test("direct SQLite commit survives restart with an older reserve and a locked journal",t=>{
  const dir=mkdtempSync(join(tmpdir(),"betterway-direct-")),file=join(dir,"history.sqlite");
  const store=new HistoryStore(file,defaultAdministration);
  const journal=new DatabaseSync(file+".pending.sqlite");
  const event=(durationMs:number)=>({timestamp:Date.now(),durationMs,surface:"native" as const,status:200});
  try{
    journal.exec("BEGIN IMMEDIATE");
    const full=t.mock.method(fs,"writeFileSync",()=>{throw Object.assign(new Error("Full"),{code:"ENOSPC"});});
    syncBuiltinESMExports();
    try{
      store.append("http",event(1));
      const fail=t.mock.method(fs,"writeSync",()=>{throw Object.assign(new Error("Unavailable"),{code:"EIO"});});
      syncBuiltinESMExports();
      try{
        store.append("http",event(2));
        store.append("http",event(3));
        assert.equal(fail.mock.callCount(),2);
      }finally{fail.mock.restore();syncBuiltinESMExports();}
    }finally{full.mock.restore();syncBuiltinESMExports();}
    store.close();
    const restarted=new HistoryStore(file,defaultAdministration);
    try{
      assert.deepEqual(restarted.load("http",()=>{}).map(e=>e.durationMs),[1,2,3]);
      restarted.append("http",event(4));
      journal.exec("ROLLBACK");
      restarted.prune();
      assert.equal(restarted.degraded,false);
    }finally{restarted.close();}
    const final=new HistoryStore(file,defaultAdministration);
    try{assert.deepEqual(final.load("http",()=>{}).map(e=>e.durationMs),[1,2,3,4]);}
    finally{final.close();}
  }finally{store.close();journal.close();rmSync(dir,{recursive:true});}
});

test("the reserve tracks retention caps and defers resizing until the active batch is replayed",t=>{
  const dir=mkdtempSync(join(tmpdir(),"betterway-resize-")),file=join(dir,"history.sqlite");
  const reserve=file+".pending.reserve";
  const small={...defaultAdministration,maxEvents:3,maxIncidents:2};
  const store=new HistoryStore(file,small);
  const journal=new DatabaseSync(file+".pending.sqlite");
  try{
    const size=fs.statSync(reserve).size;
    journal.exec("BEGIN IMMEDIATE");
    const full=t.mock.method(fs,"writeFileSync",()=>{throw Object.assign(new Error("Full"),{code:"ENOSPC"});});
    syncBuiltinESMExports();
    try{store.append("http",{timestamp:Date.now(),durationMs:1,surface:"native",status:200});}
    finally{full.mock.restore();syncBuiltinESMExports();}
    store.close();
    const restored=new HistoryStore(file,defaultAdministration);
    try{
      assert.equal(fs.statSync(reserve).size,size);
      journal.exec("ROLLBACK");
      restored.prune();
      assert.equal(restored.load("http",()=>{}).length,1);
      assert.ok(fs.statSync(reserve).size>size);
    }finally{restored.close();}
    const smaller=new HistoryStore(file,small);
    try{
      assert.equal(fs.statSync(reserve).size,size);
      assert.equal(smaller.load("http",()=>{}).length,1);
    }finally{smaller.close();}
  }finally{store.close();journal.close();rmSync(dir,{recursive:true});}
});

test("a torn reserve write leaves the previous slot recoverable",t=>{
  const dir=mkdtempSync(join(tmpdir(),"betterway-torn-")),file=join(dir,"history.sqlite");
  const store=new HistoryStore(file,{...defaultAdministration,maxEvents:3,maxIncidents:2});
  const journal=new DatabaseSync(file+".pending.sqlite");
  const primary=new DatabaseSync(file);
  const event=(durationMs:number)=>({timestamp:Date.now(),durationMs,surface:"native" as const,status:200});
  try{
    const reserve=file+".pending.reserve";
    const size=fs.statSync(reserve).size;
    assert.ok(size>=2*8*768);
    primary.exec("BEGIN IMMEDIATE");
    journal.exec("BEGIN IMMEDIATE");
    const full=t.mock.method(fs,"writeFileSync",()=>{throw Object.assign(new Error("Full"),{code:"ENOSPC"});});
    syncBuiltinESMExports();
    try{
      store.append("http",event(1));
      store.append("http",event(2));
      assert.equal(fs.statSync(reserve).size,size);
      const write=fs.writeSync;
      const broken=t.mock.method(fs,"writeSync",(fd:number,buffer:Buffer,offset:number,length:number,position:number)=>{
        write(fd,buffer,offset,Math.min(16,length),position);
        throw Object.assign(new Error("Partial write"),{code:"EIO"});
      });
      syncBuiltinESMExports();
      try{
        store.append("http",event(3));
        assert.equal(broken.mock.callCount(),1);
        const restarted=new HistoryStore(file,defaultAdministration);
        try{assert.deepEqual(restarted.load("http",()=>{}).map(e=>e.durationMs),[1,2]);}
        finally{restarted.close();}
      }finally{broken.mock.restore();syncBuiltinESMExports();}
    }finally{full.mock.restore();syncBuiltinESMExports();}
    primary.exec("ROLLBACK");
    journal.exec("ROLLBACK");
    store.prune();
    assert.deepEqual(store.load("http",()=>{}).map(e=>e.durationMs),[1,2,3]);
    assert.equal(store.degraded,false);
  }finally{store.close();primary.close();journal.close();rmSync(dir,{recursive:true});}
});

test("the journal can drain memory directly when the recovery file is unavailable",()=>{
  const dir=mkdtempSync(join(tmpdir(),"betterway-redirect-")),file=join(dir,"history.sqlite");
  const store=new HistoryStore(file,defaultAdministration);
  const journal=new DatabaseSync(file+".pending.sqlite");
  const primary=new DatabaseSync(file);
  try{
    primary.exec("BEGIN IMMEDIATE");
    journal.exec("BEGIN IMMEDIATE");
    fs.mkdirSync(file+".pending.recovery");
    store.append("http",{timestamp:Date.now(),durationMs:1,surface:"native",status:200});
    assert.equal(store.degraded,true);
    primary.exec("ROLLBACK");
    journal.exec("ROLLBACK");
    store.prune();
    assert.equal(store.degraded,false);
    assert.equal(fs.statSync(file+".pending.recovery").isDirectory(),true);
    assert.equal(store.load("http",()=>{}).length,1);
  }finally{store.close();primary.close();journal.close();rmSync(dir,{recursive:true});}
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

test("a complete storage outage stops dispatch until the volatile backlog is saved",{timeout:20000},async t=>{
  const dir=mkdtempSync(join(tmpdir(),"betterway-outage-")),file=join(dir,"history.sqlite");
  const cfg=parseConfig({
    servers:{alpha:{transport:"stdio",command:process.execPath,args:["src/fixtures/upstream.ts","alpha"]}},
    tools:[{id:"alpha:echo",groups:["read"],effect:"read"}],
    profiles:{reader:{groups:["read"]}},
    administration:{historyFile:file,maxEvents:3,maxIncidents:2,retentionMs:60000},
  });
  const runtime=new Runtime(cfg);
  const primary=new DatabaseSync(file),journal=new DatabaseSync(file+".pending.sqlite");
  try{
    await runtime.start();
    const gateway=runtime.gateway("reader");
    const call=()=>gateway.callTool("alpha:echo",{text:"test"});
    await call();
    primary.exec("BEGIN IMMEDIATE");
    journal.exec("BEGIN IMMEDIATE");
    const fail=()=>{throw Object.assign(new Error("Full"),{code:"ENOSPC"});};
    const normal=t.mock.method(fs,"writeFileSync",fail);
    const reserve=t.mock.method(fs,"writeSync",fail);
    syncBuiltinESMExports();
    try{
      await call();
      for(let i=0;i<8;i++)await assert.rejects(call(),{code:"BUSY"});
      assert.equal(runtime.adminOverview().history,"degraded");
      assert.equal(runtime.audit.list().length,2);
      assert.equal(runtime.audit.list().filter(row=>row.dispatched).length,2);
    }finally{normal.mock.restore();reserve.mock.restore();syncBuiltinESMExports();}
    journal.exec("ROLLBACK");
    primary.exec("ROLLBACK");
    for(let i=0;i<50&&runtime.adminOverview().history==="degraded";i++)await delay(100);
    assert.equal(runtime.adminOverview().history,"sqlite");
    await call();
  }finally{journal.close();primary.close();await runtime.close();}
  const restored=new Runtime(cfg);
  try{assert.equal(restored.audit.list().filter(row=>row.dispatched).length,3);}
  finally{await restored.close();rmSync(dir,{recursive:true});}
});

test("a crash with all writes refused leaves the last committed events intact",()=>{
  const dir=mkdtempSync(join(tmpdir(),"betterway-no-write-")),file=join(dir,"history.sqlite");
  const initial=new HistoryStore(file,defaultAdministration);
  initial.append("http",{timestamp:Date.now(),durationMs:1,surface:"native",status:200});
  initial.close();
  const primary=new DatabaseSync(file),journal=new DatabaseSync(file+".pending.sqlite");
  try{
    primary.exec("BEGIN IMMEDIATE");
    journal.exec("BEGIN IMMEDIATE");
    const child=spawnSync(process.execPath,["--input-type=module","-e",`
      import fs from "node:fs";
      import {syncBuiltinESMExports} from "node:module";
      import {HistoryStore} from "./src/core/history.ts";
      import {defaultAdministration} from "./src/config.ts";
      const store=new HistoryStore(process.argv[1],defaultAdministration);
      fs.writeSync=fs.writeFileSync=()=>{throw Object.assign(new Error("Full"),{code:"ENOSPC"});};
      syncBuiltinESMExports();
      store.append("http",{timestamp:Date.now(),durationMs:2,surface:"native",status:200});
      process.exit(store.blocked?0:1);
    `,file],{encoding:"utf8",timeout:8000});
    assert.equal(child.status,0,child.stderr);
    journal.exec("ROLLBACK");
    primary.exec("ROLLBACK");
    const restored=new HistoryStore(file,defaultAdministration);
    try{assert.deepEqual(restored.load("http",()=>{}).map(e=>e.durationMs),[1]);}
    finally{restored.close();}
  }finally{journal.close();primary.close();rmSync(dir,{recursive:true});}
});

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
