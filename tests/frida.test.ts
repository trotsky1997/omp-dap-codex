import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DapClient } from "../dist/dap/client.js";
import type { Json } from "../src/dap/types.js";
import { trace, until, workspace } from "./helpers.ts";

const stop = {
  stopId: 1,
  threadId: 9,
  breakpointId: 1,
  functionName: "add",
  threads: [{ id: 9, name: "worker" }],
  frames: [
    { id: 1, name: "add", line: 4 },
    { id: 2, name: "main", line: 8 },
  ],
  registers: [
    ["pc", "0x1000"],
    ["x0", "7"],
    ["q0", "0011"],
  ],
};
async function frida(t: TestContext, options: Json = {}) {
  const ws = workspace(t),
    sdk = join(ws.home, "adapters/frida"),
    pkg = join(sdk, "node_modules/frida");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(
    join(sdk, "test.json"),
    JSON.stringify({ trace: ws.trace, ...options }),
  );
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({ type: "module", main: "index.js" }),
  );
  writeFileSync(
    join(pkg, "index.js"),
    `export * from ${JSON.stringify(new URL("./fixtures/frida-sdk.ts", import.meta.url).href)};\n`,
  );
  const dap = await DapClient.spawn({
    cwd: ws.root,
    socketReadyTimeoutMs: undefined,
    adapter: {
      name: "frida",
      command: process.execPath,
      resolvedCommand: process.execPath,
      args: [
        "--experimental-strip-types",
        fileURLToPath(new URL("../dist/frida-adapter.js", import.meta.url)),
      ],
      transport: "stdio",
    },
  });
  ws.cleanup.push(async () => {
    try {
      if (dap.isAlive())
        await dap
          .sendRequest("disconnect", {}, undefined, 1000)
          .catch(() => {});
      await until(() => dap.proc.exitCode !== null);
    } finally {
      await dap.dispose();
    }
  });
  const events: Json[] = [];
  for (const event of ["continued", "stopped", "terminated", "output"])
    dap.onEvent(event, (body: Json) => {
      events.push({ event, ...body });
    });
  await dap.initialize({ adapterID: "frida" });
  return {
    ...ws,
    dap,
    events,
    request: (method: string, args: Json = {}) =>
      dap.sendRequest(method, args, undefined, 1000),
  };
}
async function paused(t: TestContext, options: Json = {}) {
  const ws = await frida(t, { stop, ...options });
  await ws.request("attach", { processId: 42 });
  const stopped = ws.dap.waitForEvent("stopped", undefined, undefined, 1000);
  await ws.request("setFunctionBreakpoints", {
    breakpoints: [{ name: "add" }],
  });
  await stopped;
  return ws;
}
function frame(text: string) {
  return Buffer.from(
    `Content-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`,
  );
}

test("frida: simultaneous hooks keep one active context and route commands to the matching invocation", async (t) => {
  const other = {
    ...stop,
    stopId: 2,
    threadId: 10,
    functionName: "other",
    frames: [{ id: 1, name: "other", line: 5 }],
  };
  const ws = await paused(t, { stops: [stop, other] });
  await ws.request("threads");
  assert.equal(
    ws.events.filter((event) => event.event === "stopped").length,
    1,
  );
  assert.equal(
    (await ws.request("stackTrace", { threadId: 9 })).stackFrames[0].name,
    "add",
  );
  await ws.request("evaluate", { expression: "args[0]" });
  assert.equal(
    trace(ws)
      .filter((item) => item.action === "post")
      .at(-1)!.args.type,
    "dap-command-1",
  );
  const next = ws.dap.waitForEvent(
    "stopped",
    (event: Json) => event.threadId === 10,
    undefined,
    1000,
  );
  await ws.request("continue", { threadId: 9 });
  await next;
  assert.equal(
    (await ws.request("stackTrace", { threadId: 10 })).stackFrames[0].name,
    "other",
  );
  await ws.request("evaluate", { expression: "args[0]" });
  assert.equal(
    trace(ws)
      .filter((item) => item.action === "post")
      .at(-1)!.args.type,
    "dap-command-2",
  );
  await ws.request("continue", { threadId: 10 });
  assert.equal((await ws.request("stackTrace")).stackFrames.length, 0);
});

