import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import type { CodeModeConfig } from "../config.ts";
import type { AuditSink } from "./audit.ts";
import { GatewayError } from "./errors.ts";
import type { Gateway } from "./gateway.ts";
import type { Json } from "./types.ts";
import type { WebSearchRouter } from "./web-search.ts";

const docker = promisify(execFile);
const MAX_CODE = 16 * 1024;
const MAX_RESULT = 64 * 1024;
const MAX_LINE = 320 * 1024;
const MAX_TRAFFIC = 2 * 1024 * 1024;
const MAX_RPC = 16;
const MAX_PARALLEL = 4;
const JOB_TIMEOUT = 20_000;
const DOCKER_TIMEOUT = 8000;
const dockerOptions = {timeout: DOCKER_TIMEOUT, maxBuffer: 64 * 1024, windowsHide: true};

export const CODE_MODE_TOOL = {
  name: "execute_code",
  description: "Execute an isolated JavaScript async function body and return a JSON value. Use await tools.search(query, limit?, filters?), tools.schema(id), tools.call(id, arguments) returning an MCP result, or tools.webSearch(arguments) when configured. At most 16 RPCs and 4 concurrent calls. No imports, host, network or process APIs.",
  inputSchema: {type: "object" as const, properties: {code: {type: "string", minLength: 1, maxLength: MAX_CODE}}, required: ["code"], additionalProperties: false},
};

export interface CodeModeExecutor { execute(args: unknown, signal?: AbortSignal): Promise<Json> }

