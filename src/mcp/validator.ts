import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv";
import type { ArgumentValidator,Json } from "../core/types.ts";

/** Fail closed on unsupported or potentially expensive schema constructs. No remote refs. */
function safeSchema(node:Json,depth=0):boolean{
  if(depth>32)return false;
  if(node===null||typeof node!=="object")return true;
  if(Array.isArray(node))return node.length<=256&&node.every(n=>safeSchema(n,depth+1));
  for(const [key,value] of Object.entries(node)){
    if(["pattern","patternProperties","$dynamicRef","$recursiveRef"].includes(key))return false;
    if(key==="$ref"&&(typeof value!=="string"||!value.startsWith("#")))return false;
    if(!safeSchema(value,depth+1))return false;
  }
  return true;
}

export function createValidator():ArgumentValidator{
  const cache=new Map<string,ValidateFunction|null>();
  return (schema,args)=>{
    const key=JSON.stringify(schema);
    if(!cache.has(key)){
      let compiled:ValidateFunction|null=null;
      try{
        if(!safeSchema(schema))throw new Error("Unsupported schema");
        const draft=schema.$schema;
        if(draft!==undefined&&draft!=="http://json-schema.org/draft-07/schema#"&&draft!=="https://json-schema.org/draft/2020-12/schema")throw new Error("Unsupported draft");
        const options={strict:true,allErrors:false,validateSchema:true,ownProperties:true};
        const ajv=draft==="http://json-schema.org/draft-07/schema#"?new Ajv(options):new Ajv2020(options);
        compiled=ajv.compile(schema);
      }catch{/* Unknown formats, unsafe constructs and invalid schemas are denied. */}
      if(cache.size>=128){const oldest=cache.keys().next().value;if(oldest!==undefined)cache.delete(oldest);}
      cache.set(key,compiled);
    }
    try {return cache.get(key)?.(args)===true;} catch{return false;}
  };
}
