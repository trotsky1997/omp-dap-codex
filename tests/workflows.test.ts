import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, statSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { broker, workspace, trace, until } from "./helpers.ts";
import {
  WorkflowStore,
  readJson,
  redact,
  Recording,
  queryRecording,
} from "../dist/workflow-store.js";
import { diffSnapshots } from "../dist/inspection.js";

const variables = {
  41: [{ name: "item", value: "Object", variablesReference: 42 }],
  42: [{ name: "count", value: "1", type: "int", variablesReference: 0 }],
};

test("exception triage rejects ordinary stops and stale cached reports without adapter reads", async (t) => {
  const ws = broker(t, { variables: [] });
  await ws.launch();
  await ws.stop((await ws.request("continue")).afterCursor);
  const session = ws.dap.get("default"),
    before = trace(ws).length;
  await assert.rejects(ws.dap.call("exception"), {
    code: "NOT_EXCEPTION_STOP",
  });
  assert.equal(trace(ws).length, before);
  session.lastException = {
    revision: session.stateRevision,
    info: { exceptionId: "stale" },
  };
  session.state = "running";
  await assert.rejects(ws.dap.call("exception"), (error: any) => {
    assert.equal(error.code, "NOT_STOPPED");
    assert.equal(
      error.nextCommand,
      `codex-dap events --session default --after ${session.cursor} --event stopped exited terminated --wait 10 --json`,
    );
    return true;
  });
  assert.equal(trace(ws).length, before);
});

test("a profile name collision preserves the existing session and its target", async (t) => {
  const ws = broker(t);
  await ws.launch();
  const session = ws.dap.get("default"),
    pid = session.client.proc.pid;
  await ws.dap.call("profile", { action: "save", name: "saved" });
  await assert.rejects(
    ws.dap.call("profile", { action: "run", name: "saved" }),
    { code: "SESSION_EXISTS" },
  );
  assert(
    ws.dap.sessions.has("default"),
    "The original session must remain available",
  );
  assert.equal(ws.dap.get("default"), session);
  assert.equal(session.cancelled, false);
  assert.equal(session.client.proc.pid, pid);
  assert.equal(session.alive(), true);
});