function rec(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function fields(value: unknown, allowed: string[]) {
  const obj=rec(value);
  if(!obj||Object.keys(obj).some(k=>!allowed.includes(k)))throw new GatewayError("INVALID_ARGUMENTS","Invalid broker arguments");
  return obj;
}
function string(value: unknown, max: number, empty=false): string {
  if(typeof value!=="string"||value.length>max||(!empty&&!value.length))throw new GatewayError("INVALID_ARGUMENTS","Invalid broker arguments");
  return value;
}
function unavailable(){return new GatewayError("NOT_AVAILABLE","Isolated Code Mode is unavailable");}
function canceled(){return new GatewayError("TIMEOUT","Code Mode job timed out or was canceled");}

async function dispatch(gateway: Gateway, webSearch: WebSearchRouter | undefined, method: unknown, input: unknown, signal: AbortSignal): Promise<unknown> {
  if(signal.aborted)throw canceled();
  if(method==="search"){
    const args=fields(input,["query","limit","filters"]);
    const query=string(args.query,256,true);
    if(typeof args.limit!=="number"||!Number.isInteger(args.limit)||args.limit<1||args.limit>50)throw new GatewayError("INVALID_ARGUMENTS","Invalid search limit");
    const filters=fields(args.filters,["server","group"]);
    return gateway.searchTools(query,args.limit,{server:filters.server===undefined?undefined:string(filters.server,256),group:filters.group===undefined?undefined:string(filters.group,256)});
  }
  if(method==="schema"){
    const args=fields(input,["id"]);
    return gateway.getToolSchema(string(args.id,193));
  }
  if(method==="call"){
    const args=fields(input,["id","args"]);
    return gateway.callTool(string(args.id,193),args.args,signal);
  }
  if(method==="webSearch"&&webSearch?.tool())return webSearch.search(input,signal);
  throw new GatewayError("NOT_AVAILABLE","Capability not available");
}

const containerArguments=(name:string,image:string)=>[
  "create","-i","--rm","--name",name,"--pull","never","--network","none","--ipc","none","--read-only",
  "--memory","128m","--memory-swap","128m","--cpus","0.5","--pids-limit","32","--cap-drop","ALL",
  "--security-opt","no-new-privileges","--user","1000:1000","--log-driver","none","--no-healthcheck","--ulimit","cpu=10:10",
  "--entrypoint","node",image,"/app/runner.mjs",
];

/** Host broker. All sandbox messages are treated as untrusted protocol data. */
function attach(name:string, code:string, gateway:Gateway, webSearch:WebSearchRouter|undefined, controller:AbortController):Promise<Json>{
  const signal=controller.signal;
  return new Promise<Json>((resolve,reject)=>{
    if(signal.aborted){reject(canceled());return;}
    const child=spawn("docker",["start","-a","-i",name],{stdio:["pipe","pipe","ignore"],windowsHide:true});
    let finished=false, buffer="", traffic=0, outgoing=0, sequence=0, pending=0;
    let result:Json|undefined;
    const brokerErrors=new Map<number,GatewayError>();
    const finish=(error?:GatewayError,value?:Json)=>{
      if(finished)return;
      finished=true;signal.removeEventListener("abort",abort);
      if(error)controller.abort();
      child.stdin.destroy();child.kill();
      if(error)reject(error);else resolve(value!);
    };
    const protocolError=()=>finish(new GatewayError("SCRIPT_ERROR","Invalid sandbox response"));
    const abort=()=>finish(canceled());
    signal.addEventListener("abort",abort,{once:true});
    child.on("error",()=>finish(unavailable()));
    child.on("close",status=>{
      if(finished)return;
      if(status!==0||result===undefined||buffer.length!==0)return protocolError();
      finish(undefined,result);
    });
    child.stdout.on("error",protocolError);
    child.stdin.on("error",()=>{if(!finished)protocolError();});
    const send=(message:unknown)=>{
      if(finished)return;
      const line=JSON.stringify(message)+"\n";
      outgoing+=Buffer.byteLength(line);
      if(Buffer.byteLength(line)>MAX_LINE||outgoing>MAX_TRAFFIC){protocolError();return;}
      child.stdin.write(line);
    };
    function handle(line:string){
      if(finished)return;
      try{
        const message=rec(JSON.parse(line));
        if(!message||result!==undefined){protocolError();return;}
        if(message.type==="result"){
          fields(message,["type","value"]);
          if(!Object.hasOwn(message,"value")||pending){protocolError();return;}
          const serialized=JSON.stringify(message.value);
          if(Buffer.byteLength(serialized)>MAX_RESULT){finish(new GatewayError("OUTPUT_TOO_LARGE","Code Mode result exceeds size limit"));return;}
          // Only accept a single terminal frame followed by a clean exit.
          result=JSON.parse(serialized) as Json;
          child.stdin.end();
          return;
        }
        if(message.type==="error"){
          fields(message,["type","code","brokerId"]);
          // A guest can forge an error, so only propagate a broker error recorded in this job.
          const brokerError=typeof message.brokerId==="number"?brokerErrors.get(message.brokerId):undefined;
          if(brokerError){finish(brokerError);return;}
          const code=message.code==="OUTPUT_TOO_LARGE"?"OUTPUT_TOO_LARGE":"SCRIPT_ERROR";
          finish(new GatewayError(code,code==="OUTPUT_TOO_LARGE"?"Code Mode result exceeds size limit":"Script failed or exceeded its execution limits"));return;
        }
        fields(message,["type","id","method","args"]);
        if(message.type!=="call"||message.id!==sequence+1||sequence>=MAX_RPC||pending>=MAX_PARALLEL||
          typeof message.method!=="string"||!Object.hasOwn(message,"args")||Buffer.byteLength(JSON.stringify(message.args))>64*1024){protocolError();return;}
        sequence++;pending++;
        const id=sequence;
        void dispatch(gateway,webSearch,message.method,message.args,signal).then(value=>{
          pending--;
          send({type:"response",id,payload:{ok:true,value}});
        },error=>{
          pending--;
          const safe=error instanceof GatewayError?error:new GatewayError("UPSTREAM_ERROR","Tool call failed");
          brokerErrors.set(id,safe);
          send({type:"response",id,payload:{ok:false,error:{code:safe.code,brokerId:id,...(safe.approvalId?{approvalId:safe.approvalId}:{})}}});
        }).catch(()=>protocolError());
      }catch{protocolError();}
    }
    child.stdout.setEncoding("utf8");
    child.stdout.on("data",(chunk:string)=>{
      if(finished)return;
      traffic+=Buffer.byteLength(chunk);buffer+=chunk;
      if(traffic>MAX_TRAFFIC){protocolError();return;}
      let end:number;
      while(!finished&&(end=buffer.indexOf("\n"))>=0){
        const line=buffer.slice(0,end);buffer=buffer.slice(end+1);
        if(Buffer.byteLength(line)>MAX_LINE){protocolError();return;}
        handle(line);
      }
      if(Buffer.byteLength(buffer)>MAX_LINE)protocolError();
    });
    child.on("spawn",()=>send({type:"start",code}));
  });
}

/** Single-use containers, globally bounded jobs, profile-specific admission and cleanup. */
export class CodeModeService {
  #config:CodeModeConfig;
  #active=new Map<string,{controller:AbortController; task:Promise<Json>}>();
  #starts=new Map<string,number[]>();
  #audit?:AuditSink;
  #closed=false;
  constructor(config:CodeModeConfig,audit?:AuditSink){
    if(!/^sha256:[a-f0-9]{64}$/.test(config.image))throw new Error("Invalid sandbox image id");
    this.#config={image:config.image,profiles:[...config.profiles]};
    this.#audit=audit;
  }
  executor(profile:string,gateway:Gateway,webSearch?:WebSearchRouter):CodeModeExecutor|undefined{
    if(!this.#config.profiles.includes(profile))return;
    return {execute:async(args,signal)=>{
      const start=performance.now();let outcome="ok";
      try{return await this.#execute(profile,gateway,webSearch,args,signal);}
      catch(error){outcome=error instanceof GatewayError?error.code:"SCRIPT_ERROR";throw error;}
      finally{try{this.#audit?.({profile,toolId:CODE_MODE_TOOL.name,outcome,durationMs:Math.round(performance.now()-start)});}catch{/* audit is best effort */}}
    }};
  }
  async #execute(profile:string,gateway:Gateway,webSearch:WebSearchRouter|undefined,args:unknown,signal?:AbortSignal):Promise<Json>{
    if(this.#closed)throw unavailable();
    const body=fields(args,["code"]),code=string(body.code,MAX_CODE);
    if(!code.trim()||Buffer.byteLength(code)>MAX_CODE)throw new GatewayError("INVALID_ARGUMENTS","Code exceeds input limits");
    if(signal?.aborted)throw canceled();
    if(this.#active.size>=2||this.#active.has(profile))throw new GatewayError("BUSY","Code Mode job limit reached");
    const now=Date.now(),starts=(this.#starts.get(profile)??[]).filter(t=>t>now-60_000);
    if(starts.length>=20)throw new GatewayError("RATE_LIMIT","Code Mode job quota exhausted");
    starts.push(now);this.#starts.set(profile,starts);
    const controller=new AbortController();
    const abort=()=>controller.abort();
    signal?.addEventListener("abort",abort,{once:true});
    if(signal?.aborted)abort();
    const timer=setTimeout(abort,JOB_TIMEOUT);
    const task=this.#run(code,gateway,webSearch,controller);
    this.#active.set(profile,{controller,task});
    try{return await task;}
    finally{clearTimeout(timer);signal?.removeEventListener("abort",abort);this.#active.delete(profile);}
  }
  async #run(code:string,gateway:Gateway,webSearch:WebSearchRouter|undefined,controller:AbortController):Promise<Json>{
    const name=`betterway-job-${randomUUID()}`;
    try{
      try{await docker("docker",containerArguments(name,this.#config.image),dockerOptions);}
      catch{throw unavailable();}
      if(controller.signal.aborted)throw canceled();
      return await attach(name,code,gateway,webSearch,controller);
    }finally{
      controller.abort();
      await this.#remove(name);
    }
  }
  async #remove(name:string){
    // Remove only this job's randomly generated container, including after timeout.
    for(let attempt=0;attempt<5;attempt++){
      try{await docker("docker",["rm","-f",name],dockerOptions);return;}
      catch(error){
        const stderr=(error as {stderr?:unknown}).stderr;
        if(typeof stderr==="string"&&stderr.includes("No such container"))return;
        if(typeof stderr==="string"&&stderr.includes("removal")&&stderr.includes("already in progress")){await delay(100);continue;}
        break;
      }
    }
    this.#closed=true;
    throw unavailable();
  }
  async close(){
    this.#closed=true;
    for(const job of this.#active.values())job.controller.abort();
    await Promise.allSettled([...this.#active.values()].map(job=>job.task));
  }
}
