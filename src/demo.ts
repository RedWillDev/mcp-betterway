import { ToolRegistry } from "./core/registry.ts";
import { AccessPolicy } from "./core/policy.ts";
import { Gateway } from "./core/gateway.ts";
import { demoAdapter, demoTools, demoValidator } from "./fixtures/demo-tools.ts";

const registry = new ToolRegistry();
try {
  registry.replaceServer("alpha", demoTools);
  registry.replaceServer("beta", demoTools);
  const gateway = new Gateway({ registry, policy: new AccessPolicy([
    { toolId: "alpha:uppercase", effect: "read" },
    { toolId: "beta:echo", effect: "read" },
  ]), adapters: new Map([["alpha", demoAdapter], ["beta", demoAdapter]]), validate: demoValidator });

  console.log("Authorized discovery:", gateway.searchTools("text"));
  console.log("Schema:", gateway.getToolSchema("alpha:uppercase").inputSchema);
  console.log("Result:", await gateway.callTool("alpha:uppercase", { text: "MCP Betterway" }));
} finally { registry.close(); }