test("frida: another thread or caller frame cannot borrow the active hook context", async (t) => {
  const ws = await paused(t);
  await assert.rejects(
    ws.request("stackTrace", { threadId: 1234 }),
    /active hook/,
  );
  await assert.rejects(
    ws.request("evaluate", { expression: "args[0]", frameId: 2 }),
    /active hook/,
  );
  await assert.rejects(ws.request("scopes", { frameId: 2 }), /active hook/);
  await assert.rejects(
    ws.request("continue", { threadId: 1234 }),
    /active hook/,
  );
  assert.equal(
    (await ws.request("stackTrace", { threadId: 9 })).stackFrames[0].name,
    "add",
  );
});

test("frida: a failed continue preserves the active hook and its queued successor", async (t) => {
  const other = { ...stop, stopId: 2, threadId: 10 };
  const ws = await paused(t, { stops: [stop, other], postContinueError: true });
  await ws.request("threads");
  await assert.rejects(
    ws.request("continue", { threadId: 9 }),
    /continue post failure/,
  );
  assert.equal(
    ws.events.filter((event) => event.event === "continued").length,
    0,
  );
  assert((await ws.request("stackTrace", { threadId: 9 })).stackFrames.length);
  const next = ws.dap.waitForEvent(
    "stopped",
    (event: Json) => event.threadId === 10,
    undefined,
    1000,
  );
  await ws.request("continue", { threadId: 9 });
  await next;
  await ws.request("continue", { threadId: 10 });
});

for (const method of ["evaluate", "variables"])
  test(`frida: continue cancels a pending ${method} request for the old hook`, async (t) => {
    const ws = await paused(t, { holdEvaluation: true });
    const pending = assert.rejects(
      ws.request(
        method,
        method === "evaluate"
          ? { expression: "hold" }
          : { variablesReference: 1 },
      ),
      /active hook resumed/,
    );
    await until(() => trace(ws).some((item) => item.action === "post"));
    await ws.request("continue", { threadId: 9 });
    await pending;
  });

test("frida: register inspection refreshes the active invocation instead of returning the entry cache", async (t) => {
  const ws = await paused(t, {
    registersOnQuery: [
      ["pc", "0x1000"],
      ["x0", "30"],
    ],
  });
  const reply = await ws.request("variables", { variablesReference: 1 });
  assert.equal(
    reply.variables.find((variable: Json) => variable.name === "x0").value,
    "30",
  );
  const posted = trace(ws)
    .filter((item) => item.action === "post")
    .at(-1)!;
  assert.equal(posted.args.type, "dap-command-1");
  assert.equal(posted.args.payload.op, "registers");
});

test("frida: target output keeps fragmented UTF-8 separate for stdout and stderr", async (t) => {
  const ws = await frida(t, {
    outputChunks: [
      { fd: 1, hex: "e4" },
      { fd: 2, hex: "e5" },
      { fd: 1, hex: "bda0" },
      { fd: 2, hex: "a5bd" },
      { fd: 1, hex: "f09f" },
      { fd: 1, hex: "8c8d0a" },
      { fd: 1, hex: "" },
      { fd: 2, hex: "0a" },
      { fd: 2, hex: "" },
    ],
  });
  await ws.request("launch", { program: "/test" });
  await ws.request("configurationDone");
  assert.equal(
    ws.events
      .filter(
        (event) => event.event === "output" && event.category === "stdout",
      )
      .map((event) => event.output)
      .join(""),
    "你🌍\n",
  );
  assert.equal(
    ws.events
      .filter(
        (event) => event.event === "output" && event.category === "stderr",
      )
      .map((event) => event.output)
      .join(""),
    "好\n",
  );
  assert(
    ws.events
      .filter((event) => event.event === "output")
      .every((event) => event.output.length > 0),
  );
});

