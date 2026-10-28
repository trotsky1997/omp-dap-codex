import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve, join } from "node:path";
import { DapClient } from "../dist/dap/client.js";
import { spawnProcess } from "../dist/dap/runtime.js";
import { waitForTcpServerListening } from "../dist/dap/client.js";
import type { AdapterProcess } from "../src/dap/runtime.js";
import { adapter, client, trace, until, workspace } from "./helpers.ts";

for (const [label, payload, expected] of [
  [
    "formatted detail and short code",
    {
      message: "attachFailed",
      body: {
        error: {
          id: 3,
          format: "Cannot attach to {pid}: {reason}",
          variables: { pid: "123", reason: "permission denied" },
        },
      },
    },
    "attachFailed: Cannot attach to 123: permission denied",
  ],
  [
    "detail without a short code",
    {
      body: {
        error: {
          id: 3,
          format: "Target {pid} has exited",
          variables: { pid: "123" },
        },
      },
    },
    "DAP request failDetails failed: Target 123 has exited",
  ],
  [
    "malformed variables and inherited keys",
    {
      body: {
        error: {
          id: 3,
          format: "Unavailable {reason} {constructor} {toString}",
          variables: { reason: {} },
        },
      },
    },
    "DAP request failDetails failed: Unavailable {reason} {constructor} {toString}",
  ],
  [
    "malformed detail fallback",
    { message: "original error", body: { error: { format: {} } } },
    "original error",
  ],
] as const)
  test(`client: structured errors preserve ${label} and leave the reader usable`, async (t) => {
    const { dap } = await client(t);
    await assert.rejects(dap.sendRequest("failDetails", payload), (error) => {
      assert(error instanceof Error);
      assert.equal(error.message, expected);
      return true;
    });
    assert.deepEqual(await dap.sendRequest("echo", { alive: true }), {
      alive: true,
    });
  });

for (const [label, override] of [
  ["wrong command", { command: "different-command" }],
  ["non-boolean success", { success: "true" }],
  ["negative sequence", { seq: -1 }],
  ["unsafe sequence", { seq: Number.MAX_SAFE_INTEGER + 1 }],
  ["missing request ID", { request_seq: null }],
  ["invalid error message", { message: {} }],
] as const)
  test(`client: ignores a response with ${label} before accepting the matching response`, async (t) => {
    t.mock.method(console, "error", () => {});
    const { dap } = await client(t);
    assert.deepEqual(
      await dap.sendRequest("spoof", override, undefined, 1000),
      { accepted: true },
    );
    assert.deepEqual(await dap.sendRequest("echo", { alive: true }), {
      alive: true,
    });
  });

test("client: malformed envelopes never invoke handlers or produce reverse replies", async (t) => {
  t.mock.method(console, "error", () => {});
  const ws = await client(t);
  const handler = t.mock.fn();
  ws.dap.onAnyEvent(handler);
  ws.dap.onReverseRequest("injected", handler);
  assert.deepEqual(
    await ws.dap.sendRequest("inject", {
      messages: [
        null,
        [],
        1,
        { seq: 0, type: "mystery", command: "injected" },
        { seq: "bad", type: "request", command: "injected" },
        { seq: 1, type: "request", command: 7 },
        { seq: 1, type: "event", event: 42 },
        { seq: 1, type: "event", event: "" },
      ],
    }),
    { accepted: true },
  );
  await ws.dap.sendRequest("echo", { drained: true });
  assert.equal(handler.mock.callCount(), 0);
  assert.equal(
    trace(ws).filter((message) => message.type === "response").length,
    0,
  );
});

function isolatedClient(
  t: TestContext,
  stdin?: { write(): number | Promise<number>; flush(): undefined },
) {
  const ws = workspace(t),
    exited = Promise.withResolvers<void>();
  const kill = t.mock.fn(() => {});
  const proc = {
    exitCode: null,
    exited: exited.promise,
    stdout: new ReadableStream<Uint8Array>(),
    stdin: stdin || { write: () => 0, flush: () => undefined },
    peekStderr: () => "",
    kill,
  } as unknown as AdapterProcess;
  const dap = new DapClient(adapter(ws), ws.root, proc);
  ws.cleanup.push(async () => {
    exited.resolve();
    await dap.dispose();
  });
  return { dap, exited, kill };
}

