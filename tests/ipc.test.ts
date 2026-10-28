import assert from "node:assert/strict";
import test from "node:test";
import { createConnection, createServer } from "node:net";
import net from "node:net";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  statSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { call, serve, stateFile } from "../dist/ipc.js";
import { Broker } from "../dist/broker.js";
import { version } from "../dist/config.js";
import { reservePort } from "../dist/dap/runtime.js";
import { workspace, until, adapter, trace } from "./helpers.ts";
import type { TestContext } from "node:test";

async function running(t: TestContext) {
  const ws = workspace(t);
  await call(ws.root, "ping");
  const file = stateFile(ws.root),
    state = JSON.parse(readFileSync(file, "utf8"));
  ws.cleanup.push(async () => {
    await call(ws.root, "shutdown", {}, false);
    await until(() => !existsSync(file));
    await until(() => {
      try {
        process.kill(state.pid, 0);
        return false;
      } catch {
        return true;
      }
    });
  });
  return { ...ws, file, state };
}
async function raw(port: number, payload: string | Buffer) {
  return new Promise<any>((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let data = "";
    socket.setTimeout(2000, () =>
      socket.destroy(new Error("test RPC response timed out")),
    );
    socket.on("error", reject);
    socket.once("connect", () => socket.write(payload));
    socket.on("data", (chunk) => {
      data += String(chunk);
      const end = data.indexOf("\n");
      if (end >= 0) {
        socket.destroy();
        try {
          resolve(JSON.parse(data.slice(0, end)));
        } catch (error) {
          reject(error);
        }
      }
    });
    socket.on("end", () => {
      if (!data.includes("\n"))
        reject(new Error("test RPC connection closed without response"));
    });
  });
}

test("IPC: test startup has room for preparation and adapter startup without extending normal requests", async (t) => {
  const ws = await running(t),
    deadlines: number[] = [],
    original = net.Socket.prototype.setTimeout;
  t.mock.method(
    net.Socket.prototype,
    "setTimeout",
    function (this: net.Socket, timeout: number, callback?: () => void) {
      deadlines.push(timeout);
      return original.call(this, timeout, callback);
    },
  );
  await call(ws.root, "ping", { timeout: 20 }, false);
  const regular = deadlines.at(-1)!;
  await assert.rejects(call(ws.root, "test", { timeout: 20 }, false), /runner/);
  assert(deadlines.at(-1)! > regular * 2);
  for (const operation of ["restart", "reconnect", "profile"]) {
    await assert.rejects(
      call(
        ws.root,
        operation,
        { timeout: 20, action: "run", name: "missing" },
        false,
      ),
    );
    assert(deadlines.at(-1)! > regular * 2);
  }
});