test("frida: console, structured send and binary messages survive DAP without colliding with control events", async (t) => {
  const ws = await frida(t, {
    messages: [
      { message: { type: "log", level: "info", payload: "trace ready" } },
      { message: { type: "log", level: "error", payload: "trace error" } },
      { message: { type: "send", payload: { kind: "return", value: 42 } } },
      {
        message: { type: "send", payload: { address: "0x1000" } },
        binary: "AAH/",
      },
      {
        message: { type: "send", payload: { type: "stopped", userData: true } },
      },
      { message: { type: "send", payload: null } },
    ],
  });
  await ws.request("attach", { processId: 42 });
  await ws.request("evaluate", { expression: "emit-dx-messages" });
  const output = ws.events.filter((event) => event.event === "output");
  assert.equal(output.length, 6);
  assert.equal(output[0].output, "trace ready\n");
  assert.equal(output[0].source.name, "frida");
  assert.equal(output[1].category, "stderr");
  assert.deepEqual(output[2].data, { kind: "return", value: 42 });
  assert.deepEqual(output[3].binary, {
    encoding: "base64",
    data: "AAH/",
    bytes: 3,
  });
  assert.equal(
    ws.events.filter((event) => event.event === "stopped").length,
    0,
  );
});

for (const mode of ["launch", "attach"])
  test(`frida: invalid UTF-8 closes the adapter and cleans its ${mode} target`, async (t) => {
    const ws = await frida(t);
    await ws.request(
      mode,
      mode === "launch" ? { program: "/test" } : { processId: 42 },
    );
    const ended = ws.dap
      .waitForEvent("never", undefined, undefined, 2000)
      .catch((error: Error) => error);
    const body = Buffer.concat([
      Buffer.from(
        '{"type":"request","seq":999,"command":"threads","arguments":{"value":"',
      ),
      Buffer.from([0xc3]),
      Buffer.from('"}}'),
    ]);
    await ws.dap.proc.stdin.write(
      Buffer.concat([
        Buffer.from(`Content-Length: ${body.length}\r\n\r\n`),
        body,
      ]),
    );
    await until(() => ws.dap.proc.exitCode !== null);
    assert.equal(ws.dap.proc.exitCode, 1);
    const error = await ended;
    assert(error instanceof Error);
    assert.match(error.message, /closed|exited/);
    assert.match(ws.dap.proc.peekStderr(), /UTF-8/);
    assert.equal(
      trace(ws).filter((item) => item.action === "detach").length,
      1,
    );
    assert.equal(
      trace(ws).filter((item) => item.action === "kill").length,
      mode === "launch" ? 1 : 0,
    );
  });

test("frida: malformed JSON and invalid envelopes leave later requests usable", async (t) => {
  const { dap, request, events } = await frida(t);
  for (const value of [
    "{",
    "null",
    "[]",
    "1",
    '{"type":"request","seq":0,"command":"threads"}',
  ])
    await dap.proc.stdin.write(frame(value));
  assert.deepEqual(await request("threads"), { threads: [] });
  assert.equal(events.filter((e) => e.event === "output").length, 5);
});

test("frida: launch validates before spawning and forwards remote options", async (t) => {
  const ws = await frida(t);
  await assert.rejects(
    ws.request("launch", { program: "/test", args: [1] }),
    /args must be strings/,
  );
  assert.equal(trace(ws).filter((e) => e.action === "spawn").length, 0);
  await ws.request("launch", {
    program: "/test",
    args: ["空 格"],
    cwd: ws.root,
    deviceId: "usb",
    env: { DAP_TEST: 7, CODEX_HOME: null },
  });
  await ws.request("configurationDone");
  const spawn = trace(ws).find((e) => e.action === "spawn")!.args;
  assert.deepEqual(spawn.argv, ["/test", "空 格"]);
  assert.equal(spawn.cwd, ws.root);
  assert.equal(spawn.env.DAP_TEST, "7");
  assert.equal(spawn.env.CODEX_HOME, undefined);
  assert.equal(spawn.stdio, "pipe");
  assert(trace(ws).some((e) => e.action === "remote" && e.args.id === "usb"));
  assert(
    ws.events.some((e) => e.event === "output" && e.output === "目标已恢复\n"),
  );
});

test("frida: failed resume never announces a continued target", async (t) => {
  const ws = await frida(t, { resumeError: true });
  await ws.request("launch", { program: "/test" });
  await assert.rejects(
    ws.request("configurationDone"),
    /injected resume failure/,
  );
  assert.equal(ws.events.filter((e) => e.event === "continued").length, 0);
});