test("failed profile breakpoint replay closes its new target and preserves other sessions", async (t) => {
  const ws = broker(t, { failBreakpointCall: 1 });
  await ws.launch({ session: "keeper" });
  await ws.dap.call("profile", {
    action: "save",
    name: "saved",
    session: "keeper",
  });
  const profile = ws.dap.workflows.store.load("profiles", "saved");
  profile.breakpoints = [
    [
      "setBreakpoints",
      { source: { path: join(ws.root, "app.rs") }, breakpoints: [{ line: 3 }] },
    ],
  ];
  ws.dap.workflows.store.save("profiles", "saved", profile, true);
  await assert.rejects(
    ws.dap.call("profile", { action: "run", name: "saved", session: "new" }),
    /injected breakpoint/,
  );
  assert.deepEqual(
    (await ws.dap.call("sessions")).map((item: any) => item.name),
    ["keeper"],
  );
  assert.equal(ws.dap.get("keeper").alive(), true);
});
test("saved snapshots materialize a bounded tree and diff stable paths after resume", async (t) => {
  const ws = broker(t, { variablesByReference: variables });
  await ws.launch();
  await ws.stop((await ws.request("continue")).afterCursor);
  const snapshot = await ws.dap.call("snapshot-save", {
    name: "before",
    timeout: 1,
  });
  assert.equal(snapshot.nodes[1].path, "/Locals/item/count");
  assert.equal(snapshot.complete, true);
  assert(!JSON.stringify(snapshot).includes("variablesReference"));
  await ws.request("fixtureVariables", {
    variablesByReference: {
      ...variables,
      42: [{ name: "count", value: "2", type: "int" }],
    },
  });
  await ws.stop((await ws.request("next")).afterCursor);
  const diff = await ws.dap.call("snapshot-diff", {
    name: "before",
    timeout: 1,
  });
  assert.equal(diff.changes[0].path, "/Locals/item/count");
  assert.equal(diff.changes[0].after.value, "2");
  await ws.dap.call("snapshot-save", { name: "after", timeout: 1 });
  await ws.dap.call("terminate");
  assert.equal(
    (await ws.dap.call("snapshot-diff", { name: "before", against: "after" }))
      .changes.length,
    1,
  );
  assert.deepEqual(await ws.dap.call("snapshot-list"), ["after", "before"]);
  assert.deepEqual(
    (
      await ws.dap.call("snapshot-diff", {
        name: "before",
        against: "after",
        ignore: ["/Locals/item"],
      })
    ).changes,
    [],
  );
  assert.equal(
    (await ws.dap.call("snapshot-forget", { name: "before" })).removed,
    "before",
  );
});
test("snapshot limits, cycles and shortened values explicitly leave coverage gaps", async (t) => {
  const ws = broker(t, {
    variablesByReference: {
      41: [
        { name: "long", value: "x".repeat(800), variablesReference: 41 },
        { name: "hidden", value: "2" },
      ],
    },
  });
  await ws.launch();
  await ws.stop((await ws.request("continue")).afterCursor);
  const first = await ws.dap.call("snapshot-save", {
    name: "small",
    limit: 1,
    timeout: 1,
  });
  assert.equal(first.nodes.length, 1);
  assert.equal(first.nodes[0].value.length, 512);
  assert.equal(first.complete, false);
  const diff = await ws.dap.call("snapshot-diff", {
    name: "small",
    timeout: 1,
  });
  assert(diff.unknown.includes("/Locals/long"));
  assert.equal(
    diff.changes.filter((row: any) => row.kind === "added").length,
    0,
  );
  assert.equal(diff.complete, false);
});
test("capture rejects mixed stops and invalid budgets", async (t) => {
  const ws = broker(t, { variables: [], stopDuringStack: true });
  await ws.launch();
  await ws.stop((await ws.request("continue")).afterCursor);
  await assert.rejects(
    ws.dap.call("snapshot-save", { name: "changed", timeout: 1 }),
    { code: "SNAPSHOT_CHANGED" },
  );
  await assert.rejects(
    ws.dap.call("snapshot-save", { name: "bad", nodes: -1 }),
    /integer/,
  );
});
test("all-thread collection folds matching stacks and keeps unsupported-thread errors", async (t) => {
  const ws = broker(t, {
    threads: [{ id: 7 }, { id: 8 }, { id: 9 }],
    stackErrors: { 9: "thread unavailable" },
  });
  await ws.launch();
  await ws.stop((await ws.request("continue")).afterCursor);
  const result = await ws.dap.call("threads-snapshot", { timeout: 1 });
  assert.equal(result.groups.length, 1);
  assert.equal(result.groups[0].threads.length, 2);
  assert.equal(result.errors[0].thread.id, 9);
  assert.equal(result.truncated, false);
  assert.equal(
    (await ws.dap.call("threads-snapshot", { limit: 1, timeout: 1 })).truncated,
    true,
  );
});
test("exception filters are validated and auto triage preserves exception causes", async (t) => {
  const ws = broker(t, {
    variables: [],
    capabilities: {
      supportsExceptionInfoRequest: true,
      exceptionBreakpointFilters: [{ filter: "raised", label: "Raised" }],
    },
    replyBodiesOnce: {
      exceptionInfo: {
        exceptionId: "Outer",
        details: { message: "outer", innerException: [{ message: "inner" }] },
      },
    },
  });
  await ws.launch();
  await ws.stop((await ws.request("continue")).afterCursor);
  assert.equal(
    (await ws.dap.call("exception-filters")).filters[0].filter,
    "raised",
  );
  await assert.rejects(
    ws.dap.call("catch", { filters: ["typo"] }),
    /Unknown exception filter/,
  );
  await ws.dap.call("catch", { filters: ["raised"], auto: true, timeout: 1 });
  ws.dap.get("default").record({
    seq: 0,
    type: "event",
    event: "stopped",
    body: { reason: "exception", threadId: 7 },
  });
  await until(() => !!ws.dap.get("default").lastException);
  const report = await ws.dap.call("exception");
  assert.equal(report.info.details.innerException[0].message, "inner");
  assert.equal(
    trace(ws).filter((row) => row.command === "exceptionInfo").length,
    1,
  );
});
test("profiles restart breakpoints and resolve named watches without reusing native IDs", async (t) => {
  const ws = broker(t, {
    variables: [{ name: "counter", value: "1" }],
    capabilities: { supportsDataBreakpoints: true },
  });
  await ws.launch();
  await ws.stop((await ws.request("continue")).afterCursor);
  await ws.request("setBreakpoints", {
    source: { path: join(ws.root, "entry.ts") },
    breakpoints: [{ line: 4 }],
  });
  await ws.dap.call("watch", { name: "counter", timeout: 1 });
  await ws.dap.call("watch", {
    name: "0x1000:4",
    memoryReference: "0x1000",
    bytes: 4,
    timeout: 1,
  });
  await ws.dap.call("profile", { action: "save", name: "sample" });
  const saved = await ws.dap.call("profile", {
    action: "show",
    name: "sample",
    raw: true,
  });
  assert.equal(saved.watches[0].name, "counter");
  assert.equal(saved.skippedWatches.length, 1);
  const oldPid = ws.dap.get("default").client.proc.pid;
  const result = await ws.dap.call("restart", { timeout: 1 });
  assert.equal(result.restoredBreakpoints, 1);
  assert.equal(result.pendingWatches, 1);
  await ws.stop((await ws.request("continue")).afterCursor);
  await until(() => ws.dap.get("default").dataWatches.size === 1);
  assert.notEqual(ws.dap.get("default").client.proc.pid, oldPid);
  assert.equal(
    trace(ws).filter((row) => row.command === "setBreakpoints").length,
    2,
  );
});

