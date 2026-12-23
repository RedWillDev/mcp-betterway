import { Server } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";

const label=process.argv[2]??"fixture";
const records=Array.from({length:80},(_,i)=>({id:`${label}:${i}`,keep:i===42,detail:`Synthetic record ${i}. ${"Sample context ".repeat(12)}`}));
serveStdio(()=>{
  const server=new Server({name:`records-${label}`,version:"1.0.0"},{capabilities:{tools:{}}});
  server.setRequestHandler("tools/list",async()=>({tools:[{name:"records",description:`Read synthetic records from ${label}`,inputSchema:{type:"object",properties:{},additionalProperties:false}}]}));
  server.setRequestHandler("tools/call",async({params})=>params.name==="records"
    ?{content:[{type:"text",text:JSON.stringify(records)}]}
    :{content:[{type:"text",text:"Unknown tool"}],isError:true});
  return server;
});
