import assert from "node:assert/strict";
import test from "node:test";
import net from "node:net";
import { EventEmitter } from "node:events";
import childProcess from "node:child_process";
import { PassThrough } from "node:stream";
import { syncBuiltinESMExports } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";
import { DapClient } from "../dist/dap/client.js";
import {
  spawnProcess,
  reservePort,
  connectTcpSocket,
  waitForTcpTransport,
} from "../dist/dap/runtime.js";
import { adapter, workspace } from "./helpers.ts";

test(
  "runtime: LLDB external reaping closes owned pipes without waiting for a lost SIGCHLD",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const ws = workspace(t),
      child = new EventEmitter();
    let unref = false,
      checks = 0;
    Object.assign(child, {
      pid: 999999,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      unref: () => {
        unref = true;
      },
    });
    t.mock.method(
      childProcess,
      "spawn",
      () => child as childProcess.ChildProcess,
    );
    t.mock.method(
      childProcess,
      "execFile",
      (
        file: string,
        args: string[],
        _options: unknown,
        callback: (error: unknown, stdout: string) => void,
      ) => {
        assert.equal(file, "ps");
        assert.deepEqual(args, ["-o", "stat=", "-p", "999999"]);
        checks++;
        callback(
          checks === 1
            ? Object.assign(new Error("temporary failure"), { code: "EIO" })
            : null,
          checks === 1 ? "" : "Z\n",
        );
        return child as childProcess.ChildProcess;
      },
    );
    t.mock.method(process, "kill", (pid: number) => {
      assert.equal(pid, -999999);
      return true;
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    const job = spawnProcess(["owned-launcher"], {
      cwd: ws.root,
      env: process.env,
      detached: true,
      stdin: "pipe",
      externalReap: true,
    });
    job.kill();
    assert.equal(await job.exited, 1);
    assert(unref);
    assert.equal(checks, 2);
    child.emit("close", 0);
    assert.equal(job.exitCode, 1);
  },
);

test(
  "runtime: a protected process group falls back to its owned child PID",
  { skip: process.platform === "win32" },
  async (t) => {
    const ws = workspace(t);
    const job = spawnProcess(
      [process.execPath, "-e", "setInterval(()=>{},1000)"],
      { cwd: ws.root, env: process.env, detached: true, stdin: "pipe" },
    );
    const original = process.kill.bind(process);
    let rejected = false;
    t.mock.method(
      process,
      "kill",
      (pid: number, signal?: NodeJS.Signals | number) => {
        if (pid === -job.pid!) {
          rejected = true;
          throw Object.assign(new Error("protected process group"), {
            code: "EPERM",
          });
        }
        return original(pid, signal);
      },
    );
    ws.cleanup.push(async () => {
      job.kill();
      await job.exited;
    });
    job.kill();
    await job.exited;
    assert(rejected);
    assert.notEqual(job.exitCode, null);
  },
);

test("runtime: a blackholed TCP connection obeys the transport startup deadline", async (t) => {
  const sockets: EventEmitter[] = [];
  t.mock.method(net, "createConnection", () => {
    const socket = new EventEmitter();
    Object.assign(socket, {
      destroy(error: Error) {
        socket.emit("error", error);
      },
    });
    sockets.push(socket);
    return socket as net.Socket;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const pending = waitForTcpTransport("192.0.2.1", 1234, 25, {
    exitCode: null,
    peekStderr: () => "",
  }).then(
    () => "connected",
    (error: Error) => error,
  );
  const result = await Promise.race([
    pending,
    sleep(250).then(() => "deadline exceeded"),
  ]);
  if (result === "deadline exceeded") {
    for (const socket of sockets)
      socket.emit("error", new Error("test cancelled hung connection"));
    await pending;
  }
  assert(result instanceof Error, String(result));
  assert.match(result.message, /Cannot connect.*timed out/);
});

test("runtime: a TCP refusal rejects and an exited process skips retries", async () => {
  const port = await reservePort();
  await assert.rejects(connectTcpSocket("127.0.0.1", port), {
    code: "ECONNREFUSED",
  });
  await assert.rejects(
    waitForTcpTransport("127.0.0.1", port, 100, {
      exitCode: 7,
      peekStderr: () => "injected adapter failure",
    }),
    /injected adapter failure/,
  );
});

test("runtime: a missing adapter executable rejects initialization without hanging", async (t) => {
  const ws = workspace(t),
    config = adapter(ws);
  config.resolvedCommand = join(ws.root, "missing-adapter");
  const dap = await DapClient.spawn({
    adapter: config,
    cwd: ws.root,
    socketReadyTimeoutMs: undefined,
  });
  ws.cleanup.push(() => dap.dispose());
  await assert.rejects(
    dap.initialize({ adapterID: "missing" }),
    /ENOENT|exited|closed|disposed|EPIPE|not running/,
  );
  await dap.proc.exited;
  assert.equal(dap.proc.exitCode, 1);
});

test("runtime: adapter stderr retains a bounded useful tail", async (t) => {
  const ws = workspace(t);
  const proc = spawnProcess(
    [process.execPath, "-e", 'process.stderr.write("x".repeat(70000)+"END");'],
    { cwd: ws.root, env: process.env, detached: true, stdin: "pipe" },
  );
  ws.cleanup.push(async () => {
    proc.kill();
    await proc.exited;
  });
  await proc.exited;
  assert.equal(proc.peekStderr().length, 16384);
  assert(proc.peekStderr().endsWith("END"));
});
