import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { parseConfig, TokenAuth } from "../src/config.ts";
import { Runtime } from "../src/runtime.ts";
import { serveHttp } from "../src/mcp/http.ts";
import { toolAlias } from "../src/core/registry.ts";

// App-server calls use the actual Codex MCP client and require no model inference or sign-in.
const exe = process.env.BETTERWAY_CODEX_BINARY ?? "codex";
const version = execFileSync(exe, ["--version"], {
  encoding: "utf8",
  timeout: 10_000,
}).trim();
const root = realpathSync(tmpdir()),
  temp = mkdtempSync(join(root, "betterway-codex-")),
  home = join(temp, "home"),
  workspace = join(temp, "workspace");
mkdirSync(home);
mkdirSync(workspace);
const env: NodeJS.ProcessEnv = {};
for (const name of [
  "PATH",
  "Path",
  "PATHEXT",
  "SystemRoot",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "HOME",
  "APPDATA",
  "LOCALAPPDATA",
])
  if (process.env[name]) env[name] = process.env[name];
env.CODEX_HOME = home;
env.BETTERWAY_COMPAT_TOKEN = "C".repeat(32);
const cfg = parseConfig(
  JSON.parse(
    readFileSync(new URL("../config.example.json", import.meta.url), "utf8"),
  ),
);
cfg.profiles.developer.tokenEnv = "BETTERWAY_COMPAT_TOKEN";
const sandboxImage = process.env.BETTERWAY_SANDBOX_IMAGE;
if (sandboxImage)
  cfg.codeMode = { image: sandboxImage, profiles: ["developer"] };
const runtime = new Runtime(cfg);
await runtime.start();
const http = await serveHttp(runtime, new TokenAuth(cfg, env), 0);
const base = `http://127.0.0.1:${http.port}`;
const quote = JSON.stringify;
writeFileSync(
  join(home, "config.toml"),
  `check_for_update_on_startup = false
[analytics]
enabled = false
[mcp_servers.betterway_stdio]
command = ${quote(process.execPath)}
args = ${quote([resolve("src/main.ts"), "--config", resolve("config.example.json"), "--profile", "developer", "--mode", "discovery"])}
cwd = ${quote(process.cwd())}
startup_timeout_sec = 20
tool_timeout_sec = 30
[mcp_servers.betterway_http]
url = ${quote(`${base}/mcp/native`)}
bearer_token_env_var = "BETTERWAY_COMPAT_TOKEN"
startup_timeout_sec = 20
tool_timeout_sec = 30
${
  sandboxImage
    ? `[mcp_servers.betterway_code]
url = ${quote(`${base}/mcp/codemode`)}
bearer_token_env_var = "BETTERWAY_COMPAT_TOKEN"
startup_timeout_sec = 20
tool_timeout_sec = 30
`
    : ""
}`,
);
const processHandle = spawn(exe, ["app-server", "--listen", "stdio://"], {
  cwd: workspace,
  env,
  stdio: ["pipe", "pipe", "ignore"],
  windowsHide: true,
});
const lines = createInterface({
  input: processHandle.stdout,
  crlfDelay: Infinity,
});
let sequence = 0;
const pending = new Map<
  number,
  {
    resolve: (value: any) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }
>();
lines.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (typeof message.id !== "number" || !pending.has(message.id)) return;
  const entry = pending.get(message.id)!;
  pending.delete(message.id);
  clearTimeout(entry.timer);
  if (message.error)
    entry.reject(
      new Error(
        `Codex RPC error ${message.error.code}: ${message.error.message}`,
      ),
    );
  else entry.resolve(message.result);
});
function request(method: string, params: unknown): Promise<any> {
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Codex request timed out: ${method}`));
    }, 40_000);
    pending.set(id, { resolve, reject, timer });
    processHandle.stdin.write(JSON.stringify({ id, method, params }) + "\n");
  });
}
try {
  await request("initialize", {
    clientInfo: { name: "betterway-compat", version: "1.0.0" },
    capabilities: { experimentalApi: true },
  });
  processHandle.stdin.write(JSON.stringify({ method: "initialized" }) + "\n");
  const thread = await request("thread/start", {
    cwd: workspace,
    ephemeral: true,
    approvalPolicy: "never",
    sandbox: "read-only",
  });
  const threadId = thread.thread.id;
  const status = await request("mcpServerStatus/list", { threadId });
  const stdio = status.data.find(
      (s: { name: string }) => s.name === "betterway_stdio",
    ),
    remote = status.data.find(
      (s: { name: string }) => s.name === "betterway_http",
    );
  assert.ok(stdio && remote);
  assert.ok(stdio.tools.call_tool);
  assert.ok(remote.tools[toolAlias("alpha:echo")]);
  const call = (server: string, tool: string, args: unknown) =>
    request("mcpServer/tool/call", { threadId, server, tool, arguments: args });
  const echo = await call("betterway_stdio", "call_tool", {
    id: "alpha:echo",
    arguments: { text: "codex-stdio" },
  });
  assert.equal(Boolean(echo.isError), false);
  assert.match(JSON.stringify(echo.content), /alpha:codex-stdio/);
  const native = await call("betterway_http", toolAlias("alpha:echo"), {
    text: "codex-http",
  });
  assert.equal(Boolean(native.isError), false);
  assert.match(JSON.stringify(native.content), /alpha:codex-http/);
  const denied = await call("betterway_stdio", "call_tool", {
    id: "beta:echo",
    arguments: { text: "denied" },
  });
  assert.equal(denied.isError, true);
  if (sandboxImage) {
    const code = await call("betterway_code", "execute_code", {
      code: 'const result=await tools.call("alpha:echo",{text:"codex-code"});return result.content[0].text;',
    });
    assert.equal(Boolean(code.isError), false);
    assert.match(JSON.stringify(code.content), /alpha:codex-code/);
  }
  console.log(
    `${version}: stdio discovery, HTTP native, denied tool${sandboxImage ? ", isolated Code Mode" : ""} passed via app-server`,
  );
} finally {
  for (const entry of pending.values()) {
    clearTimeout(entry.timer);
    entry.reject(new Error("Codex session closed"));
  }
  const shutdown =
    processHandle.exitCode === null
      ? once(processHandle, "close")
      : Promise.resolve();
  lines.close();
  processHandle.stdin.end();
  await Promise.race([shutdown, delay(3000, undefined, { ref: false })]);
  if (processHandle.exitCode === null) {
    processHandle.kill();
    await shutdown;
  }
  await http.close();
  await runtime.close();
  const target = realpathSync(temp);
  if (target.startsWith(root + sep) && target !== root)
    await rm(target, {
      recursive: true,
      force: true,
      maxRetries: 15,
      retryDelay: 200,
    }).catch(()=>console.warn("Temporary Codex compatibility directory could not be removed immediately"));
}
