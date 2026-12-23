import { parseArgs } from "node:util";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { loadConfig,TokenAuth } from "./config.ts";
import { Runtime } from "./runtime.ts";
import { buildServer } from "./mcp/surface.ts";
import { serveHttp } from "./mcp/http.ts";

async function main(){
  const {values}=parseArgs({options:{config:{type:"string",default:"config.example.json"},profile:{type:"string",default:"developer"},mode:{type:"string",default:"discovery"},http:{type:"boolean",default:false}},strict:true});
  const config=loadConfig(values.config!);
  if(values.mode!=="native"&&values.mode!=="discovery"&&values.mode!=="codemode")throw new Error("Invalid mode");
  if(!values.http&&!config.profiles[values.profile!])throw new Error("Unknown configured profile");
  if(!values.http&&values.mode==="codemode"&&!config.codeMode?.profiles.includes(values.profile!))throw new Error("Code Mode is disabled for this profile");
  const auth=values.http?new TokenAuth(config):undefined;
  if(values.http&&!Object.values(config.profiles).some(p=>p.tokenEnv))throw new Error("HTTP mode requires at least one profile tokenEnv");
  const runtime=new Runtime(config,Boolean(values.http&&config.http.adminTokenEnv));
  await runtime.start();
  let stopServer:()=>Promise<void>;
  try{
    if(values.http){
      const handle=await serveHttp(runtime,auth!);
      stopServer=()=>handle.close();console.error(`MCP Betterway listening on loopback port ${handle.port}`);
    }else{
      const mode=values.mode;const gateway=runtime.gateway(values.profile!);
      const handle=serveStdio(()=>buildServer(gateway,mode,runtime.webSearch(values.profile!),runtime.codeMode(values.profile!)));
      stopServer=()=>handle.close();
    }
  }catch(error){await runtime.close();throw error;}
  let stopping=false;
  const stop=async()=>{if(stopping)return;stopping=true;try{await stopServer();}finally{await runtime.close();}};
  process.once("SIGINT",()=>{void stop();});process.once("SIGTERM",()=>{void stop();});
  if(!values.http){process.stdin.once("end",()=>{void stop();});}
}
main().catch(()=>{console.error("MCP Betterway startup failed. Check the trusted configuration and dependencies.");process.exitCode=1;});