test("IPC: shutdown closes admission while delivering every fully received concurrent reply", async (t) => {
  const ws = workspace(t),
    file = stateFile(ws.root);
  const gate = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>(),
    held = Promise.withResolvers<void>();
  const originalCall = Broker.prototype.call,
    originalServer = net.createServer;
  let shutdowns = 0,
    responses = 0;
  let server!: net.Server, firstSocket!: net.Socket, heldSocket!: net.Socket;
  t.mock.method(
    Broker.prototype,
    "call",
    async function (this: Broker, operation: string, args = {}) {
      if (operation === "shutdown") {
        shutdowns++;
        await gate.promise;
      }
      return originalCall.call(this, operation, args);
    },
  );
  t.mock.method(net, "createServer", ((...args: unknown[]) => {
    server = Reflect.apply(originalServer, net, args);
    server.on("connection", (socket) => {
      const end = socket.end;
      t.mock.method(socket, "end", function (
        this: net.Socket,
        ...args: unknown[]
      ) {
        if (args[0] === '{"ok":true,"result":{"ok":true}}\n') {
          if (++responses === 1) firstSocket = socket;
          else {
            heldSocket = socket;
            held.resolve();
            void release.promise.then(() => Reflect.apply(end, socket, args));
            return socket;
          }
        }
        return Reflect.apply(end, socket, args);
      } as typeof socket.end);
    });
    return server;
  }) as typeof net.createServer);
  syncBuiltinESMExports();
  const serving = serve(ws.root, file);
  const pending: Promise<{ result?: any; error?: unknown }>[] = [];
  try {
    await until(() => existsSync(file));
    for (let index = 0; index < 2; index++)
      pending.push(
        call(ws.root, "shutdown", {}, false).then(
          (result) => ({ result }),
          (error) => ({ error }),
        ),
      );
    await until(() => shutdowns === 2);
    gate.resolve();
    await held.promise;
    assert.equal(
      server.listening,
      false,
      "stop accepting new requests before any shutdown reply finishes",
    );
    assert.equal((await Promise.race(pending)).result?.ok, true);
    await until(() => firstSocket.destroyed);
    assert.equal(
      heldSocket.destroyed,
      false,
      "the first reply must not cut off a concurrent reply",
    );
    release.resolve();
    for (const reply of await Promise.all(pending))
      assert.equal(reply.result?.ok, true, String(reply.error));
    await serving;
  } finally {
    gate.resolve();
    release.resolve();
    await Promise.all(pending);
    await serving;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

for (const mode of ["spawn error", "early exit", "startup timeout"])
  test(`IPC: ${mode} reports its cause and releases the startup lock`, async (t) => {
    const ws = workspace(t),
      fake = Object.assign(new EventEmitter(), {
        exitCode: null as number | null,
        unref() {},
        kill: t.mock.fn(() => true),
      });
    // The observer keeps the old implementation's missing error handler testable.
    fake.on("error", () => {});
    const now = Date.now;
    let offset = 0;
    t.mock.method(Date, "now", () => now() + offset);
    t.mock.method(childProcess, "spawn", (() => {
      queueMicrotask(() => {
        offset = 11000;
        if (mode === "spawn error")
          fake.emit("error", new Error("injected EAGAIN"));
        else if (mode === "early exit") {
          fake.exitCode = 7;
          fake.emit("exit", 7, null);
        }
      });
      return fake;
    }) as unknown as typeof childProcess.spawn);
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    await assert.rejects(
      call(ws.root, "ping"),
      mode === "spawn error"
        ? /injected EAGAIN/
        : mode === "early exit"
          ? /exited.*7/i
          : /did not start/,
    );
    if (mode === "startup timeout") assert.equal(fake.kill.mock.callCount(), 1);
    assert.equal(existsSync(stateFile(ws.root) + ".lock"), false);
  });

for (const mode of ["directory creation", "state publication"])
  test(`IPC: ${mode} failure closes the listener and removes temporary state`, async (t) => {
    const ws = workspace(t),
      servers: net.Server[] = [],
      original = net.createServer;
    const directory = join(ws.root, "blocked");
    if (mode === "directory creation") writeFileSync(directory, "keep");
    else mkdirSync(join(directory, "broker.json"), { recursive: true });
    const file = join(directory, "broker.json");
    t.mock.method(net, "createServer", ((...args: unknown[]) => {
      const server = Reflect.apply(original, net, args) as net.Server;
      servers.push(server);
      return server;
    }) as typeof net.createServer);
    syncBuiltinESMExports();
    t.after(async () => {
      for (const server of servers)
        if (server.listening)
          await new Promise<void>((resolve) => server.close(() => resolve()));
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    await assert.rejects(
      serve(ws.root, file),
      /EISDIR|ENOTDIR|EEXIST|EPERM|ENOTEMPTY/,
    );
    assert(
      servers.every((server) => !server.listening),
      "startup failure must close the listening socket",
    );
    assert.equal(existsSync(file + `.${process.pid}.tmp`), false);
    if (mode === "directory creation")
      assert.equal(readFileSync(directory, "utf8"), "keep");
  });

test("IPC: workspaces share configuration without sharing brokers or sessions", async (t) => {
  const ws = workspace(t),
    roots = [join(ws.root, "a"), join(ws.root, "b")];
  for (const root of roots) mkdirSync(root);
  ws.cleanup.push(async () => {
    for (const root of roots) await call(root, "shutdown", {}, false);
    await until(() => roots.every((root) => !existsSync(stateFile(root))));
  });
  await Promise.all(roots.map((root) => call(root, "ping")));
  const states = roots.map((root) =>
    JSON.parse(readFileSync(stateFile(root), "utf8")),
  );
  assert.notEqual(states[0].pid, states[1].pid);
  assert.notEqual(states[0].token, states[1].token);
  writeFileSync(
    join(ws.home, "dap.json"),
    JSON.stringify({ adapters: { instrumented: adapter(ws) } }),
  );
  await call(roots[0], "launch", {
    adapter: "instrumented",
    program: process.execPath,
  });
  assert.equal((await call(roots[0], "sessions")).length, 1);
  assert.deepEqual(await call(roots[1], "sessions"), []);
  await call(roots[0], "shutdown");
  assert.equal((await call(roots[1], "ping")).ok, true);
  assert.equal(
    JSON.parse(readFileSync(stateFile(roots[1]), "utf8")).pid,
    states[1].pid,
  );
});

test("IPC: read-only status does not start a broker", async (t) => {
  const ws = workspace(t);
  assert.equal(await call(ws.root, "sessions", {}, false), undefined);
  assert.equal(existsSync(stateFile(ws.root)), false);
});

test("IPC: malformed state files remain read-only and explicit startup recovers", async (t) => {
  const ws = workspace(t),
    file = stateFile(ws.root);
  mkdirSync(dirname(file), { recursive: true });
  const token = "a".repeat(64);
  for (const state of [
    null,
    [],
    1,
    {},
    { port: "123", token },
    { port: 0, token },
    { port: 65536, token },
    { port: 123, token: [] },
  ]) {
    const text = JSON.stringify(state);
    writeFileSync(file, text);
    assert.equal(await call(ws.root, "sessions", {}, false), undefined);
    assert.equal(readFileSync(file, "utf8"), text);
  }
  ws.cleanup.push(async () => {
    await call(ws.root, "shutdown", {}, false);
    await until(() => !existsSync(file));
  });
  assert.equal((await call(ws.root, "ping")).ok, true);
});

test("IPC: SIGTERM closes active adapters, partial connections and broker state", async (t) => {
  const ws = await running(t);
  writeFileSync(
    join(ws.home, "dap.json"),
    JSON.stringify({ adapters: { instrumented: adapter(ws) } }),
  );
  await call(ws.root, "launch", {
    adapter: "instrumented",
    program: process.execPath,
    timeout: 1,
  });
  const socket = createConnection({ host: "127.0.0.1", port: ws.state.port });
  socket.on("error", () => {});
  ws.cleanup.push(() => {
    socket.destroy();
  });
  await new Promise<void>((resolve) => socket.once("connect", resolve));
  socket.write("{unfinished");
  const closed = new Promise<void>((resolve) =>
    socket.once("close", () => resolve()),
  );
  process.kill(ws.state.pid, "SIGTERM");
  await closed;
  await until(() => !existsSync(ws.file));
  assert(
    trace(ws).some((message) =>
      ["terminate", "disconnect"].includes(message.command),
    ),
  );
});

test("IPC: concurrent startup shares one broker with private state and clean shutdown", async (t) => {
  const ws = workspace(t),
    file = stateFile(ws.root);
  ws.cleanup.push(async () => {
    await call(ws.root, "shutdown", {}, false);
    await until(() => !existsSync(file));
  });
  const replies = await Promise.all(
    Array.from({ length: 8 }, () => call(ws.root, "ping")),
  );
  assert(replies.every((reply) => reply.ok && reply.version === version));
  const state = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(state.token.length, 64);
  assert.equal(state.host, "127.0.0.1");
  if (process.platform !== "win32") {
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(dirname(file)).mode & 0o777, 0o700);
  }
  assert.equal(existsSync(file + ".lock"), false);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).pid, state.pid);
});

test("IPC: rejects wrong tokens, malformed JSON and invalid argument shapes without dying", async (t) => {
  const ws = await running(t),
    { token, port, pid } = ws.state;
  for (const supplied of ["", "wrong", "0".repeat(64), "🙂".repeat(64)]) {
    const result = await raw(
      port,
      JSON.stringify({
        token: supplied,
        operation: "shutdown",
        arguments: {},
      }) + "\n",
    );
    assert.equal(result.ok, false);
    assert.match(result.error.message, /token/);
  }
  assert.equal((await raw(port, "{broken\n")).ok, false);
  for (const args of [null, [], "text", 42]) {
    const result = await raw(
      port,
      JSON.stringify({ token, operation: "ping", arguments: args }) + "\n",
    );
    assert.equal(result.ok, false);
    assert.match(result.error.message, /arguments must be an object/);
  }
  assert.equal((await call(ws.root, "ping")).ok, true);
  assert.equal(JSON.parse(readFileSync(ws.file, "utf8")).pid, pid);
});

test("IPC: oversized requests are rejected before JSON parsing", async (t) => {
  const ws = await running(t);
  const result = await raw(
    ws.state.port,
    Buffer.alloc(16 * 1024 * 1024 + 1, 65),
  );
  assert.equal(result.ok, false);
  assert.match(result.error.message, /16 MiB/);
  assert.equal((await call(ws.root, "ping")).ok, true);
});

test("IPC: application errors never restart a healthy broker", async (t) => {
  const ws = await running(t);
  await assert.rejects(
    call(ws.root, "request", { method: "threads", arguments: {} }),
    { name: "BrokerError" },
  );
  assert.equal((await call(ws.root, "ping")).ok, true);
  assert.equal(JSON.parse(readFileSync(ws.file, "utf8")).pid, ws.state.pid);
});

test("IPC: shutdown cancels an initializing adapter and closes its broker process", async (t) => {
  const ws = await running(t);
  const owned = new Set<number>([ws.state.pid]);
  ws.cleanup.push(() => {
    for (const pid of owned) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    rmSync(ws.file, { force: true });
  });
  writeFileSync(
    join(ws.home, "dap.json"),
    JSON.stringify({
      adapters: { instrumented: adapter(ws, { initializeDelay: 500 }) },
    }),
  );
  const started = call(ws.root, "launch", {
    adapter: "instrumented",
    program: process.execPath,
    timeout: 1,
  }).then(
    () => undefined,
    (error) => error,
  );
  try {
    await until(() =>
      trace(ws).some((message) => message.command === "initialize"),
    );
    for (const message of trace(ws)) if (message.pid) owned.add(message.pid);
    assert.equal((await call(ws.root, "shutdown")).ok, true);
    const result = await started;
    assert(result instanceof Error);
    assert.match(
      result.message,
      /cancelled|not running|disposed|closed|exited/,
    );
    assert.equal(
      trace(ws).some((message) => message.command === "launch"),
      false,
    );
    await until(() => !existsSync(ws.file));
    for (const pid of owned)
      await until(() => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      });
  } finally {
    await started;
  }
});

test("IPC: stale state is read-only until startup is requested", async (t) => {
  const ws = workspace(t),
    file = stateFile(ws.root),
    port = await reservePort();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ pid: -1, port, token: "stale" }));
  assert.equal(await call(ws.root, "sessions", {}, false), undefined);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).token, "stale");
  ws.cleanup.push(async () => {
    await call(ws.root, "shutdown", {}, false);
    await until(() => !existsSync(file));
  });
  assert.equal((await call(ws.root, "ping")).ok, true);
  assert.notEqual(JSON.parse(readFileSync(file, "utf8")).token, "stale");
});

