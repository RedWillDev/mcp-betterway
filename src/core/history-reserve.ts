import { createHash,randomUUID } from "node:crypto";
import { closeSync,fsyncSync,fstatSync,lstatSync,openSync,readSync,renameSync,unlinkSync,writeSync } from "node:fs";
import { dirname } from "node:path";

// The JSON envelope, including escaped fields, fits within 768 bytes per validated event.
const slotSize=(limit:number)=>Math.ceil((4096+limit*768)/4096)*4096;
const headerSize=48;
const prefix=4096;
const signature=Buffer.from("Betterway history reserve v1");
const magic="BWR1";

function write(fd:number,data:Buffer,position:number){
  let offset=0;
  while(offset<data.length){
    const bytes=writeSync(fd,data,offset,data.length-offset,position+offset);
    if(bytes<=0)throw new Error("Incomplete reserve write");
    offset+=bytes;
  }
}

function read(fd:number,size:number,position:number){
  const data=Buffer.alloc(size);
  if(readSync(fd,data,0,size,position)!==size)throw new Error("Incomplete reserve read");
  return data;
}

function digest(header:Buffer,payload:Buffer){
  return createHash("sha256").update(header.subarray(0,16)).update(payload).digest();
}

/** Two preallocated slots. Publish the header last so a torn write cannot replace the last valid snapshot. */
export class HistoryReserve {
  #file:string;
  #size:number;
  #target:number;
  #generation=0;
  #lengths=[0,0];

  constructor(file:string,limit:number){
    this.#file=file;
    this.#size=this.#target=slotSize(limit);
  }

  get active(){return this.#generation!==0;}
  get needsResize(){return this.#size!==this.#target;}

  retryAllocation(){
    // Never overwrite an unreadable reserve that could contain an older batch.
    if(lstatSync(this.#file,{throwIfNoEntry:false}))return false;
    this.#allocate();
    return true;
  }

  prepare():string|undefined{
    const stat=lstatSync(this.#file,{throwIfNoEntry:false});
    if(!stat){
      this.#allocate();
      return;
    }
    if(!stat.isFile())throw Object.assign(new Error("Invalid history reserve"),{code:"EACCES"});
    const fd=openSync(this.#file,"r");
    let latest:string|undefined;
    try{
      if(!read(fd,signature.length,0).equals(signature))throw new Error("Invalid history reserve");
      const size=(fstatSync(fd).size-prefix)/2;
      if(!Number.isInteger(size)||size<4096||size>slotSize(21000)||size%4096!==0)throw new Error("Invalid history reserve size");
      this.#size=size;
      for(const slot of [0,1]){
        const position=prefix+slot*size;
        const header=read(fd,headerSize,position);
        if(header.toString("ascii",0,4)!==magic)continue;
        const length=header.readUInt32LE(4);
        const generation=header.readDoubleLE(8);
        if(length===0||length>size-headerSize||!Number.isSafeInteger(generation)||generation<1)continue;
        const payload=read(fd,length,position+headerSize);
        this.#lengths[slot]=length;
        if(!digest(header,payload).equals(header.subarray(16))||generation<=this.#generation)continue;
        this.#generation=generation;
        latest=payload.toString("utf8");
      }
    }finally{closeSync(fd);}
    return latest;
  }

  resize(){
    if(!this.active&&this.needsResize)this.#allocate();
  }

  #allocate(){
    const temp=this.#file+"."+randomUUID()+".tmp";
    const fd=openSync(temp,"wx",0o600);
    try{
      try{
        // Writing actual blocks, rather than truncating, avoids a sparse file.
        const chunk=Buffer.alloc(64*1024);
        write(fd,Buffer.concat([signature,Buffer.alloc(prefix-signature.length)]),0);
        for(let offset=0;offset<2*this.#target;offset+=chunk.length){
          write(fd,chunk.subarray(0,2*this.#target-offset),prefix+offset);
        }
        fsyncSync(fd);
      }finally{closeSync(fd);}
      renameSync(temp,this.#file);
    }catch(error){
      unlinkSync(temp);
      throw error;
    }
    this.#size=this.#target;
    if(process.platform!=="win32"){
      const dir=openSync(dirname(this.#file),"r");
      try{fsyncSync(dir);}finally{closeSync(dir);}
    }
  }

  save(json:string){
    const payload=Buffer.from(json);
    if(payload.length>this.#size-headerSize)throw new Error("History reserve capacity exceeded");
    const generation=this.#generation+1;
    const slot=generation%2;
    const position=prefix+slot*this.#size;
    const header=Buffer.alloc(headerSize);
    header.write(magic);
    header.writeUInt32LE(payload.length,4);
    header.writeDoubleLE(generation,8);
    digest(header,payload).copy(header,16);
    const fd=openSync(this.#file,"r+");
    try{
      if(fstatSync(fd).size!==prefix+2*this.#size)throw new Error("History reserve changed");
      write(fd,payload,position+headerSize);
      if(this.#lengths[slot]>payload.length)write(fd,Buffer.alloc(this.#lengths[slot]-payload.length),position+headerSize+payload.length);
      write(fd,header,position);
      fsyncSync(fd);
      this.#lengths[slot]=payload.length;
      this.#generation=generation;
    }finally{closeSync(fd);}
  }

  clear(){
    if(!this.active)return;
    const fd=openSync(this.#file,"r+");
    try{
      for(const slot of [(this.#generation+1)%2,this.#generation%2]){
        write(fd,Buffer.alloc(headerSize+this.#lengths[slot]),prefix+slot*this.#size);
      }
      fsyncSync(fd);
      this.#lengths=[0,0];
      this.#generation=0;
    }finally{closeSync(fd);}
  }
}