test("client: concurrent dispose callers all wait for actual adapter exit", async (t) => {
  const { dap, exited, kill } = isolatedClient(t);
  const first = dap.dispose(),
    second = dap.dispose();
  let completed = false;
  second.then(() => {
    completed = true;
  });
  await Promise.resolve();
  assert.equal(completed, false);
  assert.strictEqual(first, second);
  assert.equal(kill.mock.callCount(), 1);
  exited.resolve();
  await Promise.all([first, second]);
});

test("client: dispose cancels a wedged write guard before process exit", async (t) => {
  const { dap, exited } = isolatedClient(t, {
    write: () => new Promise<number>(() => {}),
    flush: () => undefined,
  });
  const originalSet = globalThis.setTimeout,
    originalClear = globalThis.clearTimeout;
  const guards: ReturnType<typeof setTimeout>[] = [],
    cleared = new Set<unknown>();
  t.mock.method(
    globalThis,
    "setTimeout",
    (...args: Parameters<typeof setTimeout>) => {
      const timer = originalSet(...args);
      if (args[1] === 30000) guards.push(timer);
      return timer;
    },
  );
  t.mock.method(
    globalThis,
    "clearTimeout",
    (timer: Parameters<typeof clearTimeout>[0]) => {
      cleared.add(timer);
      originalClear(timer);
    },
  );
  const pending = assert.rejects(
    dap.sendRequest("hold", {}, undefined, 1000),
    /disposed/,
  );
  const disposed = dap.dispose();
  await pending;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(guards.length, 1);
  assert(
    guards.every((timer) => cleared.has(timer)),
    "write guard must be cancelled before adapter exit",
  );
  exited.resolve();
  await disposed;
});

for (const mode of [
  "synchronous write",
  "asynchronous write",
  "synchronous flush",
])
  test(`client: ${mode} failure preserves its cause for all pending work`, async (t) => {
    let writes = 0;
    const failure = new Error("injected transport failure");
    const { dap, exited, kill } = isolatedClient(t, {
      write: () => {
        if (++writes === 1) return 0;
        if (mode === "synchronous write") throw failure;
        return Promise.reject(
          mode === "synchronous flush"
            ? new Error("late write rejection")
            : failure,
        );
      },
      flush: () => {
        if (writes > 1 && mode === "synchronous flush") throw failure;
        return undefined;
      },
    });
    const held = assert.rejects(
      dap.sendRequest("hold"),
      /injected transport failure/,
    );
    const event = assert.rejects(
      dap.waitForEvent("never"),
      /injected transport failure/,
    );
    const triggered = assert.rejects(
      dap.sendRequest("trigger"),
      /injected transport failure/,
    );
    await Promise.all([held, event, triggered]);
    assert.equal(kill.mock.callCount(), 1);
    exited.resolve();
    await dap.dispose();
  });

test("client: invalid outgoing JSON rejects locally without breaking the transport", async (t) => {
  const { dap } = await client(t);
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  for (const value of [
    circular,
    { value: 1n },
    { value: "x".repeat(16777216) },
  ])
    await assert.rejects(
      dap.sendRequest("echo", value),
      /circular|BigInt|16 MiB/,
    );
  assert.deepEqual(await dap.sendRequest("echo", { alive: true }), {
    alive: true,
  });
});

test("client: a throwing event predicate rejects its waiter without blocking later events", async (t) => {
  t.mock.method(console, "error", () => {});
  const { dap } = await client(t);
  const predicate = t.mock.fn(() => {
    throw new Error("injected predicate failure");
  });
  const pending = assert.rejects(
    dap.waitForEvent("inspect", predicate, undefined, 50),
    /injected predicate failure/,
  );
  await dap.sendRequest("emit", { events: [{ event: "inspect", body: {} }] });
  await pending;
  await dap.sendRequest("emit", { events: [{ event: "inspect", body: {} }] });
  assert.equal(predicate.mock.callCount(), 1);
  assert.deepEqual(await dap.sendRequest("echo", { alive: true }), {
    alive: true,
  });
});