for (const [name, payload, error, code] of [
  ["EOF", "{}", /closed before/, undefined],
  [
    "null envelope",
    "null\n",
    /Invalid local broker response envelope/,
    "IPC_INVALID_RESPONSE",
  ],
  [
    "array envelope",
    "[]\n",
    /Invalid local broker response envelope/,
    "IPC_INVALID_RESPONSE",
  ],
  [
    "truthy success string",
    '{"ok":"false","result":"corrupted success"}\n',
    /Invalid local broker response envelope/,
    "IPC_INVALID_RESPONSE",
  ],
  [
    "numeric success flag",
    '{"ok":1,"result":"corrupted success"}\n',
    /Invalid local broker response envelope/,
    "IPC_INVALID_RESPONSE",
  ],
  [
    "missing success flag",
    '{"result":"corrupted success"}\n',
    /Invalid local broker response envelope/,
    "IPC_INVALID_RESPONSE",
  ],
  ["bad JSON", "{broken\n", /JSON|Unexpected|property name/, undefined],
  [
    "malformed error",
    '{"ok":false,"error":"legacy"}\n',
    /Invalid local broker error response/,
    "IPC_INVALID_RESPONSE",
  ],
  [
    "application ENOENT",
    '{"ok":false,"error":{"code":"ENOENT","message":"adapter missing","nextCommand":null}}\n',
    /adapter missing/,
    "ENOENT",
  ],
  [
    "application ECONNREFUSED",
    '{"ok":false,"error":{"code":"ECONNREFUSED","message":"adapter refused","nextCommand":null}}\n',
    /adapter refused/,
    "ECONNREFUSED",
  ],
  [
    "oversized response",
    "x".repeat(16 * 1024 * 1024 + 1) + "\n",
    /16 MiB/,
    undefined,
  ],
] as const)
  test(`IPC: ${name} responses reject without spawning a replacement`, async (t) => {
    const ws = workspace(t);
    let replies = 0;
    const server = createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () =>
        socket.end(
          ++replies % 2 ? payload : '{"ok":true,"result":{"healthy":true}}\n',
        ),
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    ws.cleanup.push(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    );
    const file = stateFile(ws.root);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        port: (server.address() as { port: number }).port,
        token: "test",
      }),
    );
    for (const start of [false, true]) {
      await assert.rejects(call(ws.root, "ping", {}, start), {
        message: error,
        ...(code ? { code } : {}),
      });
      assert.deepEqual(await call(ws.root, "ping", {}, start), {
        healthy: true,
      });
    }
    assert.equal(JSON.parse(readFileSync(file, "utf8")).token, "test");
    assert.equal(existsSync(file + ".lock"), false);
  });
