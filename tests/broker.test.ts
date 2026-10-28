import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DapClient } from "../dist/dap/client.js";
import { setup } from "../dist/config.js";
import { adapter, broker, trace, until } from "./helpers.ts";
import type { Json } from "../src/dap/types.js";

test("snapshot: one stopped revision returns bounded locals and expandable handles without execution", async (t) => {
  const ws = broker(t, {
    variables: Array.from({ length: 25 }, (_, i) => ({
      name: `v${i}`,
      value: "x".repeat(700),
      variablesReference: i + 50,
    })),
  });
  await ws.launch();
  await ws.stop((await ws.request("continue")).afterCursor);
  const before = trace(ws).length;
  const snapshot = await ws.dap.call("snapshot", { timeout: 1 });
  assert.equal(snapshot.body.stop.reason, "breakpoint");
  assert.equal(snapshot.body.frameId, 10);
  assert.equal(snapshot.body.locals.variables.length, 20);
  assert.equal(snapshot.body.locals.variables[0].valueLength, 700);
  assert.equal(snapshot.body.locals.variables[0].variablesReference, 50);
  assert.equal(snapshot.body.locals.preview.total, 25);
  assert.deepEqual(
    trace(ws)
      .slice(before)
      .map((m) => m.command),
    ["stackTrace", "scopes", "variables"],
  );
  assert.equal(
    (await ws.dap.call("snapshot", { timeout: 1, raw: true, limit: 1 })).body
      .stopId,
    snapshot.body.stopId,
  );
});

test("snapshot: running targets fail before inspection; a changed stop cannot return mixed references", async (t) => {
  const ws = broker(t, {
    noStartupStop: true,
    noControlEvents: true,
    eventsBeforeReplyOnce: {
      scopes: [
        { event: "continued", body: { threadId: 7 } },
        { event: "stopped", body: { reason: "breakpoint", threadId: 7 } },
      ],
    },
  });
  await ws.launch({ launchArguments: { stopOnEntry: false } });
  await ws.request("continue");
  const before = trace(ws).length;
  await assert.rejects(
    ws.dap.call("snapshot", { timeout: 1 }),
    (e: any) => e.code === "NOT_STOPPED",
  );
  assert.equal(trace(ws).length, before);
  await ws.stop((await ws.request("pause")).afterCursor);
  await assert.rejects(
    ws.dap.call("snapshot", { timeout: 1 }),
    (e: any) => e.code === "SNAPSHOT_CHANGED",
  );
  assert(!trace(ws).some((m) => m.command === "variables"));
});

test("snapshot: concurrent execution waits for the complete inspection", async (t) => {
  const ws = broker(t, { variables: [] });
  await ws.launch();
  await ws.stop((await ws.request("continue")).afterCursor);
  const before = trace(ws).length;
  await Promise.all([
    ws.dap.call("snapshot", { timeout: 1 }),
    ws.request("next"),
  ]);
  assert.deepEqual(
    trace(ws)
      .slice(before)
      .map((m) => m.command),
    ["stackTrace", "scopes", "variables", "next"],
  );
});

test("snapshot: function arguments remain visible when js-debug returns an inner block first", async (t) => {
  const ws = broker(t, {
    scopes: [
      { name: "Block: fn", presentationHint: "locals", variablesReference: 41 },
      { name: "Local: fn", presentationHint: "locals", variablesReference: 42 },
    ],
    variables: [{ name: "value", value: "Array(2)", variablesReference: 43 }],
  });
  await ws.launch();
  await ws.stop((await ws.request("continue")).afterCursor);
  const result = await ws.dap.call("snapshot", { timeout: 1 });
  assert.equal(result.body.locals.variablesReference, 42);
  assert.equal(result.body.locals.variables[0].name, "value");
  assert.equal(
    trace(ws).findLast((m) => m.command === "variables")?.arguments
      .variablesReference,
    42,
  );
  assert.equal(result.body.scopes[0].variablesReference, 41);
});

test("run-to: target hit returns a snapshot and restores conditional/log breakpoints before the next request", async (t) => {
  const file = "/tmp/target.ts";
  const ws = broker(t, {
    variables: [],
    stopBody: { hitBreakpointIds: [2] },
    stackFrames: [
      { id: 10, name: "target", line: 8, column: 1, source: { path: file } },
    ],
  });
  await ws.launch();
  await ws.stop((await ws.request("continue")).afterCursor);
  const original = {
    source: { path: file },
    breakpoints: [{ line: 2, condition: "ready", logMessage: "{ready}" }],
  };
  await ws.request("setBreakpoints", original);
  const result = await ws.dap.call("run-to", {
    source: { path: file },
    line: 8,
    timeout: 1,
    wait: 1,
  });
  assert.equal(result.body.outcome, "target");
  assert.equal(result.body.snapshot.frameId, 10);
  assert.deepEqual(
    trace(ws)
      .filter((m) => m.command === "setBreakpoints")
      .at(-1)?.arguments,
    original,
  );
  assert.deepEqual([...ws.dap.get("default").breakpoints.values()][0], [
    "setBreakpoints",
    original,
  ]);
});

for (const event of ["exited", "terminated"])
  test(`run-to: ${event} is retained and temporary breakpoints are cleared`, async (t) => {
    const ws = broker(t, {
      earlyStop: true,
      noControlEvents: true,
      eventsBeforeReplyOnce: { continue: [{ event, body: { exitCode: 3 } }] },
    });
    await ws.launch();
    await ws.request("continue");
    const result = await ws.dap.call("run-to", {
      source: { path: "/tmp/a.ts" },
      line: 8,
      timeout: 1,
      wait: 0,
    });
    assert.equal(result.body.outcome, event);
    assert.deepEqual(
      trace(ws)
        .filter((m) => m.command === "setBreakpoints")
        .at(-1)?.arguments.breakpoints,
      [],
    );
    assert.equal(ws.dap.get("default").breakpoints.size, 0);
  });

test("run-to: another exception stays paused and is returned with its own snapshot", async (t) => {
  const ws = broker(t, {
    earlyStop: true,
    stopBody: { reason: "exception", hitBreakpointIds: [] },
    variables: [],
  });
  await ws.launch();
  await ws.request("continue");
  const before = trace(ws).filter((m) => m.command === "continue").length;
  const result = await ws.dap.call("run-to", {
    source: { path: "/tmp/a.ts" },
    line: 8,
    timeout: 1,
    wait: 1,
  });
  assert.equal(result.body.outcome, "stopped");
  assert.equal(result.body.snapshot.stop.reason, "exception");
  assert.equal(
    trace(ws).filter((m) => m.command === "continue").length,
    before + 1,
  );
});