test("frida: duplicate launch preserves the original session", async (t) => {
  const ws = await frida(t);
  await ws.request("launch", { program: "/test" });
  await assert.rejects(
    ws.request("launch", { program: "/other" }),
    /already active/,
  );
  assert.equal(trace(ws).filter((e) => e.action === "spawn").length, 1);
  assert.equal(trace(ws).filter((e) => e.action === "kill").length, 0);
  assert.deepEqual(await ws.request("evaluate", { expression: "1" }), {
    result: "global:1",
    variablesReference: 0,
  });
});

test("frida: a failed launch releases ownership before attach retry", async (t) => {
  const ws = await frida(t, { loadErrorOnce: true });
  await assert.rejects(
    ws.request("launch", { program: "/test" }),
    /injected load failure/,
  );
  await ws.request("attach", { processId: 42 });
  await ws.request("disconnect");
  assert.deepEqual(
    trace(ws)
      .filter((e) => e.action === "attach")
      .map((e) => e.args.target),
    [71, 42],
  );
  assert.deepEqual(
    trace(ws)
      .filter((e) => e.action === "kill")
      .map((e) => e.args.pid),
    [71],
  );
  assert.equal(trace(ws).filter((e) => e.action === "resume").length, 0);
});

test("frida: stopped frames, register groups and evaluations follow DAP", async (t) => {
  const ws = await paused(t);
  assert.deepEqual(
    await ws.request("stackTrace", { startFrame: 1, levels: 1 }),
    { stackFrames: [stop.frames[1]], totalFrames: 2 },
  );
  const scopes = await ws.request("scopes", { frameId: 1 });
  assert.deepEqual(
    scopes.scopes.map((s: Json) => [s.variablesReference, s.namedVariables]),
    [
      [1, 2],
      [2, 1],
    ],
  );
  assert.deepEqual(
    (await ws.request("variables", { variablesReference: 2 })).variables.map(
      (v: Json) => [v.name, v.value],
    ),
    [["q0", "0011"]],
  );
  assert.deepEqual(await ws.request("evaluate", { expression: "args[0]" }), {
    result: "evaluated:args[0]",
    variablesReference: 0,
  });
  await assert.rejects(
    ws.request("evaluate", { expression: "throw" }),
    /injected expression failure/,
  );
  await assert.rejects(
    ws.request("setFunctionBreakpoints", { breakpoints: [] }),
    /Continue the stopped function/,
  );
  await ws.request("continue", { threadId: 9 });
  assert.deepEqual(await ws.request("stackTrace"), {
    stackFrames: [],
    totalFrames: 0,
  });
});

test("frida: disconnect cancels an unanswered hook evaluation promptly", async (t) => {
  const ws = await paused(t, { holdEvaluation: true });
  const pending = assert.rejects(
    ws.request("evaluate", { expression: "hold" }),
    /session closed/,
  );
  await until(() => trace(ws).some((e) => e.action === "post"));
  await ws.request("disconnect");
  await pending;
  await ws.dap.proc.exited;
  assert.equal(ws.dap.proc.exitCode, 0);
  assert.equal(trace(ws).filter((e) => e.action === "detach").length, 1);
});

test("frida: script errors reject a pending hook evaluation promptly", async (t) => {
  const ws = await paused(t, { scriptError: true });
  await assert.rejects(
    ws.request("evaluate", { expression: "hold" }),
    /injected script failure/,
  );
  assert(
    ws.events.some(
      (e) => e.event === "output" && /injected script failure/.test(e.output),
    ),
  );
});

test("frida: throwing script.post releases the evaluation timer", async (t) => {
  const ws = await paused(t, { postError: true });
  await assert.rejects(
    ws.request("evaluate", { expression: "1" }),
    /injected post failure/,
  );
  await ws.request("continue");
  const resources = JSON.parse(
    (await ws.request("evaluate", { expression: "resources" })).result,
  );
  assert(!resources.includes("Timeout"), JSON.stringify(resources));
});

test("frida: detach failure is reported after cleanup and adapter exits", async (t) => {
  const ws = await frida(t, { detachError: true });
  await ws.request("attach", { processId: 42 });
  await assert.rejects(ws.request("disconnect"), /injected detach failure/);
  await ws.dap.proc.exited;
  assert.equal(trace(ws).filter((e) => e.action === "detach").length, 1);
  assert.equal(trace(ws).filter((e) => e.action === "kill").length, 0);
});

