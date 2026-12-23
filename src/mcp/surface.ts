import { createHash } from "node:crypto";
import { Server } from "@modelcontextprotocol/server";
import { CallToolResultSchema } from "@modelcontextprotocol/core";
import type { Gateway } from "../core/gateway.ts";
import { GatewayError } from "../core/errors.ts";
import type { JsonObject, RegisteredTool } from "../core/types.ts";
import { WEB_SEARCH_NAME, type WebSearchRouter } from "../core/web-search.ts";
import { CODE_MODE_TOOL, type CodeModeExecutor } from "../core/codemode.ts";

export type Mode="native"|"discovery"|"codemode";
const objectSchema=(properties:JsonObject,required:string[])=>({type:"object" as const,properties,required,additionalProperties:false});
const metaTools=[
  {name:"search_tools",description:"Find authorized tools by keyword, with optional server or group filters.",inputSchema:objectSchema({query:{type:"string",maxLength:256},limit:{type:"integer",minimum:1,maximum:50},server:{type:"string"},group:{type:"string"}},["query"])},
  {name:"get_tool_schema",description:"Fetch the full schema of an authorized tool by its discovery id.",inputSchema:objectSchema({id:{type:"string"}},["id"])},
  {name:"call_tool",description:"Call an authorized tool by its discovery id and exact arguments. Sensitive effects require operator approval.",inputSchema:objectSchema({id:{type:"string"},arguments:{type:"object"}},["id","arguments"])},
];
function alias(tool:RegisteredTool):string{
  const hint=`${tool.server}_${tool.name}`.replace(/[^A-Za-z0-9_]/g,"_").slice(0,55);
  return `bb_${hint}_${createHash("sha256").update(tool.id).digest("hex")}`;
}
function textResult(value:unknown,isError=false){return {content:[{type:"text" as const,text:JSON.stringify(value)}],...(isError?{isError:true}:{})};}
const invalid=()=>new GatewayError("INVALID_ARGUMENTS","Invalid tool arguments");
function fields(args:Record<string,unknown>,allowed:string[]){if(Object.keys(args).some(k=>!allowed.includes(k)))throw invalid();}
function requiredString(v:unknown){if(typeof v!=="string"||v.length>256)throw invalid();return v;}

/** Real MCP protocol surfaces; both call the same profile-bound Gateway. */
export function buildServer(gateway:Gateway,mode:Mode,webSearch?:WebSearchRouter,codeMode?:CodeModeExecutor):Server{
  const server=new Server({name:`mcp-betterway-${mode}`,version:"0.1.0"},{capabilities:{tools:{listChanged:false}}});
  const authorized=()=>gateway.listTools(mode!=="native");
  server.setRequestHandler("tools/list",async request=>{
    const universal=webSearch?.tool();
    const entries=[...(mode!=="native"?metaTools:[]),...(mode==="codemode"&&codeMode?[CODE_MODE_TOOL]:[]),...(universal?[universal]:[]),...authorized().map(tool=>({name:alias(tool),description:tool.description??tool.name,inputSchema:{...tool.inputSchema,type:"object" as const},...(tool.outputSchema?.type==="object"?{outputSchema:{...tool.outputSchema,type:"object" as const}}:{})}))];
    const signature=createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0,16);
    const cursor=request.params?.cursor;let offset=0;
    if(cursor){const match=/^([a-f0-9]{16}):(\d+)$/.exec(cursor);if(!match||match[1]!==signature)throw new Error("Catalog cursor expired");offset=Number(match[2]);if(!Number.isSafeInteger(offset)||offset>=entries.length)throw new Error("Invalid catalog cursor");}
    const page:typeof entries=[];let bytes=0;
    for(const entry of entries.slice(offset,offset+50)){const size=Buffer.byteLength(JSON.stringify(entry));if(page.length&&bytes+size>256*1024)break;page.push(entry);bytes+=size;}
    const next=offset+page.length;
    return {tools:page,...(next<entries.length?{nextCursor:`${signature}:${next}`}:{})};
  });
  server.setRequestHandler("tools/call",async (request,ctx)=>{
    try{
      const {name}=request.params;const args=request.params.arguments??{};
      if(name===CODE_MODE_TOOL.name&&mode==="codemode"&&codeMode)return textResult(await codeMode.execute(args,ctx.mcpReq.signal));
      if(name===WEB_SEARCH_NAME&&webSearch?.tool()){
        const result=await webSearch.search(args,ctx.mcpReq.signal);
        return {...textResult(result),structuredContent:JSON.parse(JSON.stringify(result))};
      }
      if(mode!=="native"){
        if(name==="search_tools"){
          fields(args,["query","limit","server","group"]);const query=requiredString(args.query);
          if(args.limit!==undefined&&(typeof args.limit!=="number"||!Number.isInteger(args.limit)||args.limit<1||args.limit>50))throw invalid();
          const serverFilter=args.server===undefined?undefined:requiredString(args.server);
          const group=args.group===undefined?undefined:requiredString(args.group);
          return textResult(gateway.searchTools(query,args.limit as number|undefined,{server:serverFilter,group}));
        }
        if(name==="get_tool_schema"){fields(args,["id"]);return textResult(gateway.getToolSchema(requiredString(args.id)));}
        if(name==="call_tool"){fields(args,["id","arguments"]);return CallToolResultSchema.parse(await gateway.callTool(requiredString(args.id),args.arguments,ctx.mcpReq.signal));}
      }
      const tool=authorized().find(t=>alias(t)===name);
      if(!tool)throw new GatewayError("NOT_AVAILABLE","Tool not available");
      return CallToolResultSchema.parse(await gateway.callTool(tool.id,args,ctx.mcpReq.signal));
    }catch(error){
      if(error instanceof GatewayError)return textResult({code:error.code,message:error.message,...(error.approvalId?{approvalId:error.approvalId}:{})},true);
      return textResult({code:"UPSTREAM_ERROR",message:"Tool call failed"},true);
    }
  });
  return server;
}
