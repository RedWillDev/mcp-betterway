import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { Server } from "@modelcontextprotocol/server";

export function createContentServer(label:string){
  const server=new Server({name:"content",version:"1.0.0"},{capabilities:{resources:{},prompts:{}}});
  server.setRequestHandler("resources/list",async ({params})=>params?.cursor
    ? {resources:[{uri:"docs://public",name:"Public",_meta:{private:"hidden"}}]}
    : {resources:[{uri:"docs://secret",name:"Secret"}],nextCursor:"next"});
  server.setRequestHandler("resources/read",async ({params})=>({contents:[{
    uri:label==="wrong"?"docs://secret":params.uri,text:label+"_payload",_meta:{private:"hidden"},
  }]}));
  server.setRequestHandler("prompts/list",async()=>({prompts:[
    {name:"summary",arguments:[{name:"topic",required:true}]},{name:"private"},
  ]}));
  server.setRequestHandler("prompts/get",async ({params})=>({
    messages:[{role:"user",content:{type:"text",text:label+":"+params.arguments?.topic}},
      {role:"assistant",content:{type:"resource",resource:{uri:params.arguments?.topic==="blocked"?"docs://secret":"docs://public",text:"embedded"}}}],
  }));
  return server;
}
if(import.meta.main)serveStdio(()=>createContentServer(process.argv[2]??"fixture"));