test("frida: native detach clears stopped state and rejects evaluation", async (t) => {
  const ws = await paused(t, { detachOnEvaluate: true });
  await assert.rejects(
    ws.request("evaluate", { expression: "hold" }),
    /Frida detached/,
  );
  assert.deepEqual(await ws.request("stackTrace"), {
    stackFrames: [],
    totalFrames: 0,
  });
  assert.deepEqual(await ws.request("threads"), { threads: [] });
  await assert.rejects(
    ws.request("evaluate", { expression: "1" }),
    /No active Frida session/,
  );
});

test("frida: failed kill resumes suspended spawn, detaches, and reports failure", async (t) => {
  const ws = await frida(t, { killError: true });
  await ws.request("launch", { program: "/test" });
  await assert.rejects(ws.request("terminate"), /injected kill failure/);
  await ws.dap.proc.exited;
  assert.deepEqual(
    trace(ws)
      .filter((e) => ["kill", "resume", "detach"].includes(e.action))
      .map((e) => e.action),
    ["kill", "resume", "detach"],
  );
  assert.equal(ws.events.filter((e) => e.event === "terminated").length, 1);
});

test("frida: invalid arguments preserve a live target and unsupported operations are explicit", async (t) => {
  const ws = await frida(t);
  await ws.request("attach", { processName: "target" });
  await assert.rejects(ws.request("launch", []), /arguments must be an object/);
  await assert.rejects(
    ws.request("setFunctionBreakpoints", { breakpoints: [null] }),
    /array of objects/,
  );
  await assert.rejects(
    ws.request("evaluate", { expression: 1 }),
    /requires an expression/,
  );
  for (const method of ["next", "stepIn", "stepOut", "pause"])
    await assert.rejects(ws.request(method), /do not provide source stepping/);
  assert.equal(trace(ws).filter((e) => e.action === "detach").length, 0);
  assert.deepEqual(await ws.request("evaluate", { expression: "1" }), {
    result: "global:1",
    variablesReference: 0,
  });
});

