import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import {
  remoteTransport,
  sourceMapping,
  verifyRemote,
} from "../dist/remote.js";
import { reservePort } from "../dist/dap/runtime.js";
import { broker, workspace, fixture, until } from "./helpers.ts";

function tools(
  t: TestContext,
  ws: ReturnType<typeof workspace>,
  options: { port?: number; failure?: boolean; stalled?: boolean } = {},
) {
  const bin = join(ws.root, "bin");
  mkdirSync(bin);
  const previous = process.env.PATH;
  process.env.PATH = bin + ":" + previous;
  t.after(() => {
    process.env.PATH = previous;
  });
  const script = `#!${process.execPath}
const {execFileSync}=require('node:child_process');
const args=process.argv.slice(2), name=require('node:path').basename(process.argv[1]);
require('node:fs').appendFileSync(${JSON.stringify(join(ws.root, "remote-wire.jsonl"))},JSON.stringify({name,args,pid:process.pid})+'\\n');
if(${!!options.failure}) {process.stderr.write('injected failure');process.exit(1);}
if(name==='limactl'){process.stdout.write(JSON.stringify({status:'Running',hostname:'lima-test',sshConfigFile:'/safe/config'}));}
else if(name==='docker') {if(args[0]==='context')process.stdout.write(JSON.stringify('unix:///local/docker.sock'));else if(args[0]==='port')process.stdout.write('127.0.0.1:${options.port || 12345}');else process.stdout.write(execFileSync(args[2],args.slice(3)));}
else if(args.includes('-N')) {const forward=args[args.indexOf('-L')+1];if(!${!!options.stalled}) process.stderr.write('Local forwarding listening on 127.0.0.1 port '+forward.split(':')[1]);setInterval(()=>{},1000);}
else process.stdout.write(execFileSync('/bin/sh',['-c',args.at(-1)]));
`;
  for (const name of ["ssh", "limactl", "docker"])
    writeFileSync(join(bin, name), script, { mode: 0o700 });
}
test("source maps are adapter-specific and require paired roots", () => {
  assert.deepEqual(
    sourceMapping("debugpy", { localRoot: process.cwd(), remoteRoot: "/srv" }),
    { pathMappings: [{ localRoot: process.cwd(), remoteRoot: "/srv" }] },
  );
  assert.deepEqual(
    sourceMapping("js-debug", { localRoot: process.cwd(), remoteRoot: "/srv" }),
    { localRoot: process.cwd(), remoteRoot: "/srv" },
  );
  assert.deepEqual(
    sourceMapping("lldb-dap", { localRoot: process.cwd(), remoteRoot: "/srv" }),
    { sourceMap: [["/srv", process.cwd()]] },
  );
  assert.throws(
    () => sourceMapping("debugpy", { localRoot: "/local" }),
    /both/,
  );
  assert.throws(
    () => sourceMapping("custom", { localRoot: "/local", remoteRoot: "/srv" }),
    /unavailable/,
  );
});
test(
  "SSH and Lima own tunnel processes, use argv safely and verify quoted source paths",
  { skip: process.platform === "win32" },
  async (t) => {
    const ws = workspace(t);
    tools(t, ws);
    const transport = await remoteTransport(
      { vm: "test", port: 5678, node: process.execPath },
      5000,
    );
    ws.cleanup.push(() => transport.close());
    assert(transport.job?.pid);
    assert(transport.port > 0);
    const file = join(ws.root, "with ' quote ; $(touch NEVER).ts");
    writeFileSync(file, "source");
    assert.equal(
      (await verifyRemote(transport, { localFile: file, remoteFile: file }))
        .matches,
      true,
    );
    await transport.close();
    await assert.rejects(async () => process.kill(transport.job!.pid!, 0));
    const rows = readFileSync(join(ws.root, "remote-wire.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert(rows.some((row) => row.args.includes("/safe/config")));
    assert(
      rows.some(
        (row) =>
          row.args.includes("ControlMaster=no") &&
          row.args.includes("ControlPath=none"),
      ),
    );
    assert(!rows.some((row) => row.args.includes("StrictHostKeyChecking=no")));
  },
);
test(
  "SSH failure, stalled listener and option injection cannot leak a tunnel",
  { skip: process.platform === "win32" },
  async (t) => {
    const ws = workspace(t);
    tools(t, ws, { stalled: true });
    await assert.rejects(
      remoteTransport({ ssh: "safe", port: 5678 }, 2000),
      /timed out/,
    );
    const pid = JSON.parse(
      readFileSync(join(ws.root, "remote-wire.jsonl"), "utf8").trim(),
    ).pid;
    await assert.rejects(async () => process.kill(pid, 0));
    await assert.rejects(
      remoteTransport({ ssh: "-oProxyCommand=bad", port: 5678 }, 2000),
      /Invalid/,
    );
    await assert.rejects(
      remoteTransport({ ssh: "host;touch bad", port: 5678 }, 2000),
      /Invalid/,
    );
    await assert.rejects(
      remoteTransport({ ssh: "safe", vm: "test", port: 5678 }, 2000),
      /exactly one/,
    );
    await assert.rejects(
      remoteTransport({ ssh: "safe", port: 0 }, 2000),
      /port/,
    );
  },
);
test(
  "container source mismatch fails before any debugger session is published",
  { skip: process.platform === "win32" },
  async (t) => {
    const ws = broker(t);
    tools(t, ws);
    const local = join(ws.root, "local.ts"),
      remote = join(ws.root, "remote.ts");
    writeFileSync(local, "one");
    writeFileSync(remote, "two");
    await assert.rejects(
      ws.dap.call("remote-attach", {
        adapter: "instrumented",
        container: "test",
        port: 5678,
        localFile: local,
        remoteFile: remote,
        node: process.execPath,
        timeout: 5,
      }),
      { code: "SOURCE_MISMATCH" },
    );
    assert.deepEqual(await ws.dap.call("sessions"), []);
  },
);
test(
  "generic direct DAP TCP attaches, reconnects and leaves the server alive",
  { skip: process.platform === "win32" },
  async (t) => {
    const ws = broker(t, {}, "debugpy"),
      port = await reservePort();
    tools(t, ws, { port });
    const server = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        fixture,
        JSON.stringify({ trace: ws.trace, persistentTcp: true }),
        String(port),
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    ws.cleanup.push(async () => {
      server.kill();
      await once(server, "close");
    });
    let ready = "";
    server.stdout.on("data", (chunk) => {
      ready += chunk;
    });
    await until(() => ready.includes("listening"));
    await ws.dap.call("remote-attach", {
      container: "test",
      adapter: "debugpy",
      port: 5678,
      timeout: 5,
    });
    await ws.stop((await ws.request("continue")).afterCursor);
    await ws.request("setBreakpoints", {
      source: { path: "/srv/app.py" },
      breakpoints: [{ line: 4 }],
    });
    const result = await ws.dap.call("reconnect", { timeout: 1 });
    assert.equal(result.restoredBreakpoints, 1);
    await ws.dap.call("terminate", { terminateDebuggee: false });
    assert.equal(server.exitCode, null);
  },
);
