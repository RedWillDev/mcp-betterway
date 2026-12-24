import { Counter, Histogram, Registry } from "@prometheus-io/client";
import { ROOT_CONTEXT, SpanKind, SpanStatusCode, type Tracer } from "@opentelemetry/api";
import { TracerProvider, BatchSpanProcessor, AlwaysOnSampler } from "@opentelemetry/sdk-trace";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import type { TelemetryConfig } from "../config.ts";
import type { HttpSurface } from "./observability.ts";
import { VERSION } from "../version.ts";

export type Method = "tools/list"|"tools/call"|"resources/list"|"resources/read"|"prompts/list"|"prompts/get";

export class Telemetry {
  readonly registry = new Registry();
  #provider?: TracerProvider;
  #tracer?: Tracer;
  #calls?: Counter<"method"|"outcome">;
  #duration?: Histogram<"method">;
  #http?: Counter<"surface"|"status_class">;
  constructor(config:TelemetryConfig) {
    if(config.prometheus){
      const registers=[this.registry];
      this.#calls=new Counter({name:"betterway_mcp_requests_total",help:"MCP requests by method and outcome",labelNames:["method","outcome"],registers});
      this.#duration=new Histogram({name:"betterway_mcp_duration_seconds",help:"MCP request duration in seconds",labelNames:["method"],buckets:[0.005,0.01,0.025,0.05,0.1,0.25,0.5,1,2,5,10,30],registers});
      this.#http=new Counter({name:"betterway_http_requests_total",help:"HTTP requests by surface and status class",labelNames:["surface","status_class"],registers});
    }
    if(config.otlpEndpoint){
      if(process.env.OTEL_EXPORTER_OTLP_HEADERS||process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS)
        throw new Error("OTLP environment headers are unsupported");
      const exporter=new OTLPTraceExporter({url:config.otlpEndpoint,timeoutMillis:3000,concurrencyLimit:2});
      this.#provider=new TracerProvider({
        resource:resourceFromAttributes({"service.name":"mcp-betterway","service.version":VERSION}),
        sampler:new AlwaysOnSampler(),
        spanProcessors:[new BatchSpanProcessor({exporter,maxQueueSize:512,maxExportBatchSize:64,scheduledDelayMillis:1000,exportTimeoutMillis:4000})],
      });
      this.#tracer=this.#provider.getTracer("mcp-betterway",VERSION);
    }
  }
  http(surface:HttpSurface,status:number){
    this.#http?.inc({surface,status_class:Math.floor(status/100)+"xx"});
  }
  async observe<T>(method:Method,work:()=>Promise<T>):Promise<T>{
    const start=performance.now();
    const span=this.#tracer?.startSpan(method,{kind:SpanKind.SERVER,attributes:{"mcp.method.name":method}},ROOT_CONTEXT);
    let ok=false;
    try {
      const result=await work();
      ok=!(result && typeof result==="object" && "isError" in result && result.isError===true);
      return result;
    } finally {
      this.#calls?.inc({method,outcome:ok?"ok":"error"});
      this.#duration?.observe({method},(performance.now()-start)/1000);
      span?.setStatus({code:ok?SpanStatusCode.OK:SpanStatusCode.ERROR});
      span?.end();
    }
  }
  async close(){
    await this.#provider?.shutdown().catch(()=>{});
  }
}
