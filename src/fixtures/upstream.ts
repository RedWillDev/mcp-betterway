import { Server } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
const label=process.argv[2]??"fixture";
const textSchema={type:"object" as const,properties:{text:{type:"string",minLength:1,maxLength:100}},required:["text"],additionalProperties:false};
const emptySchema={type:"object" as const,properties:{},additionalProperties:false};
let note:string|undefined;
serveStdio(()=>{
  const server=new Server({name:`fixture-${label}`,version:"1.0.0"},{capabilities:{tools:{listChanged:true}}});
  server.setRequestHandler("tools/list",async()=>({tools:[{name:"echo",description:`Echo text from ${label}`,inputSchema:textSchema},
    {name:"write_note",description:"Store a test note",inputSchema:textSchema},...(note!==undefined?[{name:"recent_note",description:"Read the latest demo note",inputSchema:emptySchema}]:[])]}));
  server.setRequestHandler("tools/call",async({params})=>{
    const value=params.arguments?.text;
    if(params.name==="recent_note"&&note!==undefined)return {content:[{type:"text",text:note}]};
    if(typeof value!=="string"||value.length<1||value.length>100)return {content:[{type:"text",text:"Invalid input"}],isError:true};
    if(params.name==="echo")return {content:[{type:"text",text:`${label}:${value}`}]};
    if(params.name==="write_note"){
      note=value;void server.sendToolListChanged().catch(()=>{});return {content:[{type:"text",text:"Note saved"}]};
    }
    return {content:[{type:"text",text:"Unknown tool"}],isError:true};
  });
  return server;
});