test("run-to: a bounded timeout restores breakpoints and leaves a running target running", async (t) => {
  const ws = broker(t, { noStartupStop: true, noControlEvents: true });
  await ws.launch({ launchArguments: { stopOnEntry: false } });
  await ws.request("continue");
  const before = trace(ws).filter((m) => m.command === "continue").length;
  const result = await ws.dap.call("run-to", {
    source: { path: "/tmp/a.ts" },
    line: 8,
    timeout: 1,
    wait: 0,
  });
  assert.equal(result.body.outcome, "timeout");
  assert.equal(ws.dap.get("default").state, "running");
  assert.equal(
    trace(ws).filter((m) => m.command === "continue").length,
    before,
  );
  assert.deepEqual(
    trace(ws)
      .filter((m) => m.command === "setBreakpoints")
      .at(-1)?.arguments.breakpoints,
    [],
  );
});

test("run-to: failed execution restores the original breakpoint list", async (t) => {
  const ws = broker(t, {
    earlyStop: true,
    replyErrorsOnce: { continue: "injected resume failure" },
  });
  await ws.launch();
  await ws.request("continue");
  await assert.rejects(
    ws.dap.call("run-to", {
      source: { path: "/tmp/a.ts" },
      line: 8,
      timeout: 1,
    }),
    /injected resume failure/,
  );
  assert.deepEqual(
    trace(ws)
      .filter((m) => m.command === "setBreakpoints")
      .at(-1)?.arguments.breakpoints,
    [],
  );
});

test("run-to: source metadata variants retain the latest list for the same file", async (t) => {
  const ws = broker(t, { earlyStop: true, variables: [] });
  await ws.launch();
  await ws.request("continue");
  const path = "/tmp/source.ts";
  await ws.request("setBreakpoints", {
    source: { path },
    breakpoints: [{ line: 2 }],
  });
  await ws.request("setBreakpoints", {
    source: { name: "source.ts", path },
    breakpoints: [{ line: 3 }],
  });
  const original = {
    source: { path },
    breakpoints: [{ line: 4, condition: "ready" }],
  };
  await ws.request("setBreakpoints", original);
  await ws.dap.call("run-to", {
    source: { path },
    line: 8,
    timeout: 1,
    wait: 1,
  });
  assert.equal(ws.dap.get("default").breakpoints.size, 1);
  assert.deepEqual(
    trace(ws)
      .filter((m) => m.command === "setBreakpoints")
      .at(-1)?.arguments,
    original,
  );
});

test("run-to: restore failures preserve the requested original list and an executable recovery command", async (t) => {
  const ws = broker(t, {
    earlyStop: true,
    failBreakpointCall: 2,
    variables: [],
  });
  await ws.launch();
  await ws.request("continue");
  await assert.rejects(
    ws.dap.call("run-to", {
      source: { path: "/tmp/quoted ' source.ts" },
      line: 8,
      timeout: 1,
    }),
    (e: any) => {
      assert.equal(e.code, "BREAKPOINT_RESTORE_FAILED");
      assert(e.nextCommand.includes("--apply --json"));
      assert.deepEqual(e.data.original.breakpoints, []);
      return true;
    },
  );
});

test("snapshot: malformed adapter lists fail without returning an empty successful scene", async (t) => {
  const ws = broker(t, {
    earlyStop: true,
    replyBodiesOnce: { stackTrace: { stackFrames: null } },
  });
  await ws.launch();
  await ws.request("continue");
  await assert.rejects(
    ws.dap.call("snapshot", { timeout: 1 }),
    (e: any) => e.code === "DAP_REQUEST_FAILED",
  );
  assert(!trace(ws).some((m) => m.command === "scopes"));
});

for (const name of ["lldb-dap", "gdb"])
  test(`broker: ${name} pauses a running attach target before any stopped thread exists`, async (t) => {
    const ws = broker(
      t,
      {
        earlyInitialize: name === "gdb",
        noStartupStop: true,
        noControlEvents: true,
        requireStoppedThreads: true,
      },
      name,
    );
    await ws.dap.start("attach", { adapter: name, pid: 123, timeout: 1 });
    await ws.request("continue");
    const paused = await ws.request("pause");
    assert.equal((await ws.stop(paused.afterCursor)).body.reason, "pause");
    assert.equal(
      trace(ws).find((message) => message.command === "pause")?.arguments
        .threadId,
      0,
    );
    assert.equal(
      trace(ws).some((message) => message.command === "threads"),
      false,
    );
  });

test("broker: Rust setup migration keeps custom initialization on the launch wire without toolchain formatters", async (t) => {
  const ws = broker(
    t,
    { variables: [{ name: "matched", value: "true", variablesReference: 0 }] },
    "lldb-dap",
  );
  const file = join(ws.home, "dap.json");
  const config = JSON.parse(readFileSync(file, "utf8"));
  const custom = "settings set target.max-children-count 64";
  config.adapters["lldb-dap"].launchDefaults.initCommands = [
    custom,
    'command script import "/toolchain/lib/rustlib/etc/lldb_lookup.py"',
  ];
  writeFileSync(file, JSON.stringify(config));
  assert.equal(setup("rust", ws.root, {}).available, true);
  await ws.launch();
  assert.deepEqual(
    trace(ws).find((r) => r.command === "launch")?.arguments.initCommands,
    [custom],
  );
  const resumed = await ws.request("continue");
  await ws.stop(resumed.afterCursor);
  assert.equal(
    (await ws.request("variables", { variablesReference: 1 })).body.variables[0]
      .value,
    "true",
  );
});

test("broker: execution without a continued event updates the running state", async (t) => {
  const ws = broker(t, { noStartupStop: true, noControlEvents: true });
  await ws.launch({ launchArguments: { stopOnEntry: false } });
  await ws.request("continue");
  assert.equal(ws.dap.get("default").summary().state, "running");
  await ws.request("next", { threadId: 7 });
  assert.equal(ws.dap.get("default").summary().state, "running");
});

test("broker: a stop before the execution response remains stopped", async (t) => {
  const ws = broker(t, { earlyControlStop: true });
  await ws.launch();
  await ws.request("continue");
  assert.equal(ws.dap.get("default").summary().state, "stopped");
});

test("broker: an execution acknowledgement cannot revive an ended target without a new state event", async (t) => {
  const ws = broker(t, { noControlEvents: true });
  await ws.launch();
  await ws.request("continue");
  await ws.request("finish");
  assert.equal(ws.dap.get("default").summary().state, "terminated");
  await ws.request("continue");
  assert.equal(ws.dap.get("default").summary().state, "terminated");
});

for (const terminal of ["exited", "terminated"])
  test(`broker: ${terminal} targets reject paused inspection before wire traffic and retain output`, async (t) => {
    const ws = broker(t);
    await ws.launch();
    const started = await ws.request("continue");
    await ws.stop(started.afterCursor);
    await ws.request("emit", {
      events: [
        {
          event: "output",
          body: { category: "stdout", output: "completed\n" },
        },
        { event: terminal, body: { exitCode: 0 } },
      ],
    });
    const before = trace(ws).length;
    for (const [method, args] of [
      ["stackTrace", {}],
      ["scopes", { frameId: 10 }],
      ["variables", { variablesReference: 41 }],
    ] as const)
      await assert.rejects(ws.request(method, args), (error) => {
        assert(error instanceof Error);
        assert.match(
          error.message,
          new RegExp(`Session default is ${terminal}`),
        );
        assert.match(error.message, /output --session default/);
        assert.match(error.message, /terminate --session default --apply/);
        return true;
      });
    assert.equal(trace(ws).length, before);
    assert.equal((await ws.dap.call("output"))[0].output, "completed\n");
    assert(
      (await ws.dap.call("events")).some(
        (event: Json) => event.event === terminal,
      ),
    );
    await ws.request("modules");
    assert.equal(trace(ws).at(-1)?.command, "modules");
  });

