import { auth, type OAuthClientProvider, type OAuthDiscoveryState, type StoredOAuthTokens } from "@modelcontextprotocol/client";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { OAuthConfig } from "../config.ts";

type Credentials = {tokens:StoredOAuthTokens; expires:number};
const invalid = () => new Error("OAuth authorization unavailable");
const secret = (key:string) => {
  const value=process.env[key];
  if(!value||value.length>8192)throw invalid();
  return value;
};

/** Only the encrypted token set is persistent. No authorization codes or PKCE material are stored. */
class Vault {
  #key: Buffer;
  #binding: Buffer;
  #file: string;
  #server: string;
  #previous?:Buffer;
  constructor(file:string,server:string,resource:string,config:Extract<OAuthConfig,{flow:"authorization_code"}>){
    const value=secret(config.keyEnv);
    if(!/^[a-f0-9]{64}$/i.test(value)||file===":memory:")throw invalid();
    this.#key=Buffer.from(value,"hex");
    this.#binding=Buffer.from(JSON.stringify([server,resource,config.issuer,config.clientId,config.scope]));
    this.#file=file;
    this.#server=server;
  }
  #database<T>(access:(db:DatabaseSync)=>T){
    const db=new DatabaseSync(this.#file);
    try {
      db.exec("PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS betterway_oauth (server TEXT PRIMARY KEY, encrypted BLOB NOT NULL)");
      return access(db);
    } finally {db.close();}
  }
  load():Credentials|undefined{
    const row=this.#database(db=>db.prepare("SELECT encrypted FROM betterway_oauth WHERE server=?").get(this.#server));
    if(!row)return;
    const data=Buffer.from(row.encrypted as Uint8Array);
    if(data.length<29||data.length>32768)throw invalid();
    const cipher=createDecipheriv("aes-256-gcm",this.#key,data.subarray(0,12));
    cipher.setAAD(this.#binding);
    cipher.setAuthTag(data.subarray(12,28));
    const credentials=JSON.parse(Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]).toString("utf8")) as Credentials;
    this.#previous=data;
    return credentials;
  }
  save(credentials:Credentials){
    const nonce=randomBytes(12);
    const cipher=createCipheriv("aes-256-gcm",this.#key,nonce);
    cipher.setAAD(this.#binding);
    const encrypted=Buffer.concat([cipher.update(JSON.stringify(credentials)),cipher.final()]);
    const value=Buffer.concat([nonce,cipher.getAuthTag(),encrypted]);
    // A session opened before a new login must never overwrite its credentials.
    const changed=this.#database(db=>this.#previous
      ?db.prepare("UPDATE betterway_oauth SET encrypted=? WHERE server=? AND encrypted=?").run(value,this.#server,this.#previous)
      :db.prepare("INSERT INTO betterway_oauth VALUES (?,?) ON CONFLICT(server) DO UPDATE SET encrypted=excluded.encrypted").run(this.#server,value));
    if(changed.changes!==1)throw invalid();
    this.#previous=value;
  }
}

function sameOrigin(url:URL,origin:string){
  return url.origin===origin&&!url.username&&!url.password&&!url.hash;
}

export class OAuthSession implements OAuthClientProvider {
  readonly sdkLogger={};
  readonly redirectUrl:string|undefined;
  readonly clientMetadata:OAuthClientProvider["clientMetadata"];
  readonly #oauth:OAuthConfig;
  readonly #resource:string;
  readonly #issuer:URL;
  readonly #vault?:Vault;
  readonly #login:boolean;
  #credentials?:Credentials;
  #discovery?:OAuthDiscoveryState;
  #verifier?:string;
  #pending?:Promise<string>;
  #redirect?:URL;
  #state=randomBytes(32).toString("hex");

  constructor(server:string, resource:string, oauth:OAuthConfig, file:string, login=false){
    this.#oauth=oauth;
    this.#login=login;
    this.#resource=resource;
    this.#issuer=new URL(oauth.issuer);
    if(oauth.flow==="authorization_code"){
      this.redirectUrl="http://127.0.0.1:"+oauth.redirectPort+"/callback";
      this.#vault=new Vault(file,server,resource,oauth);
      if(!login)this.#credentials=this.#vault.load();
    }
    this.clientMetadata={
      client_name:"MCP Betterway",scope:oauth.scope,
      redirect_uris:this.redirectUrl?[this.redirectUrl]:[],
      grant_types:this.redirectUrl?["authorization_code","refresh_token"]:["client_credentials"],
      token_endpoint_auth_method:this.redirectUrl?"none":"client_secret_basic",
    };
  }
  clientInformation(){
    return {client_id:this.#oauth.clientId,issuer:this.#oauth.issuer,
      ...(this.#oauth.flow==="client_credentials"?{client_secret:secret(this.#oauth.clientSecretEnv)}:{})};
  }
  prepareTokenRequest(){
    if(this.#oauth.flow==="client_credentials")return new URLSearchParams({grant_type:"client_credentials",scope:this.#oauth.scope});
    return undefined;
  }
  state(){return this.#state;}
  codeVerifier(){if(!this.#verifier)throw invalid();return this.#verifier;}
  saveCodeVerifier(verifier:string){this.#verifier=verifier;}
  redirectToAuthorization(url:URL){
    if(!this.#login||!sameOrigin(url,this.#issuer.origin)||url.searchParams.get("state")!==this.#state)throw invalid();
    this.#redirect=url;
  }
  discoveryState(){return this.#discovery;}
  saveDiscoveryState(state:OAuthDiscoveryState){
    const metadata=state.authorizationServerMetadata;
    if(!metadata||new URL(metadata.issuer).href!==this.#issuer.href||
      new URL(state.authorizationServerUrl).href!==this.#issuer.href||
      !sameOrigin(new URL(metadata.token_endpoint),this.#issuer.origin)||
      (this.redirectUrl&&(!metadata.authorization_endpoint||!sameOrigin(new URL(metadata.authorization_endpoint),this.#issuer.origin)||
        !metadata.code_challenge_methods_supported?.includes("S256"))))throw invalid();
    if(state.resourceMetadata&&new URL(state.resourceMetadata.resource).href!==this.#resource)throw invalid();
    this.#discovery=state;
  }
  tokens(){return this.#credentials?.tokens;}
  saveTokens(tokens:StoredOAuthTokens){
    if(tokens.token_type.toLowerCase()!=="bearer"||!/^[-A-Za-z0-9._~+/]+=*$/.test(tokens.access_token)||
      tokens.access_token.length>8192||(tokens.refresh_token?.length??0)>8192||
      (tokens.scope&&tokens.scope.split(" ").some(s=>!this.#oauth.scope.split(" ").includes(s))))throw invalid();
    const ttl=tokens.expires_in??300;
    if(!Number.isFinite(ttl)||ttl<=0)throw invalid();
    const refresh=tokens.refresh_token??this.#credentials?.tokens.refresh_token;
    const credentials:Credentials={tokens:{access_token:tokens.access_token,token_type:"Bearer",issuer:this.#oauth.issuer,
      ...(refresh?{refresh_token:refresh}:{})},expires:Date.now()+Math.min(ttl,86400)*1000};
    try{this.#vault?.save(credentials);}
    catch{this.#credentials=undefined;throw invalid();}
    this.#credentials=credentials;
  }
  async #authorize(code?:string,iss?:string){
    const resourceOrigin=new URL(this.#resource).origin;
    return auth(this,{serverUrl:this.#resource,scope:this.#oauth.scope,authorizationCode:code,iss,
      fetchFn:async(input,init)=>{
        const url=new URL(input instanceof Request?input.url:input);
        const post=init?.method?.toUpperCase()==="POST";
        if(post?(!this.#discovery||url.href!==new URL(this.#discovery.authorizationServerMetadata!.token_endpoint).href):
          (!sameOrigin(url,resourceOrigin)&&!sameOrigin(url,this.#issuer.origin)))throw invalid();
        const response=await fetch(input,{...init,redirect:"error",signal:AbortSignal.timeout(10000)});
        if(!response.body)return response;
        let size=0;
        const body=response.body.pipeThrough(new TransformStream<Uint8Array,Uint8Array>({
          transform(chunk,controller){size+=chunk.length;if(size>65536)throw invalid();controller.enqueue(chunk);}
        }));
        return new Response(body,{status:response.status,headers:response.headers});
      }
    });
  }
  async startLogin(){
    if(!this.#login||!this.redirectUrl||await this.#authorize()!=="REDIRECT"||!this.#redirect)throw invalid();
    return this.#redirect;
  }
  async finishLogin(code:string,iss?:string){
    const metadata=this.#discovery?.authorizationServerMetadata;
    if(!this.#redirect||!code||code.length>4096||!metadata||
      ((metadata.authorization_response_iss_parameter_supported||iss!==undefined)&&iss!==metadata.issuer))throw invalid();
    this.#redirect=undefined;
    try{if(await this.#authorize(code,iss)!=="AUTHORIZED")throw invalid();}
    finally{this.#verifier=undefined;}
  }
  async token(){
    if(this.#credentials&&this.#credentials.expires>Date.now()+5000)return this.#credentials.tokens.access_token;
    if(this.redirectUrl&&!this.#credentials?.tokens.refresh_token)throw invalid();
    this.#pending??=this.#authorize().then(result=>{
      if(result!=="AUTHORIZED"||!this.#credentials)throw invalid();
      return this.#credentials.tokens.access_token;
    }).finally(()=>{this.#pending=undefined;});
    return this.#pending;
  }
  invalidate(header:string|null){
    if(this.#credentials&&header==="Bearer "+this.#credentials.tokens.access_token){
      this.#credentials.expires=0;
      this.#discovery=undefined;
      try{this.#vault?.save(this.#credentials);}
      catch{this.#credentials=undefined;throw invalid();}
    }
  }
}
