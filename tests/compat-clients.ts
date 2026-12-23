import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify, stripVTControlCharacters } from "node:util";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  realpathSync,
  existsSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep, delimiter } from "node:path";
import { parseConfig, TokenAuth } from "../src/config.ts";
import { Runtime } from "../src/runtime.ts";
import { serveHttp } from "../src/mcp/http.ts";

const exec = promisify(execFile),
  which = process.argv[2];
assert.ok(
  which === "hermes" || which === "opencode",
  "Choose hermes or opencode",
);
const root = realpathSync(tmpdir()),
  temp = mkdtempSync(join(root, `betterway-${which}-`));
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
const cfg = parseConfig(
  JSON.parse(
    readFileSync(new URL("../config.example.json", import.meta.url), "utf8"),
  ),
);
cfg.profiles.developer.tokenEnv = "COMPAT_TOKEN";
const token = "W".repeat(32),
  runtime = new Runtime(cfg);
await runtime.start();
const http = await serveHttp(
    runtime,
    new TokenAuth(cfg, { COMPAT_TOKEN: token }),
    0,
  ),
  base = `http://127.0.0.1:${http.port}`;
const args = [
  resolve("src/main.ts"),
  "--config",
  resolve("config.example.json"),
  "--profile",
  "developer",
  "--mode",
  "discovery",
];
try {
  if (which === "hermes") {
    const home = join(temp, "home");
    mkdirSync(home);
    env.HERMES_HOME = home;
    writeFileSync(
      join(home, "config.yaml"),
      JSON.stringify({
        mcp_servers: {
          betterway_stdio: {
            command: process.execPath,
            args,
            cwd: process.cwd(),
          },
          betterway_http: {
            url: `${base}/mcp/discovery`,
            headers: { Authorization: `Bearer ${token}` },
          },
        },
      }),
    );
    const python = process.env.BETTERWAY_HERMES_PYTHON;
    const executable =
      python ??
      process.env.BETTERWAY_HERMES_BINARY ??
      (process.platform === "win32" ? "hermes.exe" : "hermes");
    const prefix = python ? ["-m", "hermes_cli.main"] : [],
      cwd = python ? process.env.BETTERWAY_HERMES_SOURCE : temp;
    assert.ok(
      cwd,
      "Hermes source directory required with its Python interpreter",
    );
    const version = await exec(executable, [...prefix, "--version"], {
      env,
      cwd,
      timeout: 30_000,
    });
    console.log(version.stdout.split(/\r?\n/)[0]);
    for (const name of ["betterway_stdio", "betterway_http"]) {
      // Borrow the installed interpreter and its real command handler without triggering
      // Hermes' environment reinstallation for the deliberately isolated data directory.
      const command = python
        ? [
            "-c",
            "import sys; from types import SimpleNamespace; from hermes_cli.mcp_config import cmd_mcp_test; sys.exit(cmd_mcp_test(SimpleNamespace(name=sys.argv[1])))",
            name,
          ]
        : ["mcp", "test", name];
      const { stdout } = await exec(executable, command, {
        env,
        cwd,
        timeout: 40_000,
        maxBuffer: 256 * 1024,
      });
      assert.match(stdout, /search_tools/, stdout.slice(0, 1800));
      assert.match(stdout, /call_tool/, stdout.slice(0, 1800));
      console.log(`${name}: discovery verified`);
      if (python) {
        const probe = `import asyncio,json,sys
from tools.mcp_tool_discovery import _connect_server
async def main():
    with open(sys.argv[1], encoding='utf-8') as file:
        config=json.load(file)['mcp_servers'][sys.argv[2]]
    server=await _connect_server(sys.argv[2],config)
    try:
        result=await server.session.call_tool('call_tool',{'id':'alpha:echo','arguments':{'text':'hermes'}})
        assert not result.is_error and result.content[0].text=='alpha:hermes'
        denied=await server.session.call_tool('call_tool',{'id':'beta:echo','arguments':{'text':'denied'}})
        assert denied.is_error
        print('AUTHORIZED_CALL_AND_DENIAL_OK')
    finally:
        await server.shutdown()
asyncio.run(main())`;
        const called = await exec(
          executable,
          ["-c", probe, join(home, "config.yaml"), name],
          { env, cwd, timeout: 40_000, maxBuffer: 256 * 1024 },
        );
        assert.match(called.stdout, /AUTHORIZED_CALL_AND_DENIAL_OK/);
        console.log(`${name}: tool call and denial verified`);
      }
    }
  } else {
    for (const name of [
      "XDG_CONFIG_HOME",
      "XDG_DATA_HOME",
      "XDG_CACHE_HOME",
      "XDG_STATE_HOME",
    ]) {
      const dir = join(temp, name);
      mkdirSync(dir);
      env[name] = dir;
    }
    env.OPENCODE_CONFIG = join(temp, "opencode.json");
    env.OPENCODE_DISABLE_AUTOUPDATE = "true";
    writeFileSync(
      env.OPENCODE_CONFIG,
      JSON.stringify({
        mcp: {
          betterway_stdio: {
            type: "local",
            command: [process.execPath, ...args],
            enabled: true,
          },
          betterway_http: {
            type: "remote",
            url: `${base}/mcp/discovery`,
            enabled: true,
            oauth: false,
            headers: { Authorization: `Bearer ${token}` },
          },
        },
      }),
    );
    const npmBinary = (process.env.PATH ?? "")
      .split(delimiter)
      .map((dir) => resolve(dir, "..", "opencode-ai", "bin", "opencode.exe"))
      .find(existsSync);
    const executable =
      process.env.BETTERWAY_OPENCODE_BINARY ??
      (process.platform === "win32"
        ? (npmBinary ?? "opencode.exe")
        : "opencode");
    const version = await exec(executable, ["--version"], {
      env,
      cwd: temp,
      timeout: 30_000,
    });
    console.log(`OpenCode ${version.stdout.trim()}`);
    const { stdout } = await exec(executable, ["mcp", "list"], {
      env,
      cwd: temp,
      timeout: 45_000,
      maxBuffer: 256 * 1024,
    });
    // The CLI prints one connection status per server, with optional ANSI styling.
    const plain = stripVTControlCharacters(stdout);
    for (const name of ["betterway_stdio", "betterway_http"]) {
      const line = plain.split(/\r?\n/).find((l) => l.includes(name));
      assert.ok(line, `Missing ${name}`);
      assert.match(line, /\bconnected\b/i);
      console.log(`${name}: connected`);
    }
  }
} finally {
  await http.close();
  await runtime.close();
  const target = realpathSync(temp);
  if (target.startsWith(root + sep) && target !== root) {
    try {
      await rm(target, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 250,
      });
    } catch {
      console.warn(
        "Temporary client test directory could not be removed immediately",
      );
    }
  }
}