test("runtime: repeated kill schedules only one forced-kill timer", async (t) => {
  const ws = workspace(t);
  const proc = spawnProcess(
    [process.execPath, "-e", "setInterval(()=>{},1000)"],
    { cwd: ws.root, env: process.env, detached: true, stdin: "pipe" },
  );
  ws.cleanup.push(async () => {
    proc.kill();
    await proc.exited;
  });
  const original = globalThis.setTimeout;
  const timers: unknown[] = [];
  const mocked = t.mock.method(
    globalThis,
    "setTimeout",
    (...args: Parameters<typeof setTimeout>) => {
      const timer = original(...args);
      if (args[1] === 2000) timers.push(timer);
      return timer;
    },
  );
  proc.kill();
  proc.kill();
  mocked.mock.restore();
  await proc.exited;
  for (const timer of timers)
    clearTimeout(timer as ReturnType<typeof setTimeout>);
  assert.equal(timers.length, 1);
});

test(
  "runtime: SIGKILL stops an adapter and child that both ignore SIGTERM",
  { skip: process.platform === "win32" },
  async (t) => {
    const ws = workspace(t),
      pidFile = join(ws.root, "child.pid");
    const childScript =
      'process.on("SIGTERM",()=>{}); process.stdout.write("ready"); setInterval(()=>{},1000);';
    const script = `process.on('SIGTERM',()=>{}); const child=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(childScript)}],{stdio:['ignore','pipe','ignore']}); child.stdout.once('data',()=>{require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(child.pid)); process.stdout.write('listening 34567\\n');});`;
    const proc = spawnProcess([process.execPath, "-e", script], {
      cwd: ws.root,
      env: process.env,
      detached: true,
      stdin: "pipe",
    });
    ws.cleanup.push(async () => {
      proc.kill();
      await proc.exited;
    });
    await waitForTcpServerListening(proc, 34567, 1000);
    const childPid = Number(readFileSync(pidFile, "utf8"));
    ws.cleanup.push(() => {
      try {
        process.kill(childPid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    });
    const original = process.kill.bind(process),
      signals: (NodeJS.Signals | number | undefined)[] = [];
    t.mock.method(
      process,
      "kill",
      (pid: number, signal?: NodeJS.Signals | number) => {
        if (pid === -proc.pid!) signals.push(signal);
        return original(pid, signal);
      },
    );
    proc.kill();
    await proc.exited;
    assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
    await until(() => {
      try {
        return execFileSync("ps", ["-p", String(childPid), "-o", "stat="], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        })
          .trim()
          .startsWith("Z");
      } catch (error) {
        if ((error as { status?: number }).status === 1) return true;
        throw error;
      }
    });
  },
);

test("client: fragmented UTF-8 and out-of-order replies match request IDs", async (t) => {
  const ws = await client(t, { fragment: 13 });
  const order: string[] = [];
  const slow = ws.dap
    .sendRequest("echo", { text: "中文🙂", delay: 100 })
    .then((body) => {
      order.push("slow");
      return body;
    });
  const fast = ws.dap.sendRequest("echo", { text: "fast" }).then((body) => {
    order.push("fast");
    return body;
  });
  assert.deepEqual(await fast, { text: "fast" });
  assert.deepEqual(await slow, { text: "中文🙂", delay: 100 });
  assert.deepEqual(order, ["fast", "slow"]);
});

test("client: request timeout and late reply leave the connection usable", async (t) => {
  const { dap } = await client(t);
  await assert.rejects(
    dap.sendRequest("echo", { delay: 60 }, undefined, 10),
    (error) => {
      assert(error instanceof Error);
      assert.match(error.message, /timed out/);
      assert.equal(
        (error as NodeJS.ErrnoException).code,
        "DAP_REQUEST_TIMEOUT",
      );
      return true;
    },
  );
  assert.deepEqual(
    await dap.sendRequest("echo", { delay: 80, marker: "next" }),
    { delay: 80, marker: "next" },
  );
});

test("client: asynchronous event handlers can query the adapter without blocking its reader", async (t) => {
  const { dap } = await client(t),
    completed = Promise.withResolvers<unknown>();
  dap.onEvent("inspect", () =>
    dap
      .sendRequest("echo", { inspected: true }, undefined, 200)
      .then(completed.resolve, completed.reject),
  );
  const completion = assert.doesNotReject(completed.promise);
  await dap.sendRequest("emit", { events: [{ event: "inspect", body: {} }] });
  await completion;
  assert.deepEqual(await completed.promise, { inspected: true });
});

test("client: sync and async handler failures leave later subscribers and requests usable", async (t) => {
  const diagnostics: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) =>
    diagnostics.push(args),
  );
  const { dap } = await client(t),
    observed: string[] = [];
  dap.onEvent("inspect", () => {
    throw new Error("sync failure");
  });
  dap.onEvent("inspect", async () => {
    throw new Error("async failure");
  });
  dap.onEvent("inspect", () => {
    observed.push("later");
  });
  await dap.sendRequest("emit", { events: [{ event: "inspect", body: {} }] });
  await until(() => diagnostics.length === 2);
  assert.deepEqual(observed, ["later"]);
  assert(diagnostics.every((item) => item[0] === "DAP event handler failed"));
  assert.deepEqual(await dap.sendRequest("echo", { alive: true }), {
    alive: true,
  });
});

