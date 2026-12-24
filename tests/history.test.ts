import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync,readFileSync,unlinkSync,rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseConfig,TokenAuth } from "../src/config.ts";
import { Runtime } from "../src/runtime.ts";
import { serveHttp } from "../src/mcp/http.ts";

test("SQLite resumes durable writes after a temporary writer lock",{timeout:10000},async()=>{
  const dir=mkdtempSync(join(tmpdir(),"betterway-lock-")),file=join(dir,"history.sqlite");
  const cfg=parseConfig({
    servers:{alpha:{transport:"stdio",command:process.execPath,args:["src/fixtures/upstream.ts","alpha"]}},
    tools:[{id:"alpha:echo",groups:["read"],effect:"read"}],
    profiles:{reader:{groups:["read"]}},
    administration:{historyFile:file,maxEvents:3,maxIncidents:2,retentionMs:60000},
  });
  const runtime=new Runtime(cfg);
  const lock=new DatabaseSync(file);
  try{
    runtime.httpMetrics.record("discovery",200,1);
    lock.exec("BEGIN IMMEDIATE");
    runtime.httpMetrics.record("discovery",200,2);
    assert.equal(runtime.adminOverview().history,"degraded");
    assert.equal(runtime.httpMetrics.summary().find(row=>row.surface==="discovery")?.requests,2);
    lock.exec("ROLLBACK");
    runtime.httpMetrics.record("discovery",200,3);
  }finally{lock.close();await runtime.close();}
  const restarted=new Runtime(cfg);
  try{
    assert.equal(restarted.adminOverview().history,"sqlite");
    assert.equal(restarted.httpMetrics.summary().find(row=>row.surface==="discovery")?.requests,2);
  }finally{await restarted.close();unlinkSync(file);rmdirSync(dir);}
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
  }finally{await expired.close();unlinkSync(file);rmdirSync(dir);}
});
