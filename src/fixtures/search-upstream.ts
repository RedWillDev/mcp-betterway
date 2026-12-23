import { Server } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { JsonObject } from "../core/types.ts";

const exa=process.argv[2]==="exa";
const properties:JsonObject=exa?{query:{type:"string"},objective:{type:"string"},numResults:{type:"integer"}}:{query:{type:"string"},page:{type:"integer"}};
serveStdio(()=>{
  const server=new Server({name:exa?"fixture-exa":"fixture-purili",version:"1.0.0"},{capabilities:{tools:{}}});
  const name=exa?"web_search_exa":"web_search";
  server.setRequestHandler("tools/list",async()=>({tools:[{name,inputSchema:{type:"object",properties}},
    ...(!exa?[{name:"get_index_stats",inputSchema:{type:"object" as const,properties:{}}}]:[])]}));
  server.setRequestHandler("tools/call",async({params})=>{
    if(params.name==="get_index_stats"&&!exa)return {content:[{type:"text",text:"Fixture statistics"}]};
    if(params.name!==name)return {content:[{type:"text",text:"Unknown tool"}],isError:true};
    if(exa)return {content:[{type:"text",text:"Title: Example\nURL: https://example.com/\nHighlights:\nExample text"}]};
    return {content:[],structuredContent:{results:[{title:"Example",url:"https://example.org/",description:"Example text"}]}};
  });
  return server;
});