test("broker: an explicit PID overrides adapter-specific attach arguments", async (t) => {
  const ws = broker(t);
  await ws.dap.start("attach", {
    adapter: "instrumented",
    pid: 123,
    attachArguments: { processId: 999 },
    timeout: 1,
  });
  await ws.request("continue");
  assert.equal(
    trace(ws).find((message) => message.command === "attach")?.arguments
      .processId,
    123,
  );
});

for (const name of ["lldb-dap", "gdb"])
  test(`broker: ${name} PID attach uses its native pid field`, async (t) => {
    const ws = broker(t, { earlyInitialize: name === "gdb" }, name);
    await ws.dap.start("attach", { adapter: name, pid: 123, timeout: 1 });
    await ws.request("continue");
    const parameters = trace(ws).find(
      (message) => message.command === "attach",
    )?.arguments;
    assert.equal(parameters?.pid, 123);
    assert.equal(parameters?.processId, undefined);
  });

for (const endpoint of [
  { port: 9237, address: "127.0.0.1" },
  { websocketAddress: "ws://127.0.0.1:9237/owned-target" },
])
  test(`broker: js-debug accepts an explicit inspector endpoint ${JSON.stringify(endpoint)}`, async (t) => {
    const ws = broker(t, {}, "js-debug");
    await ws.dap.start("attach", {
      adapter: "js-debug",
      pid: 123,
      attachArguments: endpoint,
      timeout: 1,
    });
    await ws.request("continue");
    const parameters = trace(ws).find(
      (message) => message.command === "attach",
    )?.arguments;
    for (const [key, value] of Object.entries(endpoint))
      assert.equal(parameters[key], value);
    assert.equal(parameters.processId, undefined);
  });

test("broker: js-debug rejects a missing or invalid inspector endpoint before spawn", async (t) => {
  const ws = broker(t, {}, "js-debug");
  for (const endpoint of [
    {},
    { port: 0 },
    { port: "9237" },
    { port: 65536 },
    { websocketAddress: "" },
  ])
    await assert.rejects(
      ws.dap.start("attach", {
        adapter: "js-debug",
        pid: 123,
        attachArguments: endpoint,
        timeout: 1,
      }),
      (error: any) => error.code === "INSPECTOR_ENDPOINT_REQUIRED",
    );
  assert.deepEqual(trace(ws), []);
  assert.deepEqual(await ws.dap.call("sessions"), []);
});