test("frida: traces bound retained records, preserve aggregates, write JSONL and close on stop", async (t) => {
  const ws = await frida(t, {
    traceRecords: [1, 2, 3, 4].map((callId) => ({
      callId,
      threadId: 9,
      args: [callId],
      retval: callId,
      durationMs: 1,
    })),
  });
  await ws.request("attach", { processId: 42 });
  const output = join(ws.root, "trace.jsonl");
  const started = await ws.request("fridaTrace", {
    name: "probe",
    capture: ["i32"],
    returnType: "i32",
    limit: 2,
    output,
  });
  await until(
    () => readFileSync(output, "utf8").trim().split("\n").length === 4,
  );
  const r = await ws.request("fridaTraceResults", { id: started.id, limit: 1 });
  assert.equal(r.summary.calls, 4);
  assert.equal(r.retained, 2);
  assert.equal(r.dropped, 2);
  assert.equal(r.written, 4);
  assert.deepEqual(
    r.records.map((x: Json) => x.callId),
    [4],
  );
  await ws.request("fridaUntrace", { id: started.id });
  assert.equal((await ws.request("fridaTraces")).traces[0].active, false);
  assert.equal(
    (await ws.request("fridaTraceResults", { id: started.id, limit: 0 }))
      .records.length,
    2,
  );
  await assert.rejects(
    ws.request("fridaTrace", { name: "other", output }),
    /EEXIST/,
  );
  assert.equal(readFileSync(output, "utf8").trim().split("\n").length, 4);
});
test("frida: trace validation and failed startup preserve evaluation and leave no live trace", async (t) => {
  const ws = await frida(t, { traceError: true });
  await ws.request("attach", { processId: 42 });
  for (const args of [
    { name: "probe", sample: 0 },
    { name: "probe", capture: ["unknown"] },
    { name: "probe", limit: 1001 },
  ])
    await assert.rejects(ws.request("fridaTrace", args));
  await assert.rejects(
    ws.request("fridaTrace", { name: "probe" }),
    /startup failure/,
  );
  assert.deepEqual(await ws.request("fridaTraces"), { traces: [] });
  assert.equal(
    (await ws.request("evaluate", { expression: "42" })).result,
    "global:42",
  );
});
test("frida: scripts are named, replacement unloads first, explicit unload and disconnect release them", async (t) => {
  const ws = await frida(t);
  await ws.request("attach", { processId: 42 });
  await ws.request("fridaScriptLoad", {
    name: "probe",
    source: "send('loaded')",
  });
  await assert.rejects(
    ws.request("fridaScriptLoad", {
      name: "probe",
      source: "send('duplicate')",
    }),
    /already loaded/,
  );
  await ws.request("fridaScriptLoad", {
    name: "probe",
    source: "send('replaced')",
    replace: true,
  });
  assert.deepEqual(await ws.request("fridaScripts"), {
    scripts: [{ name: "probe" }],
  });
  await ws.request("fridaScriptUnload", { name: "probe" });
  assert.deepEqual(await ws.request("fridaScripts"), { scripts: [] });
  await ws.request("fridaScriptLoad", { name: "left", source: "send('left')" });
  await ws.request("disconnect");
  assert.deepEqual(
    trace(ws)
      .filter((x) => x.action === "unload")
      .map((x) => x.args.name),
    ["probe", "probe", "left"],
  );
});
test("frida: failed script load unloads the candidate and later requests remain usable", async (t) => {
  const ws = await frida(t, { userScriptLoadError: true });
  await ws.request("attach", { processId: 42 });
  await assert.rejects(
    ws.request("fridaScriptLoad", { name: "bad", source: "throw Error()" }),
    /user script load failure/,
  );
  assert.deepEqual(await ws.request("fridaScripts"), { scripts: [] });
  assert.equal(trace(ws).filter((x) => x.action === "unload").length, 1);
  assert.equal(
    (await ws.request("evaluate", { expression: "42" })).result,
    "global:42",
  );
});
test("frida: memory snapshots produce bounded byte diffs; malformed writes fail before SDK traffic", async (t) => {
  const ws = await frida(t);
  await ws.request("attach", { processId: 42 });
  await ws.request("fridaMemorySnapshot", {
    name: "before",
    address: "0x1000",
    count: 64,
  });
  await ws.request("writeMemory", {
    memoryReference: "0x1000",
    offset: 4,
    data: Buffer.alloc(40, 1).toString("base64"),
  });
  const r = await ws.request("fridaMemoryDiff", { name: "before", limit: 1 });
  assert.equal(r.changedBytes, 40);
  assert.equal(r.ranges[0].length, 40);
  assert.equal(r.ranges[0].truncated, true);
  assert.equal(r.ranges[0].after.length, 64);
  const memory = await ws.request("readMemory", {
    memoryReference: "0x1000",
    offset: 4,
    count: 2,
  });
  assert.equal(memory.data, "AQE=");
  const writes = trace(ws).filter((x) => x.action === "write-memory").length;
  await assert.rejects(
    ws.request("writeMemory", { memoryReference: "0x1000", data: "!!!" }),
    /base64/,
  );
  await assert.rejects(
    ws.request("readMemory", { memoryReference: "oops", count: 2 }),
    /hexadecimal/,
  );
  assert.equal(
    trace(ws).filter((x) => x.action === "write-memory").length,
    writes,
  );
  await ws.request("fridaMemoryForget", { name: "before" });
  await assert.rejects(
    ws.request("fridaMemoryDiff", { name: "before" }),
    /Unknown snapshot/,
  );
});
test("frida: module discovery and symbol queries preserve paging arguments", async (t) => {
  const ws = await frida(t);
  await ws.request("attach", { processId: 42 });
  assert.equal(
    (await ws.request("modules", { startModule: 3, moduleCount: 2 }))
      .totalModules,
    1,
  );
  assert.equal(
    (
      await ws.request("fridaSymbols", {
        module: "app",
        query: "probe",
        limit: 4,
      })
    ).symbols[0].address,
    "0x100",
  );
  assert.deepEqual(trace(ws).find((x) => x.action === "modules")!.args, {
    start: 3,
    count: 2,
  });
});
test("frida: child gating follows owned children and failed reverse startup resumes the child", async (t) => {
  const ws = await frida(t, {
    children: [
      { pid: 72, parentPid: 999 },
      { pid: 73, parentPid: 42, path: "/worker" },
    ],
  });
  const configurations: Json[] = [];
  ws.dap.onReverseRequest("startDebugging", async (args: Json) => {
    configurations.push(args);
    throw new Error("injected child startup failure");
  });
  await ws.request("attach", { processId: 42, followChildren: true });
  await until(() =>
    trace(ws).some((x) => x.action === "resume" && x.args.pid === 73),
  );
  assert.equal(configurations.length, 1);
  assert.equal(configurations[0].configuration.processId, 73);
  assert.equal(configurations[0].configuration.__fridaGated, true);
  assert.equal(configurations[0].configuration.followChildren, true);
  assert(!trace(ws).some((x) => x.action === "resume" && x.args.pid === 72));
});
test("frida: child attach configures without releasing a gate owned by the parent connection", async (t) => {
  const ws = await frida(t);
  await ws.request("attach", { processId: 73, __fridaGated: true });
  assert(!trace(ws).some((x) => x.action === "resume"));
  await ws.request("setFunctionBreakpoints", {
    breakpoints: [{ name: "probe" }],
  });
  await ws.request("configurationDone");
  const records = trace(ws);
  assert(records.some((x) => x.action === "breakpoints"));
  assert(!records.some((x) => x.action === "resume"));
});