test("watch restoration waits past entry and a temporarily unavailable variable", async (t) => {
  const ws = broker(t, {
    capabilities: { supportsDataBreakpoints: true },
    replyBodiesOnce: {
      dataBreakpointInfo: { dataId: null, description: "not initialized" },
    },
  });
  await ws.launch();
  await ws.stop((await ws.request("continue")).afterCursor);
  const session = ws.dap.get("default");
  session.pendingWatches = [{ name: "counter" }];
  const stopped = (reason: string) =>
    session.record({
      seq: 0,
      type: "event",
      event: "stopped",
      body: { reason, threadId: 7 },
    });
  stopped("entry");
  await session.queue;
  assert.equal(session.pendingWatches.length, 1);
  assert.equal(session.dataWatches.size, 0);
  stopped("breakpoint");
  await session.queue;
  assert.equal(session.pendingWatches.length, 1);
  assert.equal(session.watchRestoreErrors[0].pending, true);
  stopped("breakpoint");
  await session.queue;
  assert.equal(session.pendingWatches.length, 0);
  assert.equal(session.dataWatches.size, 1);
  assert.deepEqual(session.watchRestoreErrors, []);
});
test("JSONC imports preview substitutions and preserve private environment values", async (t) => {
  const ws = broker(t),
    file = join(ws.root, "launch.json");
  writeFileSync(
    file,
    '{ // comment\n "configurations": [{"name":"Python App","type":"debugpy","request":"launch","program":"${workspaceFolder}/app.py","env":{"TOKEN":"private"},},],}',
  );
  const preview = await ws.dap.call("profile", { action: "import", file });
  assert.equal(
    preview.profiles[0].profile.args.launchArguments.env,
    "[REDACTED]",
  );
  assert.deepEqual(await ws.dap.call("profile", { action: "list" }), []);
  await ws.dap.call("profile", { action: "import", file, apply: true });
  const stored = await ws.dap.call("profile", {
    action: "show",
    name: "Python-App",
    raw: true,
  });
  assert.equal(stored.args.program, join(ws.root, "app.py"));
  assert.equal(stored.args.launchArguments.env.TOKEN, "private");
  writeFileSync(
    file,
    '{"configurations":[{"name":"bad","type":"debugpy","request":"launch","program":"${command:pick}"}]}',
  );
  assert.equal(
    (await ws.dap.call("profile", { action: "import", file })).errors.length,
    1,
  );
});
test("private stores refuse traversal, overwrites and malformed JSONC without corrupting strings", (t) => {
  const ws = workspace(t),
    store = new WorkflowStore(ws.root);
  for (const name of ["..", ".", "a/b", "", "x".repeat(65)])
    assert.throws(() => store.save("profiles", name, {}));
  assert.throws(
    () =>
      store.save("profiles", "oversized", {
        value: "x".repeat(8 * 1024 * 1024),
      }),
    /8 MiB/,
  );
  store.save("profiles", "safe", { url: "https://example.test/a//b" });
  assert.throws(() => store.save("profiles", "safe", {}), /EEXIST/);
  assert.equal(statSync(store.path("profiles", "safe")).mode & 0o777, 0o600);
  const file = join(ws.root, "comment.json");
  writeFileSync(
    file,
    '{"url":"https://example.test/a//b","quoted":"\\\"/*x*/",/*c*/}',
  );
  assert.equal(readJson(file, true).url, "https://example.test/a//b");
});
test("recording persists beyond the event ring, redacts credentials, exports and queries offline", async (t) => {
  const ws = broker(t);
  await ws.launch();
  const recording = await ws.dap.call("record", {
    action: "start",
    name: "trace",
    maxBytes: 1024 * 1024,
  });
  for (let i = 0; i < 350; i++)
    ws.dap.get("default").record({
      seq: i,
      type: "event",
      event: "output",
      body: { output: `TOKEN=secret-${i}` },
    });
  await ws.request("echo", {
    APIKEY: "hidden",
    env: { PASSWORD: "PRIVATE_VALUE_123" },
  });
  await ws.dap.call("record", { action: "stop" });
  await ws.dap.call("terminate");
  const text = readFileSync(recording.file, "utf8");
  assert(!text.includes("secret-"));
  assert(!text.includes("hidden"));
  assert(!text.includes("PRIVATE_VALUE_123"));
  const page = await ws.dap.call("record", {
    action: "query",
    file: recording.file,
    event: "output",
    limit: 500,
  });
  assert.equal(page.entries.length, 350);
  const out = join(ws.root, "export.json");
  await ws.dap.call("record", {
    action: "export",
    file: recording.file,
    output: out,
  });
  assert(JSON.parse(readFileSync(out, "utf8")).entries.length > 350);
  const exported = await ws.dap.call("record", {
    action: "query",
    file: out,
    event: "output",
    limit: 500,
  });
  assert.equal(exported.entries.length, 350);
  const pretty = join(ws.root, "export-pretty.json");
  writeFileSync(
    pretty,
    JSON.stringify(JSON.parse(readFileSync(out, "utf8")), null, 2),
  );
  const first = queryRecording(pretty, { event: "output", limit: 10 });
  const second = queryRecording(pretty, {
    event: "output",
    limit: 10,
    after: first.next,
  });
  assert.equal(second.entries.length, 10);
  assert(second.entries[0].seq > first.next);
  await assert.rejects(
    ws.dap.call("record", {
      action: "export",
      file: recording.file,
      output: out,
    }),
    /EEXIST/,
  );
});