test("client: abort before and during requests/events removes waiters", async (t) => {
  const { dap } = await client(t),
    before = AbortSignal.abort(new Error("already cancelled"));
  await assert.rejects(
    dap.sendRequest("hold", {}, before),
    /already cancelled/,
  );
  await assert.rejects(
    dap.waitForEvent("stopped", undefined, before),
    /already cancelled/,
  );
  const abort = new AbortController();
  const requests = [
    assert.rejects(dap.sendRequest("hold", {}, abort.signal), /cancel now/),
    assert.rejects(
      dap.waitForEvent("stopped", undefined, abort.signal),
      /cancel now/,
    ),
  ];
  abort.abort(new Error("cancel now"));
  await Promise.all(requests);
  assert.deepEqual(await dap.sendRequest("echo", { alive: true }), {
    alive: true,
  });
});

test("client: clean EOF rejects in-flight requests and event waiters", async (t) => {
  const { dap } = await client(t);
  const pending = [
    assert.rejects(dap.sendRequest("hold"), /closed|exited/),
    assert.rejects(dap.waitForEvent("never"), /closed|exited/),
  ];
  await dap.sendRequest("close");
  await Promise.all(pending);
  assert.equal(dap.isAlive(), false);
});

test("client: requests and waits started after EOF fail immediately", async (t) => {
  const { dap } = await client(t);
  await dap.sendRequest("close");
  await until(() => !dap.isAlive());
  await assert.rejects(
    dap.waitForEvent("never", undefined, undefined, 30),
    /closed|not running|disposed/,
  );
  await assert.rejects(
    dap.sendRequest("hold", {}, undefined, 30),
    /closed|not running|disposed/,
  );
});

test("client: dispose wakes existing event waiters", async (t) => {
  const ws = workspace(t),
    exited = Promise.withResolvers<void>();
  const proc = {
    exitCode: null,
    exited: exited.promise,
    stdout: new ReadableStream<Uint8Array>(),
    stdin: { write: () => 0, flush: () => undefined },
    peekStderr: () => "",
    kill: () => exited.resolve(),
  } as unknown as AdapterProcess;
  const dap = new DapClient(adapter(ws), ws.root, proc);
  const pending = assert.rejects(
    dap.waitForEvent("never", undefined, undefined, 30),
    /disposed/,
  );
  await dap.dispose();
  await pending;
});

test("client: a blocked stdin cannot prevent request timeout", async (t) => {
  const ws = workspace(t),
    exited = Promise.withResolvers<void>();
  const proc = {
    exitCode: null,
    exited: exited.promise,
    stdout: new ReadableStream<Uint8Array>(),
    stdin: {
      write: () => new Promise<number>(() => {}),
      flush: () => undefined,
    },
    peekStderr: () => "",
    kill: () => exited.resolve(),
  } as unknown as AdapterProcess;
  const dap = new DapClient(adapter(ws), ws.root, proc);
  ws.cleanup.push(() => dap.dispose());
  await assert.rejects(
    dap.sendRequest("hold", {}, undefined, 20),
    /timed out after 20ms/,
  );
});

test("client: malformed JSON is recoverable; invalid framing closes the transport", async (t) => {
  const diagnostics: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) =>
    diagnostics.push(args),
  );
  const { dap } = await client(t);
  assert.deepEqual(await dap.sendRequest("malformed"), { recovered: true });
  await assert.rejects(dap.sendRequest("badFrame"), /Content-Length|closed/);
  assert.equal(dap.isAlive(), false);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0][0], "DAP message handling failed");
});

