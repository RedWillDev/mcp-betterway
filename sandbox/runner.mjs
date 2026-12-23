import { getQuickJS } from "quickjs-emscripten";
import { createInterface } from "node:readline";

const MAX_RPC = 16;
const MAX_CONCURRENT = 4;
const MAX_INPUT = 64 * 1024;
const MAX_OUTPUT = 64 * 1024;
const startedAt = Date.now();
const quickjs = await getQuickJS();
const runtime = quickjs.newRuntime();
runtime.setMemoryLimit(16 * 1024 * 1024);
runtime.setMaxStackSize(256 * 1024);
let executionDeadline = Date.now()+2000;
runtime.setInterruptHandler(() => Date.now()>executionDeadline || Date.now()-startedAt>15_000);
const context = runtime.newContext();
const input = createInterface({input: process.stdin, crlfDelay: Infinity});
const pending = new Map();
let counter = 0;
let job;
let done = false;
// Secondary wall-clock watchdog if the broker disappears while the script awaits.
const watchdog=setTimeout(()=>failure("TIMEOUT"),24_000);

function send(value) {
  process.stdout.write(JSON.stringify(value) + "\n");
}

function finish(message) {
  if(done)return;
  done=true;
  clearTimeout(watchdog);
  send(message);
  input.close();
  process.stdin.pause();
  // The container is single-use. Exit after flushing the small terminal message.
  process.stdout.write("", () => process.exit(0));
}

function failure(code="SCRIPT_ERROR",brokerId) {
  finish({type:"error",code,...(Number.isSafeInteger(brokerId)?{brokerId}:{})});
}

function drain() {
  if(done || !job)return;
  executionDeadline=Date.now()+2000;
  const executed = runtime.executePendingJobs();
  if(executed.error){executed.error.dispose();failure();return;}
  const state = context.getPromiseState(job);
  if(state.type === "pending")return;
  if(state.type === "rejected"){
    let brokerId;
    try{
      const handle=context.getProp(state.error,"brokerId");
      if(context.typeof(handle)==="number")brokerId=context.getNumber(handle);
      handle.dispose();
    }catch{/* Guest-thrown values are not trusted. */}
    state.error.dispose();failure("SCRIPT_ERROR",brokerId);return;
  }
  try {
    if(context.typeof(state.value)!=="string")return failure();
    const text=context.getString(state.value);
    if(Buffer.byteLength(text)>MAX_OUTPUT)return failure("OUTPUT_TOO_LARGE");
    const value=JSON.parse(text);
    if(pending.size)return failure("SCRIPT_ERROR");
    finish({type:"result",value});
  } catch { failure(); }
  finally { state.value.dispose(); }
}

const rpc = context.newFunction("rpc", (methodHandle, argsHandle) => {
  const deferred = context.newPromise();
  function reject(code) {
    const response=context.newString(JSON.stringify({ok:false,error:{code}}));
    deferred.resolve(response);response.dispose();
    return deferred.handle;
  }
  if(context.typeof(methodHandle)!=="string"||context.typeof(argsHandle)!=="string")return reject("INVALID_ARGUMENTS");
  const method=context.getString(methodHandle), text=context.getString(argsHandle);
  if(!["search","schema","call","webSearch"].includes(method)||Buffer.byteLength(text)>MAX_INPUT)return reject("INVALID_ARGUMENTS");
  if(counter>=MAX_RPC || pending.size>=MAX_CONCURRENT)return reject("RATE_LIMIT");
  let args;
  try { args=JSON.parse(text); } catch { return reject("INVALID_ARGUMENTS"); }
  const id=++counter;
  pending.set(id,deferred);
  send({type:"call",id,method,args});
  return deferred.handle;
});
context.setProp(context.global,"__betterwayRpc",rpc);
rpc.dispose();

input.on("line", line => {
  if(done)return;
  try{
    const message=JSON.parse(line);
    if(!job){
      if(message.type!=="start"||typeof message.code!=="string")return failure();
      // Capture pristine JSON functions and the broker handle inside this context.
      // The script does not receive Node, WASI, filesystem, network or process APIs.
      const wrapper=`(() => {
        const rpc=globalThis.__betterwayRpc;
        delete globalThis.__betterwayRpc;
        const stringify=JSON.stringify, parse=JSON.parse;
        const invoke=async (method,args)=>{
          const response=parse(await rpc(method,stringify(args)));
          if(!response.ok){const error=new Error(response.error.code);error.code=response.error.code;error.approvalId=response.error.approvalId;error.brokerId=response.error.brokerId;throw error;}
          return response.value;
        };
        const tools=Object.freeze({
          search:(query,limit=10,filters={})=>invoke("search",{query,limit,filters}),
          schema:id=>invoke("schema",{id}),
          call:(id,args)=>invoke("call",{id,args}),
          webSearch:args=>invoke("webSearch",args)
        });
        return async (run)=>{
          const value=await run(tools);
          return stringify(value===undefined?null:value);
        };
      })()`;
      executionDeadline=Date.now()+2000;
      const launcher=context.evalCode(wrapper,"capabilities.js");
      if(launcher.error){launcher.error.dispose();return failure();}
      const user=context.evalCode(`(async (tools)=>{\n${message.code}\n})`,"job.js");
      if(user.error){user.error.dispose();launcher.value.dispose();return failure();}
      const evaluated=context.callFunction(launcher.value,context.undefined,user.value);
      user.value.dispose();launcher.value.dispose();
      if(evaluated.error){evaluated.error.dispose();return failure();}
      job=evaluated.value;
      drain();
      return;
    }
    if(message.type!=="response"||!pending.has(message.id))return failure();
    const deferred=pending.get(message.id);
    pending.delete(message.id);
    const data=context.newString(JSON.stringify(message.payload));
    deferred.resolve(data);data.dispose();
    drain();
  }catch{failure();}
});
input.on("close",()=>{if(!done)failure();});