test("broker: frame errors preserve adapter details and explain how to recover from the current stop", async (t) => {
  const ws = broker(t, {
    invalidFrameId: 9999,
    frameError: "can't evaluate expressions when the process is running",
  });
  await ws.launch();
  const continued = await ws.request("continue");
  await ws.stop(continued.afterCursor);
  await assert.rejects(
    ws.request("evaluate", { frameId: 9999, expression: "value" }),
    (error) => {
      assert(error instanceof Error);
      assert.match(error.message, /frame 9999/);
      assert.match(error.message, /last reported.*stopped/i);
      assert.match(error.message, /codex-dap stack-trace --session default/);
      assert.match(error.message, /can't evaluate expressions/);
      assert(error.cause instanceof Error);
      return true;
    },
  );
  const frame = (await ws.request("stackTrace")).body.stackFrames[0];
  assert.equal(
    (await ws.request("evaluate", { frameId: frame.id, expression: "value" }))
      .body.frameId,
    frame.id,
  );
});

test("broker: rejected unknown variable IDs preserve adapter details and guide a successful refresh", async (t) => {
  const ws = broker(t, {
    replyErrorsOnce: { variables: "Wrong ID sent from the client: 8" },
    variables: [{ name: "value", value: "42", variablesReference: 0 }],
  });
  await ws.launch();
  const continued = await ws.request("continue");
  await ws.stop(continued.afterCursor);
  await assert.rejects(
    ws.request("variables", { variablesReference: 8 }),
    (error) => {
      assert(error instanceof Error);
      assert.match(error.message, /variables failed for reference 8/);
      assert.match(error.message, /Last reported state: stopped/);
      assert.match(
        error.message,
        /stack-trace --session default.*scopes.*current variablesReference/,
      );
      assert.match(error.message, /Wrong ID sent from the client: 8/);
      assert(error.cause instanceof Error);
      return true;
    },
  );
  assert.equal(trace(ws).filter((r) => r.command === "variables").length, 1);
  const frame = (await ws.request("stackTrace")).body.stackFrames[0];
  const scope = (await ws.request("scopes", { frameId: frame.id })).body
    .scopes[0];
  assert.equal(
    (
      await ws.request("variables", {
        variablesReference: scope.variablesReference,
      })
    ).body.variables[0].value,
    "42",
  );
});

test("broker: custom event names cannot overwrite execution state through inherited properties", async (t) => {
  const ws = broker(t);
  await ws.launch();
  const continued = await ws.request("continue");
  await ws.stop(continued.afterCursor);
  const state = ws.dap.get("default").summary().state;
  const names = ["constructor", "toString", "__proto__"];
  await ws.request("emit", {
    events: names.map((event) => ({ event, body: {} })),
  });
  assert.equal(ws.dap.get("default").summary().state, state);
  const events = await ws.dap.call("events");
  assert.deepEqual(
    events
      .filter((event: Json) => names.includes(event.event))
      .map((event: Json) => event.event),
    names,
  );
  assert.deepEqual((await ws.request("echo", { alive: true })).body, {
    alive: true,
  });
});

test("broker: stackTrace selects the latest stopped thread and preserves an explicit thread", async (t) => {
  const ws = broker(t);
  await ws.launch();
  await ws.request("continue");
  await ws.request("emit", {
    events: [
      { event: "stopped", body: { threadId: 21, reason: "breakpoint" } },
    ],
  });
  await ws.request("stackTrace");
  await ws.request("stackTrace", { threadId: 9 });
  assert.deepEqual(
    trace(ws)
      .filter((message) => message.command === "stackTrace")
      .map((message) => message.arguments.threadId),
    [21, 9],
  );
});

test("broker: stackTrace falls back to the adapter's thread list when no stopped event supplied an ID", async (t) => {
  const ws = broker(t);
  await ws.launch();
  await ws.request("stackTrace");
  assert.equal(
    trace(ws).find((message) => message.command === "stackTrace")?.arguments
      .threadId,
    7,
  );
});

test("broker: missing threads return a clear error without an invalid stackTrace or a poisoned queue", async (t) => {
  const ws = broker(t, { threads: [] });
  await ws.launch();
  await assert.rejects(ws.request("stackTrace"), /No thread is available/);
  assert.equal(
    trace(ws).some((message) => message.command === "stackTrace"),
    false,
  );
  assert.equal(
    (await ws.request("stackTrace", { threadId: 9 })).body.stackFrames[0].id,
    10,
  );
});

test("broker: a blocked session does not block another session or leak its events", async (t) => {
  const ws = broker(t);
  await Promise.all([
    ws.launch({ session: "alpha" }),
    ws.launch({ session: "beta" }),
  ]);
  const request = (session: string, method: string, args: Json = {}) =>
    ws.dap.call("request", { session, method, arguments: args, timeout: 1 });
  await Promise.all([
    request("alpha", "continue"),
    request("beta", "continue"),
  ]);
  const held = assert.rejects(
    request("alpha", "hold"),
    /disposed|closed|exited/,
  );
  assert.deepEqual((await request("beta", "echo", { marker: "beta" })).body, {
    marker: "beta",
  });
  await request("beta", "emit", {
    events: [
      { event: "output", body: { category: "stdout", output: "beta-only" } },
    ],
  });
  assert.deepEqual(await ws.dap.call("output", { session: "alpha" }), []);
  assert.equal(
    (await ws.dap.call("output", { session: "beta" }))[0].output,
    "beta-only",
  );
  await ws.dap.call("terminate", { session: "alpha" });
  await held;
  assert.deepEqual(
    (await ws.dap.call("sessions")).map((s: Json) => s.name),
    ["beta"],
  );
  assert.deepEqual((await request("beta", "echo", { alive: true })).body, {
    alive: true,
  });
});

for (const [field, value] of [
  ["programArgs", [1]],
  ["launchArguments", []],
] as const)
  test(`broker: invalid ${field} is rejected before spawning an adapter`, async (t) => {
    const ws = broker(t);
    await assert.rejects(ws.launch({ [field]: value }), /strings|object/);
    assert.equal(trace(ws).length, 0);
  });

test("broker: invalid launch timeouts are rejected before spawning an adapter", async (t) => {
  const ws = broker(t);
  for (const timeout of [0, 301, "2", null, NaN, Infinity, {}])
    await assert.rejects(ws.launch({ timeout }), /timeout.*1.*300/i);
  assert.deepEqual(trace(ws), []);
  assert.deepEqual(await ws.dap.call("sessions"), []);
});

test("broker: invalid launch programs are rejected before spawning an adapter", async (t) => {
  const ws = broker(t);
  for (const program of [undefined, null, 42, "", "   "])
    await assert.rejects(
      ws.launch({ program }),
      /program.*(?:module|non-empty string)/i,
    );
  assert.deepEqual(trace(ws), []);
});

test("broker: invalid request methods never reach the wire or poison the queue", async (t) => {
  const ws = broker(t);
  await ws.launch();
  const before = trace(ws).length;
  for (const method of [undefined, null, 42, [], {}, "", "   "])
    await assert.rejects(
      ws.dap.call("request", { method, arguments: {}, timeout: 1 }),
      /method.*non-empty string/i,
    );
  assert.equal(trace(ws).length, before);
  assert.deepEqual((await ws.request("echo", { alive: true })).body, {
    alive: true,
  });
});

test("broker: invalid request timeouts never reach the wire or poison the queue", async (t) => {
  const ws = broker(t);
  await ws.launch();
  const before = trace(ws).length;
  for (const timeout of [0, 301, "2", null, NaN, Infinity, {}])
    await assert.rejects(
      ws.dap.call("request", { method: "echo", arguments: {}, timeout }),
      /timeout.*1.*300/i,
    );
  assert.equal(trace(ws).length, before);
  assert.deepEqual((await ws.request("echo", { alive: true })).body, {
    alive: true,
  });
});

test("broker: duplicate names are rejected while initialization is pending", async (t) => {
  const ws = broker(t, { initializeDelay: 100 });
  const started = ws.launch();
  await assert.rejects(ws.launch(), {
    code: "SESSION_EXISTS",
    nextCommand: "codex-dap terminate --session default --apply --json",
  });
  await started;
  assert.equal((await ws.dap.call("sessions")).length, 1);
  assert.equal(ws.dap.starting.size, 0);
});

for (const immediate of [true, false])
  test(`broker: terminate cancels pending startup (immediate=${immediate})`, async (t) => {
    const ws = broker(t, { initializeDelay: 150 });
    const started = ws.launch().then(
      () => undefined,
      (error) => error,
    );
    try {
      if (!immediate)
        await until(() =>
          trace(ws).some((message) => message.command === "initialize"),
        );
      assert.equal((await ws.dap.call("terminate")).terminated, true);
      const result = await started;
      assert(result instanceof Error);
      assert.match(
        result.message,
        /cancelled|not running|disposed|closed|exited/,
      );
      assert.equal(ws.dap.starting.size, 0);
      assert.deepEqual(await ws.dap.call("sessions"), []);
      assert.equal(
        trace(ws).some((message) => message.command === "launch"),
        false,
      );
    } finally {
      await started;
    }
  });

test("broker: shutdown cancels initialization and prevents late session registration", async (t) => {
  const ws = broker(t, { initializeDelay: 150 });
  const started = ws.launch().then(
    () => undefined,
    (error) => error,
  );
  try {
    await until(() =>
      trace(ws).some((message) => message.command === "initialize"),
    );
    await ws.dap.call("shutdown");
    assert((await started) instanceof Error);
    assert.equal(ws.dap.starting.size, 0);
    assert.deepEqual(await ws.dap.call("sessions"), []);
  } finally {
    await started;
  }
});

test("broker: shutdown rejects a launch arriving during teardown", async (t) => {
  const ws = broker(t, { closeDelay: 80 });
  await ws.launch();
  const closing = ws.dap.call("shutdown");
  try {
    await assert.rejects(
      ws.launch({ session: "late" }),
      /shutting down|closed/,
    );
  } finally {
    await closing;
  }
});

test("broker: concurrent shutdown shares teardown and sends terminate once", async (t) => {
  const ws = broker(t, { closeDelay: 80 });
  await ws.launch();
  let firstCompleted = false;
  const first = ws.dap.call("shutdown").then((reply) => {
    firstCompleted = true;
    return reply;
  });
  assert.equal((await ws.dap.call("shutdown")).ok, true);
  assert.equal(firstCompleted, true);
  assert.equal((await first).ok, true);
  assert.equal(
    trace(ws).filter((message) => message.command === "terminate").length,
    1,
  );
  assert.deepEqual(await ws.dap.call("sessions"), []);
});

test("broker: shutdown waits for a session already being terminated", async (t) => {
  const ws = broker(t, { closeDelay: 80 });
  await ws.launch();
  let terminated = false;
  const closing = ws.dap.call("terminate").then((reply) => {
    terminated = true;
    return reply;
  });
  try {
    await ws.dap.call("shutdown");
    assert.equal(terminated, true);
    assert.deepEqual(await ws.dap.call("sessions"), []);
  } finally {
    await closing;
  }
});

test("broker: TCP startDebugging initializes the child and replays breakpoints", async (t) => {
  const ws = broker(t, { tcp: true, child: true });
  await ws.launch();
  const source = { path: "/source.ts" };
  await ws.request("setBreakpoints", {
    source,
    breakpoints: [{ line: 4, column: 3 }],
  });
  const continued = await ws.request("continue");
  assert.equal(
    (await ws.stop(continued.afterCursor)).body.reason,
    "breakpoint",
  );
  const child = trace(ws).filter((message) => message.channel === 1);
  assert.deepEqual(
    child.slice(0, 5).map((message) => message.command),
    ["initialize", "launch", "setBreakpoints", "configurationDone", "continue"],
  );
  assert.deepEqual(child[2].arguments, {
    source,
    breakpoints: [{ line: 4, column: 3 }],
  });
  await ws.dap.call("shutdown");
  assert.equal(
    trace(ws).some(
      (message) => message.channel === 0 && message.command === "terminate",
    ),
    true,
  );
});

test("broker: malformed child breakpoint replay fails startup and preserves confirmed configuration", async (t) => {
  const ws = broker(t, {
    tcp: true,
    child: true,
    replyChannel: 1,
    replyBodiesOnce: { setBreakpoints: { breakpoints: [null] } },
  });
  await ws.launch();
  await ws.request("setBreakpoints", {
    source: { path: "/source.ts" },
    breakpoints: [{ line: 4 }],
  });
  const session = ws.dap.get("default");
  await assert.rejects(
    ws.request("continue"),
    /Invalid setBreakpoints response/,
  );
  assert.equal(session.child, undefined);
  assert.equal(session.startingChild, undefined);
  assert.equal(session.breakpoints.size, 1);
  assert.equal(session.client.isAlive(), true);
  assert.equal(
    trace(ws).some(
      (message) =>
        message.channel === 1 && message.command === "configurationDone",
    ),
    false,
  );
  assert.deepEqual((await ws.request("echo", { recovered: true })).body, {
    recovered: true,
  });
});

test("broker: child initialization failure is returned through the parent launch", async (t) => {
  const ws = broker(t, { tcp: true, child: true, childFailure: true });
  await ws.launch();
  await assert.rejects(ws.request("continue"), /injected child failure/);
  assert.equal(ws.dap.get("default").child, undefined);
});

for (const phase of ["connect", "initialize"])
  test(`broker: termination cancels child startup during ${phase} and waits for cleanup`, async (t) => {
    t.mock.method(console, "error", () => {});
    const ws = broker(t, { tcp: true });
    await ws.launch();
    await ws.request("continue");
    const session = ws.dap.get("default"),
      gate = Promise.withResolvers<void>(),
      connecting = Promise.withResolvers<void>();
    const child = await DapClient.spawn({
      adapter: adapter(ws, {
        initializeDelay: phase === "initialize" ? 500 : 0,
      }),
      cwd: ws.root,
      socketReadyTimeoutMs: undefined,
    });
    ws.cleanup.push(() => child.dispose());
    t.mock.method(DapClient, "connect", async () => {
      connecting.resolve();
      if (phase === "connect") await gate.promise;
      return child;
    });
    const reversed = ws
      .request("reverse", {
        command: "startDebugging",
        arguments: { request: "launch", configuration: { stopOnEntry: true } },
      })
      .catch((error) => error);
    try {
      await connecting.promise;
      if (phase === "initialize")
        await until(() =>
          trace(ws).some(
            (message) =>
              message.pid === child.proc.pid &&
              message.command === "initialize",
          ),
        );
      const closed = ws.dap.call("terminate");
      await until(() => !session.client.isAlive());
      gate.resolve();
      await closed;
      assert.equal(child.isAlive(), false);
      assert.notEqual(child.proc.exitCode, null);
      await session.childStarting?.catch(() => {});
      assert.equal(session.child, undefined);
      assert.equal(
        trace(ws).some(
          (message) =>
            message.pid === child.proc.pid && message.command === "launch",
        ),
        false,
      );
      assert.deepEqual(await ws.dap.call("sessions"), []);
    } finally {
      gate.resolve();
      await reversed;
    }
  });

test("broker: initialize, launch, breakpoints and configuration run in protocol order", async (t) => {
  const ws = broker(t);
  await ws.launch();
  await ws.request("setBreakpoints", {
    source: { path: "/source.ts" },
    breakpoints: [{ line: 4 }],
  });
  const continued = await ws.request("continue");
  assert.equal(
    (await ws.stop(continued.afterCursor)).body.reason,
    "breakpoint",
  );
  const commands = trace(ws).map((message) => message.command);
  assert.deepEqual(commands.slice(0, 5), [
    "initialize",
    "launch",
    "setBreakpoints",
    "configurationDone",
    "continue",
  ]);
  assert.equal(
    trace(ws).find((message) => message.command === "continue")?.arguments
      .threadId,
    7,
  );
});

for (const initializedDelay of [0, 30])
  test(`broker: GDB waits for breakpoint configuration with initialization delay ${initializedDelay}`, async (t) => {
    const ws = broker(t, { earlyInitialize: true, initializedDelay }, "gdb");
    await ws.launch({
      launchArguments: {
        stopOnEntry: false,
        stopAtBeginningOfMainSubprogram: false,
      },
    });
    assert.deepEqual(
      trace(ws).map((message) => message.command),
      ["initialize"],
    );
    await ws.request("setBreakpoints", {
      source: { path: "/source.rs" },
      breakpoints: [{ line: 4 }],
    });
    const continued = await ws.request("continue");
    assert.equal(continued.requestSent, false);
    assert.equal(
      (await ws.stop(continued.afterCursor)).body.reason,
      "breakpoint",
    );
    assert.deepEqual(
      trace(ws).map((message) => message.command),
      ["initialize", "setBreakpoints", "configurationDone", "launch"],
    );
  });

for (const reason of ["breakpoint", "exception"])
  test(`broker: a ${reason} received before configuration stays visible and paused`, async (t) => {
    const ws = broker(t, { earlyStop: true, reason });
    await ws.launch();
    await ws.dap.call("events", { event: ["stopped"], wait: 1 });
    const continued = await ws.request("continue");
    assert.equal(continued.requestSent, false);
    assert.equal((await ws.stop(continued.afterCursor)).body.reason, reason);
    assert.equal(
      trace(ws).some((message) => message.command === "continue"),
      false,
    );
  });

for (const modulePath of [
  "/usr/lib/aarch64-linux-gnu/ld-linux-aarch64.so.1",
  "/app/custom.so",
])
  test(`broker: initial ELF SIGSTOP inspects the mapped module ${modulePath}`, async (t) => {
    const ws = broker(
      t,
      {
        reason: "exception",
        stopBody: { description: "signal SIGSTOP", hitBreakpointIds: [] },
        stackFrames: [
          {
            id: 10,
            name: "___lldb_unnamed_symbol239",
            line: 0,
            instructionPointerReference: "0x1020",
          },
        ],
        replyBodiesOnce: {
          modules: {
            modules: [
              { path: modulePath, addressRange: "4096" },
              { path: "[vdso]", addressRange: "8192" },
            ],
          },
        },
      },
      "lldb-dap",
    );
    await ws.launch();
    const reply = await ws.request("continue");
    assert.equal(reply.requestSent === false, modulePath.startsWith("/app"));
    assert.equal(
      trace(ws).filter((row) => row.command === "continue").length,
      modulePath.startsWith("/app") ? 0 : 1,
    );
  });

for (const method of ["continue", "next"])
  test(`broker: Apple LLDB dyld entry SIGSTOP sends the first ${method}`, async (t) => {
    const ws = broker(
      t,
      {
        reason: "exception",
        stopBody: { description: "signal SIGSTOP", hitBreakpointIds: [] },
        stackFrames: [
          {
            id: 10,
            name: "_dyld_start",
            source: { path: "/usr/lib/dyld`_dyld_start" },
          },
        ],
      },
      "lldb-dap",
    );
    await ws.launch();
    const reply = await ws.request(method);
    assert.notEqual(reply.requestSent, false);
    assert.equal(
      (await ws.stop(reply.afterCursor)).body.reason,
      method === "continue" ? "breakpoint" : "step",
    );
    const stack = trace(ws).find((message) => message.command === "stackTrace");
    assert.deepEqual(stack?.arguments, {
      threadId: 7,
      startFrame: 0,
      levels: 1,
    });
    const controls = trace(ws).filter((message) => message.command === method);
    assert.equal(controls.length, 1);
    assert.equal(controls[0].arguments.threadId, 7);
  });

for (const scenario of [
  {
    label: "an application SIGSTOP",
    frame: { name: "main", source: { path: "/app/main.rs" } },
  },
  {
    label: "a user function named _dyld_start",
    frame: { name: "_dyld_start", source: { path: "/app/main.rs" } },
  },
  { label: "SIGSEGV in dyld", body: { description: "signal SIGSEGV" } },
  { label: "a breakpoint in dyld", body: { hitBreakpointIds: [1] } },
  { label: "a newer stop during stack inspection", stopDuringStack: true },
])
  test(`broker: LLDB preserves ${scenario.label} during startup`, async (t) => {
    const ws = broker(
      t,
      {
        reason: "exception",
        stopBody: {
          description: "signal SIGSTOP",
          hitBreakpointIds: [],
          ...scenario.body,
        },
        stackFrames: [
          {
            id: 10,
            name: "_dyld_start",
            source: { path: "/usr/lib/dyld`_dyld_start" },
            ...scenario.frame,
          },
        ],
        stopDuringStack: scenario.stopDuringStack,
      },
      "lldb-dap",
    );
    await ws.launch();
    const reply = await ws.request("continue");
    assert.equal(reply.requestSent, false);
    assert.equal(
      trace(ws).some((message) => message.command === "continue"),
      false,
    );
    assert.equal(ws.dap.get("default").state, "stopped");
  });

for (const mode of ["launch", "attach"])
  test(`broker: LLDB ${mode} without a requested launch entry preserves SIGSTOP`, async (t) => {
    const ws = broker(
      t,
      {
        reason: "exception",
        stopBody: { description: "signal SIGSTOP", hitBreakpointIds: [] },
        stackFrames: [
          {
            id: 10,
            name: "_dyld_start",
            source: { path: "/usr/lib/dyld`_dyld_start" },
          },
        ],
      },
      "lldb-dap",
    );
    await ws.dap.start(mode, {
      adapter: "lldb-dap",
      program: process.execPath,
      launchArguments: { stopOnEntry: false },
      attachArguments: { stopOnEntry: true },
      timeout: 1,
    });
    const reply = await ws.request("continue");
    assert.equal(reply.requestSent, false);
    assert.equal(
      trace(ws).some((message) =>
        ["continue", "stackTrace"].includes(message.command),
      ),
      false,
    );
  });

test("broker: step with stopOnEntry false completes configuration, then runs when repeated", async (t) => {
  const ws = broker(t);
  await ws.launch({ launchArguments: { stopOnEntry: false } });
  const first = await ws.request("next");
  assert.equal(first.requestSent, false);
  assert.equal((await ws.stop(first.afterCursor)).body.reason, "breakpoint");
  assert.equal(
    trace(ws).some((message) => message.command === "next"),
    false,
  );
  const next = await ws.request("next");
  assert.equal((await ws.stop(next.afterCursor)).body.reason, "step");
});

for (const earlyControlStop of [false, true])
  test(`broker: stale variable references reject locally and fresh reused references work (early stop ${earlyControlStop})`, async (t) => {
    const ws = broker(t, {
      earlyControlStop,
      replyBodiesOnce: {
        variables: {
          variables: [
            { name: "nested", value: "value", variablesReference: 42 },
          ],
        },
        evaluate: { result: "value", variablesReference: 43 },
      },
    });
    await ws.launch();
    const started = await ws.request("continue");
    await ws.stop(started.afterCursor);
    await ws.request("scopes", { frameId: 10 });
    await ws.request("variables", { variablesReference: 41 });
    await ws.request("evaluate", { expression: "value", frameId: 10 });
    const stepped = await ws.request("next");
    await ws.stop(stepped.afterCursor);
    const before = trace(ws).length;
    for (const variablesReference of [41, 42, 43])
      await assert.rejects(
        ws.request("variables", { variablesReference }),
        /expired after execution.*Refresh stack.*scopes/,
      );
    assert.equal(trace(ws).length, before);
    await ws.request("scopes", { frameId: 10 });
    await ws.request("variables", { variablesReference: 41 });
    await ws.request("variables", { variablesReference: 999 });
  });

test("broker: a frame that left the refreshed stack cannot repopulate stale scopes", async (t) => {
  const ws = broker(t, {
    replyBodiesOnce: {
      stackTrace: { stackFrames: [{ id: 10, name: "old frame" }] },
    },
    stackFrames: [{ id: 11, name: "caller" }],
  });
  await ws.launch();
  const started = await ws.request("continue");
  await ws.stop(started.afterCursor);
  await ws.request("stackTrace");
  await ws.request("scopes", { frameId: 10 });
  const stepped = await ws.request("next");
  await ws.stop(stepped.afterCursor);
  await ws.request("stackTrace");
  const before = trace(ws).length;
  for (const method of ["scopes", "evaluate"])
    await assert.rejects(
      ws.request(method, { frameId: 10 }),
      /Frame 10 expired after execution.*stack-trace/,
    );
  assert.equal(trace(ws).length, before);
  await ws.request("scopes", { frameId: 11 });
  await ws.request("variables", { variablesReference: 41 });
});

for (const [method, reference] of [
  ["scopes", 41],
  ["variables", 42],
  ["evaluate", 43],
] as const)
  test(`broker: ${method} references from a reply crossing execution remain expired`, async (t) => {
    const child = {
      name: "nested",
      value: "old snapshot",
      variablesReference: 42,
    };
    const body =
      method === "scopes"
        ? { scopes: [{ name: "Locals", variablesReference: reference }] }
        : method === "variables"
          ? { variables: [child] }
          : { result: "old snapshot", variablesReference: reference };
    const ws = broker(t, {
      eventsBeforeReplyOnce: {
        [method]: [
          { event: "continued", body: { threadId: 7 } },
          { event: "stopped", body: { reason: "breakpoint", threadId: 7 } },
        ],
      },
      replyBodiesOnce: { [method]: body },
      variables: [child],
      evaluation: { result: "fresh snapshot", variablesReference: 43 },
    });
    await ws.launch();
    const started = await ws.request("continue");
    await ws.stop(started.afterCursor);
    await ws.request("stackTrace");
    const args =
      method === "variables"
        ? { variablesReference: 41 }
        : {
            frameId: 10,
            ...(method === "evaluate" ? { expression: "value" } : {}),
          };
    await ws.request(method, args);
    const before = trace(ws).length;
    await assert.rejects(
      ws.request("variables", { variablesReference: reference }),
      /expired after execution.*Refresh stack/,
    );
    assert.equal(trace(ws).length, before);
    await ws.request("stackTrace");
    await ws.request("scopes", { frameId: 10 });
    if (method !== "scopes") await ws.request(method, args);
    await ws.request("variables", { variablesReference: reference });
    t.diagnostic(
      JSON.stringify({
        method,
        expiredReference: reference,
        staleRequestReachedAdapter: false,
        freshReferenceAccepted: true,
      }),
    );
  });

test("broker: a rejected resume retains current variable references", async (t) => {
  const ws = broker(t, {
    replyErrorsOnce: { next: "injected step rejection" },
  });
  await ws.launch();
  const started = await ws.request("continue");
  await ws.stop(started.afterCursor);
  await ws.request("scopes", { frameId: 10 });
  await assert.rejects(ws.request("next"), /injected step rejection/);
  await ws.request("variables", { variablesReference: 41 });
});

test("broker: request deadlines explain adapter recovery and retain usable session control", async (t) => {
  const ws = broker(t);
  await ws.launch();
  await assert.rejects(ws.request("echo", { delay: 1200 }), (error) => {
    assert(error instanceof Error);
    assert.match(error.message, /DAP request echo timed out after 1000ms/);
    assert.match(error.message, /may still be processing/);
    assert.match(error.message, /terminate --session default --apply/);
    assert.equal(
      (error.cause as NodeJS.ErrnoException).code,
      "DAP_REQUEST_TIMEOUT",
    );
    return true;
  });
  assert.equal(trace(ws).filter((r) => r.command === "echo").length, 1);
  assert.deepEqual((await ws.request("echo", { responsive: true })).body, {
    responsive: true,
  });
  await ws.dap.call("terminate");
  await ws.launch();
  assert.equal((await ws.dap.call("sessions")).length, 1);
});

test("broker: failed requests do not poison the session queue", async (t) => {
  const ws = broker(t);
  await ws.launch();
  await assert.rejects(ws.request("fail"), /injected request failure/);
  assert.deepEqual((await ws.request("echo", { afterError: true })).body, {
    afterError: true,
  });
  await ws.request("continue");
  const pair = await Promise.all([ws.request("next"), ws.request("next")]);
  assert(pair[1].afterCursor >= pair[0].afterCursor);
});

test("broker: a failed deferred launch is never sent twice", async (t) => {
  const ws = broker(t, { earlyInitialize: true, failLaunch: true }, "gdb");
  await ws.launch();
  await assert.rejects(ws.request("continue"), /injected launch failure/);
  await assert.rejects(ws.request("continue"), /injected launch failure/);
  assert.equal(
    trace(ws).filter((message) => message.command === "launch").length,
    1,
  );
});

test("broker: failed startup and invalid arguments leave no session", async (t) => {
  const ws = broker(t, { failLaunch: true });
  await assert.rejects(ws.launch(), /injected launch failure/);
  assert.deepEqual(await ws.dap.call("sessions"), []);
  assert.equal(ws.dap.starting.size, 0);
  for (const port of [0, 65536, -1, true, "5678"])
    await assert.rejects(ws.dap.start("attach", { port }), /--port/);
  await assert.rejects(ws.launch({ session: "../invalid" }), /Invalid session/);
});

for (const state of ["stopped", "exited", "terminated"])
  test(`broker: output bursts retain the latest ${state} event without losing thread selection`, async (t) => {
    const ws = broker(t, {
      threads: [
        { id: 7, name: "main" },
        { id: 9, name: "worker" },
      ],
      stopBody: { threadId: 9 },
    });
    await ws.launch();
    const start = await ws.request("continue");
    await ws.stop(start.afterCursor);
    await ws.request("emit", {
      events: [
        {
          event: state,
          body: { reason: "breakpoint", threadId: 9, exitCode: 0 },
        },
        ...Array.from({ length: 500 }, (_, i) => ({
          event: "output",
          body: { category: "stdout", output: `log ${i}\n` },
        })),
      ],
    });
    const events = await ws.dap.call("events");
    assert.equal(events.length, 300);
    assert.equal(events.filter((e: Json) => e.event === state).length, 1);
    assert.equal(events.at(-1).body.output, "log 499\n");
    const selected = await ws.dap.call("events", {
      after: start.afterCursor,
      event: [state],
    });
    assert.equal(selected.length, 1);
    if (state === "stopped") {
      assert.equal((await ws.request("stackTrace")).threadId, 9);
      assert.equal(
        trace(ws).some((r) => r.command === "threads"),
        false,
      );
      await ws.request("emit", {
        events: [
          { event: "stopped", body: { reason: "breakpoint", threadId: 7 } },
          ...Array.from({ length: 350 }, () => ({
            event: "output",
            body: { output: "later" },
          })),
        ],
      });
      assert.equal((await ws.request("stackTrace")).threadId, 7);
    } else assert.equal(ws.dap.get("default").summary().state, state);
  });

test("broker: history stays bounded while local cursors remain monotonic", async (t) => {
  const ws = broker(t);
  await ws.launch();
  const events = Array.from({ length: 350 }, (_, index) => ({
    event: "output",
    body: {
      output: String(index),
      category: index === 349 ? "telemetry" : "stdout",
    },
  }));
  await ws.request("emit", { events });
  const history = await ws.dap.call("events");
  assert.equal(history.length, 300);
  assert(
    history.every(
      (event: Json, index: number) =>
        !index || event.codexDapCursor > history[index - 1].codexDapCursor,
    ),
  );
  const cursor = history.at(-1).codexDapCursor;
  assert.deepEqual(await ws.dap.call("events", { after: cursor }), []);
  const output = await ws.dap.call("output", { limit: 3 });
  assert.deepEqual(
    output.map((item: Json) => item.output),
    ["346", "347", "348"],
  );
});

for (const [method, body] of [
  ["setBreakpoints", { breakpoints: {} }],
  ["setBreakpoints", {}],
  ["breakpointLocations", { breakpoints: [null] }],
  ["setFunctionBreakpoints", { breakpoints: [[]] }],
  ["setExceptionBreakpoints", { breakpoints: "invalid" }],
] as const)
  test(`broker: malformed ${method} result ${JSON.stringify(body)} leaves the session usable`, async (t) => {
    const ws = broker(t, { replyBodiesOnce: { [method]: body } });
    await ws.launch();
    const session = ws.dap.sessions.get("default")!;
    await ws.request("setInstructionBreakpoints", { breakpoints: [] });
    await assert.rejects(
      ws.request(method, {
        source: { path: "/source.rs" },
        line: 4,
        breakpoints: [],
        filters: [],
      }),
      new RegExp(
        `Invalid ${method} response: expected a breakpoints array of objects`,
      ),
    );
    assert.equal(session.breakpoints.size, 1);
    assert.equal(session.alive(), true);
    assert.deepEqual((await ws.request("echo", { recovered: true })).body, {
      recovered: true,
    });
    const valid = await ws.request("setBreakpoints", {
      source: { path: "/source.rs" },
      breakpoints: [{ line: 4 }],
    });
    assert.equal(valid.body.breakpoints[0].verified, true);
    assert.equal(session.breakpoints.size, 2);
    const resumed = await ws.request("continue");
    assert.equal((await ws.stop(resumed.afterCursor)).event, "stopped");
  });

test("broker: exception breakpoint acknowledgement may omit the optional breakpoint list", async (t) => {
  const ws = broker(t, { replyBodiesOnce: { setExceptionBreakpoints: {} } });
  await ws.launch();
  assert.deepEqual(
    (await ws.request("setExceptionBreakpoints", { filters: [] })).body,
    {},
  );
  assert.equal(ws.dap.sessions.get("default")!.breakpoints.size, 1);
});

test("broker: full ending line is queried, extra breakpoint locations are filtered", async (t) => {
  const ws = broker(t);
  await ws.launch();
  const reply = await ws.request("breakpointLocations", {
    source: { path: "/source.ts" },
    line: 8,
    endLine: 12,
  });
  const sent = trace(ws).find(
    (message) => message.command === "breakpointLocations",
  )?.arguments;
  assert.equal(sent.endLine, 13);
  assert.equal(sent.endColumn, 1);
  assert.deepEqual(reply.body.breakpoints, [{ line: 8, column: 2 }]);
});

test("broker: natural exit retains output and summary until explicitly removed", async (t) => {
  const ws = broker(t);
  await ws.launch();
  await ws.request("continue");
  await ws.request("finish");
  const [session] = await ws.dap.call("sessions");
  assert.equal(session.state, "terminated");
  assert.equal(session.exitCode, 0);
  assert(
    (await ws.dap.call("output")).some(
      (item: Json) => item.output === "result=15\n",
    ),
  );
  assert.equal((await ws.dap.call("terminate")).terminated, true);
  assert.equal((await ws.dap.call("terminate")).terminated, false);
  assert.deepEqual(await ws.dap.call("sessions"), []);
});

test("broker: a provisional source breakpoint resolves asynchronously before its cursor-filtered hit", async (t) => {
  const source = { path: "/checkout/packages/core/src/client.ts" };
  const ws = broker(t, {
    unverified: true,
    noControlEvents: true,
    stackFrames: [{ id: 10, name: "Client.fetch", line: 660, source }],
  });
  await ws.launch();
  const configured = await ws.request("setBreakpoints", {
    source,
    breakpoints: [{ line: 660 }],
  });
  assert.equal(configured.body.breakpoints[0].verified, false);
  const continued = await ws.request("continue");
  assert.deepEqual(
    await ws.dap.call("events", {
      after: continued.afterCursor,
      event: ["stopped"],
    }),
    [],
  );
  await ws.request("emit", {
    events: [
      { event: "loadedSource", body: { reason: "new", source } },
      {
        event: "breakpoint",
        body: {
          reason: "changed",
          breakpoint: { id: 1, verified: true, line: 660, source },
        },
      },
      {
        event: "stopped",
        body: { reason: "breakpoint", threadId: 7, hitBreakpointIds: [1] },
      },
    ],
  });
  const events = await ws.dap.call("events", { after: continued.afterCursor });
  assert.deepEqual(
    events.map((e: Json) => e.event),
    ["loadedSource", "breakpoint", "stopped"],
  );
  assert.equal(events[1].body.breakpoint.verified, true);
  assert.deepEqual(
    (await ws.stop(continued.afterCursor)).body.hitBreakpointIds,
    [1],
  );
  assert.deepEqual(
    (await ws.request("stackTrace")).body.stackFrames[0].source,
    source,
  );
  assert.equal(trace(ws).filter((r) => r.command === "continue").length, 1);
});

test("broker: module reloads after continue cannot fabricate a stopped or completed target", async (t) => {
  const ws = broker(t, { noControlEvents: true, stackFrames: [] });
  await ws.launch();
  const continued = await ws.request("continue");
  await ws.request("emit", {
    events: [
      { event: "continued", body: { threadId: 7 } },
      {
        event: "module",
        body: { reason: "removed", module: { id: 1, name: "app" } },
      },
      {
        event: "module",
        body: { reason: "new", module: { id: 2, name: "app" } },
      },
    ],
  });
  assert.deepEqual(
    await ws.dap.call("events", {
      after: continued.afterCursor,
      event: ["stopped", "exited", "terminated"],
      wait: 0.01,
    }),
    [],
  );
  const summary = ws.dap.get("default").summary();
  assert.equal(summary.state, "running");
  assert.equal(summary.exitCode, null);
  assert.deepEqual((await ws.request("stackTrace")).body.stackFrames, []);
  assert.equal(trace(ws).filter((r) => r.command === "continue").length, 1);
});

test("broker: adapter death at a source stop preserves output and fails inspection without another resume", async (t) => {
  const ws = broker(t);
  await ws.launch();
  const continued = await ws.request("continue");
  await ws.stop(continued.afterCursor);
  await ws.request("emit", {
    events: [
      {
        event: "output",
        body: { category: "stderr", output: "target diagnostic\n" },
      },
    ],
  });
  await assert.rejects(ws.request("exit"), /exited|closed|disposed/);
  await until(() => !ws.dap.get("default").alive());
  const before = trace(ws).length;
  await assert.rejects(ws.request("stackTrace"), (error: any) => {
    assert.equal(error.code, "ADAPTER_EXITED");
    assert.equal(
      error.nextCommand,
      "codex-dap output --session default --json",
    );
    return true;
  });
  assert.equal(trace(ws).length, before);
  assert.equal((await ws.dap.call("output"))[0].output, "target diagnostic\n");
  assert.equal(trace(ws).filter((r) => r.command === "continue").length, 1);
});
