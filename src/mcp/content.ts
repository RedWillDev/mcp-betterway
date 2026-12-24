import { createHash } from "node:crypto";
import type { Client } from "@modelcontextprotocol/client";
import type { PromptSchema, ResourceSchema, ReadResourceResultSchema, GetPromptResultSchema } from "@modelcontextprotocol/core";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { Config, ContentRule } from "../config.ts";
import type { Gateway } from "../core/gateway.ts";


const unavailable = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Content unavailable");
type Resource = typeof ResourceSchema["_output"];
type Prompt = typeof PromptSchema["_output"];
type ReadResourceResult = typeof ReadResourceResultSchema["_output"];
type GetPromptResult = typeof GetPromptResultSchema["_output"];
const alias = (rule: ContentRule) => createHash("sha256").update(rule.server+"\0"+rule.key).digest("hex");
const uri = (rule: ContentRule) => "betterway://catalog/"+alias(rule);
const name = (rule: ContentRule) => "bb_prompt_"+alias(rule);

export interface ContentSnapshot {
  resources: Map<string, Resource>;
  prompts: Map<string, Prompt>;
}

export async function fetchContent(config: Config, server: string, client: Client): Promise<ContentSnapshot> {
  const snapshot: ContentSnapshot = {resources:new Map(),prompts:new Map()};
  const signal = AbortSignal.timeout(30_000);
  for (const kind of ["resources","prompts"] as const) {
    const allowed = new Set(config[kind]?.filter(rule=>rule.server===server).map(rule=>rule.key));
    if (!allowed.size || !client.getServerCapabilities()?.[kind]) continue;
    const seen = new Set<string>(), cursors = new Set<string>();
    let cursor: string|undefined, bytes = 0;
    for (let page=0;page<64;page++) {
      const params = cursor===undefined ? {} : {cursor};
      const response = kind==="resources"
        ? await client.request({method:"resources/list",params},{signal,timeout:10000})
        : await client.request({method:"prompts/list",params},{signal,timeout:10000});
      bytes += Buffer.byteLength(JSON.stringify(response));
      if (bytes>8*1024*1024) throw new Error("Content catalog too large");
      const entries: (Resource|Prompt)[] = kind==="resources" ? (response as {resources:Resource[]}).resources : (response as {prompts:Prompt[]}).prompts;
      for (const entry of entries) {
        const key = "uri" in entry ? entry.uri : entry.name;
        if (seen.has(key) || seen.size>=10000) throw new Error("Invalid content catalog");
        seen.add(key);
        if (!allowed.has(key)) continue;
        const {name,title,description} = entry;
        if (Buffer.byteLength(JSON.stringify({name,title,description}))>16384) continue;
        if ("uri" in entry) {
          if ((entry.mimeType?.length??0)>256) continue;
          snapshot.resources.set(key,{name,title,description,uri:key,mimeType:entry.mimeType,size:entry.size});
        } else {
          const args = entry.arguments?.map(({name,description,required})=>({name,description,required}));
          if (args && (args.length>32 || new Set(args.map(a=>a.name)).size!==args.length ||
            args.some(a=>! /^[A-Za-z0-9_.-]{1,128}$/.test(a.name)||["constructor","__proto__","prototype"].includes(a.name)) ||
            Buffer.byteLength(JSON.stringify(args))>16384)) continue;
          snapshot.prompts.set(key,{name,title,description,arguments:args});
        }
      }
      cursor=response.nextCursor;
      if (cursor===undefined) break;
      if (cursor.length>4096 || cursors.has(cursor) || page===63) throw new Error("Invalid content cursor");
      cursors.add(cursor);
    }
  }
  return snapshot;
}

function paginate<T>(entries:T[],cursor?:string) {
  const signature=createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0,16);
  const match=cursor===undefined?undefined:/^([a-f0-9]{16}):(\d{1,4})$/.exec(cursor);
  const offset=match?Number(match[2]):0;
  if(cursor!==undefined&&(!match||match[1]!==signature||offset>=entries.length))throw unavailable();
  const items:T[]=[];
  let bytes=0;
  for(const entry of entries.slice(offset,offset+50)){
    bytes+=Buffer.byteLength(JSON.stringify(entry));
    if(bytes>256*1024)break;
    items.push(entry);
  }
  const next=offset+items.length;
  return {items,...(next<entries.length?{nextCursor:signature+":"+next}:{})};
}