test("recording queries reject unknown formats and invalid sequence rows", (t) => {
  const ws = workspace(t),
    file = join(ws.root, "invalid-recording");
  for (const text of [
    "",
    "{",
    "{}",
    JSON.stringify({ format: "unknown", entries: [] }),
    JSON.stringify({ format: "codex-dap-recording", entries: [{}] }),
    '{"seq":2,"kind":"event"}\n{"seq":1,"kind":"event"}\n',
  ]) {
    writeFileSync(file, text);
    assert.throws(() => queryRecording(file), { code: "INVALID_RECORDING" });
  }
});
test("recording byte caps close cleanly and cleanup only owns its sessions", async (t) => {
  const ws = broker(t),
    store = new WorkflowStore(ws.root),
    file = store.path("recordings", "small", ".jsonl");
  const record = new Recording(file, 4096, {});
  for (let i = 0; i < 100; i++)
    record.add("event", { output: "x".repeat(100) });
  assert.equal(record.status().reason, "byte-limit");
  assert(statSync(file).size <= 4096);
  assert.equal(queryRecording(file).entries.at(-1)?.kind, "end");
  await ws.launch();
  await ws.launch({ session: "owned", owner: "trial" });
  await ws.launch({ session: "other", owner: "other-trial" });
  await ws.dap.call("record", {
    action: "start",
    session: "default",
    name: "owned-record",
    owner: "trial",
  });
  await ws.dap.call("workflow-cleanup", { owner: "trial" });
  assert.deepEqual(
    (await ws.dap.call("sessions")).map((s: any) => s.name),
    ["default", "other"],
  );
  assert.equal(
    (await ws.dap.call("record", { action: "status" })).active,
    false,
  );
});
test("redaction and truncated snapshot comparison report honest coverage", () => {
  assert.equal(
    redact({
      Authorization: "Bearer secret",
      APIKEY: "secret",
      text: "TOKEN=secret",
    }).text,
    "TOKEN=[REDACTED]",
  );
  const result = diffSnapshots(
    { nodes: [], gaps: ["/Locals"] },
    { nodes: [{ path: "/Locals/missing", value: "1" }], gaps: [] },
  );
  assert.deepEqual(result.changes, []);
  assert.deepEqual(result.unknown, ["/Locals/missing"]);
  assert.equal(result.complete, false);
});

test("profile persistence preserves existing data and removes partial files on disk failure", (t) => {
  const ws = workspace(t),
    store = new WorkflowStore(ws.root);
  store.save("profiles", "existing", { value: "safe" });
  const original = fs.writeFileSync;
  t.mock.method(
    fs,
    "writeFileSync",
    (...args: Parameters<typeof fs.writeFileSync>) => {
      if (String(args[0]).endsWith(".tmp"))
        throw Object.assign(new Error("injected disk full"), {
          code: "ENOSPC",
        });
      return original(...args);
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.throws(
    () => store.save("profiles", "existing", { value: "lost" }, true),
    /disk full/,
  );
  assert.deepEqual(store.load("profiles", "existing"), { value: "safe" });
  assert.throws(() => store.save("profiles", "new", {}), /disk full/);
  assert.deepEqual(store.list("profiles"), ["existing"]);
});