test("frida: authenticated TCP children share the gate owner and close with the parent", async (t) => {
  const ws = await frida(t, { children: [{ pid: 73, parentPid: 42 }] });
  let child: any;
  ws.dap.onReverseRequest("startDebugging", async (args: Json) => {
    const cfg = args.configuration;
    child = await DapClient.connect({
      adapter: {
        name: "frida",
        command: process.execPath,
        resolvedCommand: process.execPath,
        args: [],
        transport: "stdio",
      },
      cwd: ws.root,
      host: "127.0.0.1",
      port: cfg.__fridaPort,
    });
    await child.initialize({ adapterID: "frida" });
    await assert.rejects(
      child.sendRequest("attach", { processId: 73, __fridaToken: "bad" }),
      /Invalid.*token/,
    );
    await assert.rejects(child.sendRequest("fridaScripts", {}), /Authenticate/);
    await child.sendRequest("attach", cfg);
    await child.sendRequest("setFunctionBreakpoints", {
      breakpoints: [{ name: "probe" }],
    });
    await child.sendRequest("configurationDone", {});
    return {};
  });
  await ws.request("attach", { processId: 42, followChildren: true });
  await until(() =>
    trace(ws).some((x) => x.action === "resume" && x.args.pid === 73),
  );
  assert.equal(trace(ws).filter((x) => x.action === "local").length, 1);
  assert.equal(
    (await child.sendRequest("evaluate", { expression: "42" })).result,
    "global:42",
  );
  let execRequests = 0;
  child.onReverseRequest("startDebugging", async () => {
    execRequests++;
    throw new Error("injected exec startup failure");
  });
  await ws.request("evaluate", { expression: "emit-exec" });
  await until(() => execRequests === 1);
  await ws.request("evaluate", { expression: "emit-exec" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(execRequests, 1);
  assert.deepEqual(
    JSON.parse(
      (await ws.request("evaluate", { expression: "handler-counts" })).result,
    ),
    { output: 2, childAdded: 2 },
  );
  await child.sendRequest("disconnect", {});
  await child.dispose();
  await until(
    async () =>
      JSON.parse(
        (await ws.request("evaluate", { expression: "handler-counts" })).result,
      ).output === 1,
  );
  assert.deepEqual(
    JSON.parse(
      (await ws.request("evaluate", { expression: "handler-counts" })).result,
    ),
    { output: 1, childAdded: 1 },
  );
  await ws.request("disconnect");
  assert(trace(ws).some((x) => x.action === "detach" && x.args.pid === 73));
});

test("frida: a mismatched native attachment cannot detach or kill the returned PID", async (t) => {
  const ws = await frida(t, { returnPid: 42 });
  await assert.rejects(ws.request("attach", { processId: 73 }), /expected 73/);
  assert(!trace(ws).some((x) => x.action === "detach" || x.action === "kill"));
});

test("frida: an unexpected detach retains the spawned PID for explicit cleanup", async (t) => {
  const ws = await frida(t);
  await ws.request("launch", { program: "/target" });
  await ws.request("configurationDone");
  await ws.request("evaluate", { expression: "detach-unexpected" });
  await ws.request("disconnect", { terminateDebuggee: true });
  assert.deepEqual(
    trace(ws)
      .filter((x) => x.action === "kill")
      .map((x) => x.args.pid),
    [71],
  );
});