export class ProfileContent {
  readonly resources = new Map<string,ContentRule>();
  readonly prompts = new Map<string,ContentRule>();
  #lookup: (server:string)=>{client:Client; snapshot:ContentSnapshot}|undefined;
  constructor(config:Config,profile:string,lookup:(server:string)=>{client:Client; snapshot:ContentSnapshot}|undefined){
    this.#lookup=lookup;
    for(const rule of config.resources??[])if(rule.profiles.includes(profile))this.resources.set(uri(rule),rule);
    for(const rule of config.prompts??[])if(rule.profiles.includes(profile))this.prompts.set(name(rule),rule);
  }
  listResources(cursor?:string) {
    const entries=[];
    for(const [uri,rule] of this.resources){
      const entry=this.#lookup(rule.server)?.snapshot.resources.get(rule.key);
      if(entry)entries.push({...entry,uri});
    }
    const {items,...next}=paginate(entries,cursor);
    return {resources:items,...next};
  }
  listPrompts(cursor?:string) {
    const entries=[];
    for(const [name,rule] of this.prompts){
      const entry=this.#lookup(rule.server)?.snapshot.prompts.get(rule.key);
      if(entry)entries.push({...entry,name});
    }
    const {items,...next}=paginate(entries,cursor);
    return {prompts:items,...next};
  }
  #resource(server:string,key:string){
    const visible=uri({server,key,profiles:[]});
    if(!this.resources.has(visible)||!this.#lookup(server)?.snapshot.resources.has(key))throw unavailable();
    return visible;
  }
  async read(gateway:Gateway,visible:string,signal:AbortSignal):Promise<ReadResourceResult>{
    const rule=this.resources.get(visible);
    const state=rule&&this.#lookup(rule.server);
    if(!rule||!state?.snapshot.resources.has(rule.key))
      throw new ProtocolError(ProtocolErrorCode.ResourceNotFound,"Content unavailable");
    return gateway.read("resource",signal,async cancel=>{
      const result=await state.client.request({method:"resources/read",params:{uri:rule.key}},{signal:cancel,timeout:10000});
      if(this.#lookup(rule.server)?.snapshot!==state.snapshot||!result.contents.length)throw unavailable();
      return {contents:result.contents.map(item=>{
        if(item.uri!==rule.key)throw unavailable();
        const {_meta,...content}=item;
        return {...content,uri:visible};
      })};
    });
  }
  async get(gateway:Gateway,visible:string,args:Record<string,string>,signal:AbortSignal):Promise<GetPromptResult>{
    const rule=this.prompts.get(visible);
    const state=rule&&this.#lookup(rule.server);
    const prompt=rule&&state?.snapshot.prompts.get(rule.key);
    if(!rule||!state||!prompt)throw unavailable();
    const declared=prompt.arguments??[];
    if(Object.keys(args).some(key=>!declared.some(a=>a.name===key)||typeof args[key]!=="string"||args[key].length>4096)||
      declared.some(a=>a.required&&!Object.hasOwn(args,a.name))||Buffer.byteLength(JSON.stringify(args))>65536)throw unavailable();
    return gateway.read("prompt",signal,async cancel=>{
      const result=await state.client.request({method:"prompts/get",params:{name:rule.key,arguments:args}},{signal:cancel,timeout:10000});
      if(this.#lookup(rule.server)?.snapshot!==state.snapshot)throw unavailable();
      return {description:result.description,messages:result.messages.map(({role,content})=>{
        if(content.type==="resource_link")return {role,content:{type:content.type,name:content.name,uri:this.#resource(rule.server,content.uri)}};
        if(content.type==="resource"){
          const {_meta,...resource}=content.resource;
          return {role,content:{type:content.type,resource:{...resource,uri:this.#resource(rule.server,resource.uri)}}};
        }
        const {_meta,annotations:_annotations,...block}=content;
        return {role,content:block};
      })};
    });
  }
}