for (const tcp of [false, true])
  test(`client: invalid UTF-8 closes ${tcp ? "TCP" : "stdio"}, rejects all pending work and disposes the adapter`, async (t) => {
    const ws = await client(t, { tcp, fragment: 7 });
    const observed = t.mock.fn();
    ws.dap.onEvent("corrupt", observed);
    const event = assert.rejects(
      ws.dap.waitForEvent("never", undefined, undefined, 2000),
      /UTF-8/,
    );
    const held = assert.rejects(
      ws.dap.sendRequest("hold", {}, undefined, 2000),
      /UTF-8/,
    );
    const triggered = assert.rejects(
      ws.dap.sendRequest("badUtf8", {}, undefined, 2000),
      /UTF-8/,
    );
    await Promise.all([event, held, triggered]);
    assert.equal(observed.mock.callCount(), 0);
    assert.equal(ws.dap.isAlive(), false);
    await until(() => ws.dap.proc.exitCode !== null);
  });

test("client: spawned TCP adapter handles fragments and disconnects pending calls", async (t) => {
  const { dap } = await client(t, { tcp: true, fragment: 17 });
  assert(Number.isInteger(dap.port));
  assert.deepEqual(await dap.sendRequest("echo", { text: "TCP 中文🙂" }), {
    text: "TCP 中文🙂",
  });
  const pending = [
    assert.rejects(dap.sendRequest("hold"), /closed|exited/),
    assert.rejects(dap.waitForEvent("never"), /closed|exited/),
  ];
  await dap.sendRequest("close");
  await Promise.all(pending);
  assert.equal(dap.isAlive(), false);
});

test(
  "client: TCP startup failure waits for an adapter that ignores SIGTERM to exit",
  { skip: process.platform === "win32" },
  async (t) => {
    const ws = workspace(t);
    ws.cleanup.push(async () => {
      const pid = trace(ws).find((message) => message.stage === "startup")?.pid;
      if (!pid) return;
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
      await until(() => {
        try {
          process.kill(pid, 0);
          return false;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
          throw error;
        }
      });
    });
    await assert.rejects(
      DapClient.spawn({
        adapter: adapter(ws, { tcp: true, quietStartup: true }),
        cwd: ws.root,
        socketReadyTimeoutMs: 500,
      }),
      /Cannot connect|connect.*timed out/i,
    );
    const pid = trace(ws).find((message) => message.stage === "startup")?.pid;
    assert(Number.isInteger(pid), "fault-injected adapter started");
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  },
);

test("client: reverse requests report success, handler failure and unsupported methods", async (t) => {
  const ws = await client(t);
  ws.dap.onReverseRequest("supported", (args: unknown) => ({ received: args }));
  const success: any = await ws.dap.sendRequest("reverse", {
    command: "supported",
    arguments: { value: 7 },
  });
  assert.equal(success.success, true);
  assert.deepEqual(success.body, { received: { value: 7 } });
  ws.dap.onReverseRequest("broken", () => {
    throw new Error("injected handler failure");
  });
  const failure: any = await ws.dap.sendRequest("reverse", {
    command: "broken",
  });
  assert.equal(failure.success, false);
  assert.match(failure.message, /injected handler failure/);
  const unsupported: any = await ws.dap.sendRequest("reverse");
  assert.equal(unsupported.success, false);
  assert.match(unsupported.message, /Unsupported DAP request/);
  assert.equal(
    trace(ws).filter((message) => message.type === "response").length,
    3,
  );
});

test("client: adapter exit rejects waiters and preserves stderr", async (t) => {
  const { dap } = await client(t);
  const pending = assert.rejects(dap.waitForEvent("never"), /closed|exited/);
  await assert.rejects(dap.sendRequest("exit"), /closed|exited/);
  await pending;
  await dap.proc.exited;
  assert.match(dap.proc.peekStderr(), /injected adapter exit/);
});

test("client: TCP readiness cancels the losing 10-second timer", async () => {
  const module = pathToFileURL(resolve("dist/dap/client.js")).href;
  await promisify(execFile)(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import {waitForTcpServerListening} from ${JSON.stringify(module)}; await waitForTcpServerListening({exitCode:null,stdout:new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('listening 56789'));}})},56789,10000);`,
    ],
    { timeout: 2000 },
  );
});
