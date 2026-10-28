import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../dist/cli.js";
import { call, stateFile } from "../dist/ipc.js";
import { version, quote } from "../dist/config.js";
import { CommandError } from "../dist/errors.js";
import type { Json } from "../src/dap/types.js";
import { adapter, trace, until, workspace } from "./helpers.ts";

function app(t: TestContext, options: Json = {}) {
  const ws = workspace(t),
    lines: string[] = [],
    notices: string[] = [];
  t.mock.method(process, "cwd", () => ws.root);
  t.mock.method(console, "log", (...values: unknown[]) => {
    lines.push(values.join(" "));
  });
  t.mock.method(console, "error", (...values: unknown[]) => {
    notices.push(values.join(" "));
  });
  const missing = Object.fromEntries(
    ["lldb-dap", "gdb", "debugpy", "js-debug", "dlv", "frida"].map((name) => [
      name,
      { command: join(ws.root, "missing-" + name) },
    ]),
  );
  writeFileSync(
    join(ws.home, "dap.json"),
    JSON.stringify({
      adapters: { ...missing, instrumented: adapter(ws, options) },
    }),
  );
  ws.cleanup.push(async () => {
    const file = stateFile(ws.root);
    const pid = existsSync(file)
      ? JSON.parse(readFileSync(file, "utf8")).pid
      : undefined;
    await call(ws.root, "shutdown", {}, false);
    await until(() => !existsSync(file));
    if (pid)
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
  const invoke = async (args: string[]) => {
    lines.length = 0;
    notices.length = 0;
    const code = await run(args);
    const output = [...lines];
    let json: any;
    try {
      json = JSON.parse(output[0]);
    } catch {}
    return { code, output, json, notices: [...notices] };
  };
  const launch = () =>
    invoke([
      "launch",
      "--adapter",
      "instrumented",
      "--program",
      process.execPath,
      "--session",
      "trial",
      "--apply",
    ]);
  return { ...ws, invoke, launch };
}

test("CLI: profile collision recovery preserves the live session and avoids a destructive retry", async (t) => {
  const ws = app(t);
  await ws.launch();
  await ws.invoke(["profile", "save", "saved", "--session", "trial", "--json"]);
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const child = spawnSync(
    process.execPath,
    [
      cli,
      "profile",
      "run",
      "saved",
      "--session",
      "trial",
      "--apply",
      "--fields",
      "error.code,error.nextCommand",
    ],
    { cwd: ws.root, env: process.env, encoding: "utf8", timeout: 5000 },
  );
  assert.equal(child.status, 1);
  const output = JSON.parse(child.stdout);
  assert.equal(output.error.code, "SESSION_EXISTS");
  assert.match(output.error.nextCommand, /sessions --fields/);
  assert(!output.error.nextCommand.includes("terminate"));
  const sessions = (
    await ws.invoke(["sessions", "--fields", "name,adapterAlive"])
  ).json;
  assert.deepEqual(sessions, [{ name: "trial", adapterAlive: true }]);
});

test("CLI: a profile run explains how to complete startup on stderr in JSON mode", async (t) => {
  const ws = app(t);
  await ws.launch();
  await ws.invoke(["profile", "save", "saved", "--session", "trial", "--json"]);
  const started = await ws.invoke([
    "profile",
    "run",
    "saved",
    "--session",
    "replay",
    "--apply",
    "--json",
  ]);
  assert.equal(started.code, 0);
  assert.equal(started.json.name, "replay");
  assert.equal(Object.hasOwn(started.json, "capabilities"), false);
  assert(
    started.notices.some(
      (line) =>
        line.includes("continue --session replay --json --apply") &&
        line.includes("configuration"),
    ),
  );
  const raw = await ws.invoke([
    "profile",
    "run",
    "saved",
    "--session",
    "raw-replay",
    "--apply",
    "--raw",
    "--json",
  ]);
  assert.equal(raw.json.capabilities.supportsConfigurationDoneRequest, true);
});

test("CLI: recipe previews without a broker, executes references/assertions and cleans only owned sessions", async (t) => {
  const ws = app(t, { variables: [{ name: "counter", value: "1" }] }),
    file = join(ws.root, "recipe.json");
  writeFileSync(
    file,
    JSON.stringify({
      steps: [
        {
          id: "launch",
          argv: [
            "launch",
            "--adapter",
            "instrumented",
            "--program",
            process.execPath,
            "--session",
            "owned",
          ],
        },
        { id: "go", argv: ["continue", "--session", "owned"] },
        {
          id: "stop",
          argv: [
            "events",
            "--session",
            "owned",
            "--after",
            { $ref: "go.afterCursor" },
            "--event",
            "stopped",
            "--wait",
            "1",
          ],
          expect: [{ path: "0.event", equals: "stopped" }],
        },
        {
          id: "snapshot",
          argv: [
            "snapshot-save",
            "before",
            "--session",
            "owned",
            "--fields",
            "nodes.value",
          ],
          expect: [{ path: "nodes.0.value", equals: "1" }],
        },
      ],
    }),
  );
  assert.equal(
    (await ws.invoke(["recipe", file, "--json"])).json.preview,
    true,
  );
  assert.equal(existsSync(stateFile(ws.root)), false);
  await ws.launch();
  const result = await ws.invoke(["recipe", file, "--apply", "--json"]);
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(result.json.completed, 4);
  assert.deepEqual((await ws.invoke(["sessions", "--fields", "name"])).json, [
    { name: "trial" },
  ]);
});
test("CLI: failed recipe assertions still remove the owned debugger", async (t) => {
  const ws = app(t),
    file = join(ws.root, "bad.json");
  writeFileSync(
    file,
    JSON.stringify({
      steps: [
        {
          id: "launch",
          argv: [
            "launch",
            "--adapter",
            "instrumented",
            "--program",
            process.execPath,
          ],
          expect: [{ path: "name", equals: "wrong" }],
        },
      ],
    }),
  );
  const result = await ws.invoke(["recipe", file, "--apply", "--json"]);
  assert.equal(result.code, 1);
  assert.equal(result.json.steps[0].error.code, "ASSERTION_FAILED");
  assert.deepEqual((await ws.invoke(["sessions", "--json"])).json, []);
});

test("CLI: compact recipe projections preserve the failed step and cause", async (t) => {
  const ws = app(t),
    file = join(ws.root, "failure.json");
  writeFileSync(
    file,
    JSON.stringify({
      steps: [
        {
          id: "check",
          argv: ["sessions"],
          expect: [{ path: "length", equals: 99 }],
        },
      ],
    }),
  );
  const failed = await ws.invoke([
    "recipe",
    file,
    "--apply",
    "--fields",
    "success,completed,total",
  ]);
  assert.equal(failed.code, 1);
  assert.equal(failed.json.success, false);
  assert.equal(failed.json.error?.code, "ASSERTION_FAILED");
  assert.equal(failed.json.error.stepId, "check");
  const selected = await ws.invoke([
    "recipe",
    file,
    "--apply",
    "--fields",
    "error.code",
  ]);
  assert.deepEqual(selected.json, { error: { code: "ASSERTION_FAILED" } });
});
test("CLI: persistent JSONL preserves JSON envelopes, field selection and per-row apply guards", async (t) => {
  const ws = app(t),
    cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const input = [
    { id: "before", argv: ["sessions", "--fields", "name"] },
    {
      id: "denied",
      argv: [
        "launch",
        "--adapter",
        "instrumented",
        "--program",
        process.execPath,
      ],
    },
    { id: "after", argv: ["sessions"] },
    { id: "version", argv: ["--version"] },
  ]
    .map((row) => JSON.stringify(row))
    .join("\n");
  const child = spawnSync(process.execPath, [cli, "session", "--stdio"], {
    cwd: ws.root,
    env: process.env,
    input,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(child.status, 0, child.stderr);
  const rows = child.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(rows.length, 4);
  assert.equal(rows[1].error.code, "APPLY_REQUIRED");
  assert.deepEqual(rows[2].result, []);
  assert.match(rows[3].result.text, /codex-dap/);
  assert.equal(existsSync(stateFile(ws.root)), false);
});

function binary(ws: ReturnType<typeof app>, argv: string[]) {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("../dist/cli.js", import.meta.url)), ...argv],
    {
      cwd: ws.root,
      env: process.env,
      encoding: "utf8",
      timeout: 15000,
    },
  );
  assert.equal(result.error, undefined);
  return {
    code: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    json: result.stdout.trim() ? JSON.parse(result.stdout) : undefined,
  };
}

test("CLI: Frida changes require apply and read-only discovery never starts an absent broker", async (t) => {
  const ws = app(t);
  const file = join(ws.root, "hook.js");
  writeFileSync(file, "send('hello')");
  for (const argv of [
    ["trace", "probe"],
    ["untrace", "tr1"],
    ["script-load", file],
    ["script-unload", "probe"],
    ["memory-write", "0x1000", "--data", "00"],
    ["memory-forget", "before"],
    ["set-function-breakpoints", "--breakpoints-json", "[]"],
  ])
    await assert.rejects(
      ws.invoke([...argv, "--json"]),
      (e: any) => e.code === "APPLY_REQUIRED",
    );
  for (const argv of [
    ["traces"],
    ["scripts"],
    ["modules"],
    ["symbols", "--module", "app"],
    ["memory-read", "0x1000"],
    ["trace-results", "tr1"],
  ])
    await assert.rejects(
      ws.invoke([...argv, "--json"]),
      (e: any) => e.code === "SESSION_NOT_FOUND",
    );
  assert.equal(existsSync(stateFile(ws.root)), false);
});

test("CLI: watch registration is guarded, compact, projected and removable", async (t) => {
  const ws = app(t, {
    earlyStop: true,
    capabilities: { supportsDataBreakpoints: true },
  });
  await ws.launch();
  const before = trace(ws).length;
  assert.equal(
    binary(ws, ["watch", "value", "--session", "trial", "--json"]).json.error
      .code,
    "APPLY_REQUIRED",
  );
  assert.equal(trace(ws).length, before);
  const watch = await ws.invoke([
    "watch",
    "value",
    "--session",
    "trial",
    "--apply",
    "--json",
  ]);
  assert.equal(watch.json.body.watch.id, "w1");
  assert.equal(watch.json.body.watch.dataId, undefined);
  const projected = await ws.invoke([
    "watches",
    "--session",
    "trial",
    "--fields",
    "id,verified",
  ]);
  assert.deepEqual(projected.json, [{ id: "w1", verified: true }]);
  const raw = await ws.invoke([
    "watches",
    "--session",
    "trial",
    "--raw",
    "--json",
  ]);
  assert.equal(raw.json[0].dataId, "address:value");
  await ws.invoke(["unwatch", "w1", "--session", "trial", "--apply", "--json"]);
  assert.deepEqual(
    (await ws.invoke(["watches", "--session", "trial", "--json"])).json,
    [],
  );
});

test("CLI: terminal/follow flags reach launch, literal input uses stdin and EOF is guarded", async (t) => {
  const ws = app(t, { earlyStop: true });
  await ws.invoke([
    "launch",
    "--adapter",
    "instrumented",
    "--program",
    process.execPath,
    "--terminal",
    "pipe",
    "--follow-children",
    "--session",
    "trial",
    "--apply",
    "--json",
  ]);
  const reverse = await ws.invoke([
    "request",
    "reverse",
    "--arguments",
    JSON.stringify({
      command: "runInTerminal",
      arguments: { args: [process.execPath, "-e", "process.stdin.resume()"] },
    }),
    "--session",
    "trial",
    "--apply",
    "--json",
  ]);
  assert.equal(reverse.json.body.success, true);
  assert.equal(
    (await ws.invoke(["sessions", "--json"])).json[0].followChildren,
    true,
  );
  const terminal = await ws.invoke([
    "terminal",
    "--session",
    "trial",
    "--fields",
    "id,mode,session",
  ]);
  assert.deepEqual(terminal.json, [
    { id: "t1", mode: "pipe", session: "trial" },
  ]);
  assert.equal(
    binary(ws, ["input", "--eof", "--session", "trial", "--json"]).json.error
      .code,
    "APPLY_REQUIRED",
  );
  const input = await ws.invoke([
    "input",
    "你好",
    "--no-newline",
    "--eof",
    "--session",
    "trial",
    "--apply",
    "--json",
  ]);
  assert.equal(input.json.writtenBytes, Buffer.byteLength("你好"));
  assert.equal(input.json.eofSent, true);
  assert(!JSON.stringify(input.json).includes("你好"));
});

test("CLI: snapshot projects a coherent stopped scene; run-to is apply guarded", async (t) => {
  const ws = app(t, {
    variables: [{ name: "x", value: "42", variablesReference: 0 }],
  });
  await ws.launch();
  const control = await ws.invoke([
    "continue",
    "--session",
    "trial",
    "--apply",
    "--json",
  ]);
  await ws.invoke([
    "events",
    "--session",
    "trial",
    "--after",
    String(control.json.afterCursor),
    "--event",
    "stopped",
    "--wait",
    "1",
    "--json",
  ]);
  const snapshot = await ws.invoke([
    "snapshot",
    "--session",
    "trial",
    "--fields",
    "body.frameId,body.locals.variables.name,body.locals.variables.value",
  ]);
  assert.deepEqual(snapshot.json, {
    body: { frameId: 10, locals: { variables: [{ name: "x", value: "42" }] } },
  });
  const before = trace(ws).length;
  const denied = binary(ws, [
    "run-to",
    "--session",
    "trial",
    "--file",
    "a.ts",
    "--line",
    "8",
    "--json",
  ]);
  assert.equal(denied.json.error.code, "APPLY_REQUIRED");
  assert.equal(trace(ws).length, before);
  const arrived = await ws.invoke([
    "run-to",
    "--session",
    "trial",
    "--file",
    "a.ts",
    "--line",
    "8",
    "--wait",
    "1",
    "--apply",
    "--json",
  ]);
  assert.equal(arrived.code, 0);
  assert.equal(arrived.json.body.outcome, "target");
});

test("CLI: module launch preserves module identity, arguments and cwd on the wire", async (t) => {
  const ws = app(t);
  const launched = await ws.invoke([
    "launch",
    "--adapter",
    "instrumented",
    "--module",
    "pytest",
    "--args-json",
    '["tests/a.py::test_case","-q"]',
    "--apply",
    "--json",
  ]);
  assert.equal(launched.json.module, "pytest");
  assert.equal(launched.json.program, null);
  await ws.invoke(["continue", "--apply"]);
  const parameters = trace(ws).find((m) => m.command === "launch")?.arguments;
  assert.equal(parameters.module, "pytest");
  assert.equal(parameters.program, undefined);
  assert.equal(parameters.cwd, ws.root);
  assert.deepEqual(parameters.args, ["tests/a.py::test_case", "-q"]);
  const before = trace(ws).length;
  for (const flags of [
    [],
    ["--module", "pytest", "--program", process.execPath],
    ["--module", " "],
  ])
    await assert.rejects(
      ws.invoke(["launch", "--adapter", "instrumented", ...flags, "--apply"]),
      /program|module|--module/,
    );
  assert.equal(trace(ws).length, before);
});

test("CLI: pytest selection becomes module launch and invalid runner flags cannot execute", async (t) => {
  const ws = app(t);
  const before = trace(ws).length;
  const denied = binary(ws, ["test", "cargo", "case", "--json"]);
  assert.equal(denied.json.error.code, "APPLY_REQUIRED");
  for (const args of [
    ["test", "pytest", "case", "--lib"],
    ["test", "cargo", "case", "--lib", "--test-target", "suite"],
    ["test", "cargo", "case", "--name", "x"],
    ["test", "unknown", "case"],
  ])
    await assert.rejects(
      ws.invoke([...args, "--apply"]),
      /Cargo|runner|test|vitest/,
    );
  assert.equal(trace(ws).length, before);
  const launched = await ws.invoke([
    "test",
    "pytest",
    "tests/a.py::case[value with spaces]",
    "--adapter",
    "instrumented",
    "--args-json",
    '["-q"]',
    "--apply",
    "--json",
  ]);
  assert.equal(launched.json.test.runner, "pytest");
  await ws.invoke(["continue", "--apply"]);
  const parameters = trace(ws).find((m) => m.command === "launch")?.arguments;
  assert.equal(parameters.module, "pytest");
  assert.equal(parameters.program, undefined);
  assert.deepEqual(parameters.args, [
    "tests/a.py::case[value with spaces]",
    "-s",
    "-q",
  ]);
});

test("CLI: fields project nested arrays after previews without changing requests", async (t) => {
  const variables = [
    {
      name: "long",
      value: "x".repeat(1600),
      type: "str",
      variablesReference: 42,
    },
    { name: "short", value: "ok", type: "str", variablesReference: 0 },
  ];
  const ws = app(t, { variables });
  await ws.launch();
  const base = [
    "variables",
    "--session",
    "trial",
    "--variables-reference",
    "41",
  ];
  const full = await ws.invoke([...base, "--json"]);
  const before = trace(ws).length;
  const selected = await ws.invoke([
    ...base,
    "--json",
    "--fields",
    " body.variables.name,body.variables.value,body.variables.name ",
  ]);
  assert.deepEqual(selected.json, {
    body: {
      variables: full.json.body.variables.map(({ name, value }: Json) => ({
        name,
        value,
      })),
    },
  });
  assert.equal(selected.output[0], JSON.stringify(selected.json));
  assert(
    selected.notices.some((line) => line.includes("variables-reference 42")),
  );
  assert.equal(trace(ws).length, before + 1);
  assert.deepEqual(trace(ws).at(-1)?.arguments, { variablesReference: 41 });
  const raw = await ws.invoke([
    ...base,
    "--raw",
    "--fields=body.variables.value",
  ]);
  assert.deepEqual(raw.json, {
    body: { variables: variables.map(({ value }) => ({ value })) },
  });
  for (const fields of [
    "body.variables,body.variables.name",
    "body.variables.name,body.variables",
  ]) {
    assert.deepEqual((await ws.invoke([...base, "--fields", fields])).json, {
      body: full.json.body,
    });
  }
  assert.deepEqual(
    (await ws.invoke([...base, "--fields", "body.missing"])).json,
    { body: {} },
  );
});

test("CLI: fields preserve top-level arrays, values and own-property boundaries", async (t) => {
  const ws = app(t);
  await ws.launch();
  const sessions = await ws.invoke(["sessions", "--json"]);
  assert.deepEqual(
    (await ws.invoke(["sessions", "--fields", "name,state"])).json,
    sessions.json.map(({ name, state }: Json) => ({ name, state })),
  );
  const doctor = await ws.invoke([
    "doctor",
    "--fields",
    "cli.version,adapters.name,adapters.available",
  ]);
  assert.equal(doctor.json.cli.version, version);
  assert(
    doctor.json.adapters.every(
      (a: Json) => Object.keys(a).join(",") === "name,available",
    ),
  );
  assert.equal(doctor.json.workspace, undefined);
  assert.deepEqual(
    (await ws.invoke(["--json", "status", "--fields=cli.version"])).json,
    { cli: { version } },
  );
  await ws.invoke(["continue", "--session", "trial", "--apply"]);
  const events = await ws.invoke([
    "events",
    "--session",
    "trial",
    "--event",
    "stopped",
    "--wait",
    "1",
    "--fields",
    "event,body.reason,codexDapCursor",
  ]);
  assert(events.json.length > 0);
  assert(
    events.json.every(
      (e: Json) =>
        e.event === "stopped" &&
        typeof e.body.reason === "string" &&
        Number.isInteger(e.codexDapCursor),
    ),
  );
  const data = JSON.parse(
    '{"zero":0,"flag":false,"nil":null,"empty":"","items":[{"id":1,"label":"one"},null,2,{"id":4}],"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}',
  );
  const selected = await ws.invoke([
    "request",
    "echo",
    "--session",
    "trial",
    "--arguments",
    JSON.stringify(data),
    "--apply",
    "--fields",
    "body.zero,body.flag,body.nil,body.empty,body.items.id,body.__proto__.polluted,body.constructor.prototype.polluted,body.toString",
  ]);
  assert.deepEqual(selected.json, {
    body: JSON.parse(
      '{"zero":0,"flag":false,"nil":null,"empty":"","items":[{"id":1},null,null,{"id":4}],"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}',
    ),
  });
  assert.equal(({} as Json).polluted, undefined);
  const empty = await ws.invoke([
    "request",
    "echo",
    "--session",
    "trial",
    "--arguments",
    '{"items":[]}',
    "--apply",
    "--fields",
    "body.items.id",
  ]);
  assert.deepEqual(empty.json, { body: { items: [] } });
});

test("CLI: fields validation precedes setup and debugger side effects", async (t) => {
  const ws = app(t);
  const config = readFileSync(join(ws.home, "dap.json"), "utf8");
  for (const fields of [
    "",
    ",",
    "body..name",
    ".body",
    "body.",
    "body.*",
    "body[0].name",
    "body,,name",
  ]) {
    const failed = binary(ws, ["setup", "python", "--fields", fields]);
    assert.equal(failed.code, 1);
    assert.equal(failed.stderr, "");
    assert.equal(failed.json.error.code, "INVALID_ARGUMENT");
    assert.match(failed.json.error.message, /--fields/);
    assert.equal(readFileSync(join(ws.home, "dap.json"), "utf8"), config);
  }
  const invalidLaunch = binary(ws, [
    "launch",
    "--program",
    process.execPath,
    "--apply",
    "--fields=body..name",
  ]);
  assert.equal(invalidLaunch.json.error.code, "INVALID_ARGUMENT");
  const missing = binary(ws, ["status", "--fields"]);
  assert.equal(missing.json.error.code, "INVALID_ARGUMENT");
  const denied = binary(ws, [
    "launch",
    "--program",
    process.execPath,
    "--fields",
    "name",
  ]);
  assert.equal(denied.json.error.code, "APPLY_REQUIRED");
  assert(denied.json.error.nextCommand.includes("--fields"));
  const broker = binary(ws, ["--broker", "--fields", "name"]);
  assert.equal(broker.json.error.code, "INVALID_ARGUMENT");
  assert.match(broker.json.error.message, /broker/);
  const literal = binary(ws, ["evaluate", "--", "--fields"]);
  assert.equal(literal.code, 1);
  assert.equal(literal.stdout, "");
  assert.match(literal.stderr, /--apply/);
  assert(!existsSync(stateFile(ws.root)));
  assert(!existsSync(ws.trace));
});

test("CLI: fields keep failures visible and allow explicit error and diagnostic projection", async (t) => {
  const ws = app(t, { replyErrorsOnce: { evaluate: "projection sentinel" } });
  const missing = binary(ws, ["threads", "--fields", "body.threads.name"]);
  assert.equal(missing.code, 1);
  assert.equal(missing.stderr, "");
  assert.equal(missing.json.error.code, "SESSION_NOT_FOUND");
  assert(missing.json.error.message && missing.json.error.nextCommand);
  assert.deepEqual(binary(ws, ["threads", "--fields=error.code"]).json, {
    error: { code: "SESSION_NOT_FOUND" },
  });
  assert.deepEqual(binary(ws, ["typo", "--fields", "error.code"]).json, {
    error: { code: "UNKNOWN_COMMAND" },
  });
  const setup = binary(ws, [
    "setup",
    "python",
    "--python",
    join(ws.root, "missing-python"),
    "--fields",
    "data.language,data.commands",
  ]);
  assert.equal(setup.code, 1);
  assert.equal(setup.json.error.code, "ADAPTER_UNAVAILABLE");
  assert.equal(setup.json.data[0].language, "python");
  assert(setup.json.data[0].commands.length > 0);
  assert.equal(setup.json.data[0].docs, undefined);
  const config = readFileSync(join(ws.home, "dap.json"), "utf8");
  const unavailable = JSON.parse(config);
  unavailable.adapters.instrumented.command = join(ws.root, "missing-adapter");
  writeFileSync(join(ws.home, "dap.json"), JSON.stringify(unavailable));
  const doctor = binary(ws, ["doctor", "--fields", "data.adapters.name"]);
  assert.equal(doctor.code, 1);
  assert.equal(doctor.json.error.code, "ADAPTER_UNAVAILABLE");
  assert(
    doctor.json.data.adapters.every(
      (a: Json) => Object.keys(a).join(",") === "name",
    ),
  );
  writeFileSync(join(ws.home, "dap.json"), config);
  await ws.launch();
  const backend = binary(ws, [
    "evaluate",
    "value",
    "--frame-id",
    "10",
    "--session",
    "trial",
    "--apply",
    "--fields",
    "error.code,error.nextCommand",
  ]);
  assert.equal(backend.code, 1);
  assert.equal(backend.stderr, "");
  assert.deepEqual(backend.json, {
    error: {
      code: "DAP_REQUEST_FAILED",
      nextCommand: "codex-dap stack-trace --session trial --json",
    },
  });
  assert.equal(trace(ws).filter((r) => r.command === "evaluate").length, 1);
  assert.deepEqual(
    (
      await ws.invoke([
        "threads",
        "--session",
        "trial",
        "--fields",
        "body.threads.id",
      ])
    ).json,
    { body: { threads: [{ id: 7 }] } },
  );
});

test("CLI: JSON errors cover parsing, authorization and missing sessions on stdout", (t) => {
  const ws = app(t);
  for (const [argv, code, next] of [
    [["missing-command", "--json"], "UNKNOWN_COMMAND", "codex-dap --help"],
    [
      ["--json", "threads", "--bad-option"],
      "INVALID_ARGUMENT",
      "codex-dap threads --help",
    ],
    [
      ["variables", "--variables-reference", "NaN", "--json"],
      "INVALID_ARGUMENT",
      "codex-dap variables --help",
    ],
    [
      ["request", "threads", "--arguments", "{broken", "--json"],
      "INVALID_ARGUMENT",
      "codex-dap request --help",
    ],
    [
      ["threads", "--session", "absent", "--json"],
      "SESSION_NOT_FOUND",
      "codex-dap doctor --json",
    ],
    [
      ["evaluate", "value + 'quoted'", "--session", "trial", "--json"],
      "APPLY_REQUIRED",
      undefined,
    ],
  ] as const) {
    const result = binary(ws, [...argv]);
    assert.equal(result.code, 1);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout.trim().split("\n").length, 1);
    assert.equal(result.json.error.code, code);
    assert.equal(typeof result.json.error.message, "string");
    if (next) assert.equal(result.json.error.nextCommand, next);
    else {
      assert(
        result.json.error.nextCommand.startsWith("codex-dap evaluate --apply "),
      );
      assert(result.json.error.nextCommand.includes(quote("value + 'quoted'")));
      assert(result.json.error.nextCommand.includes("--json"));
      assert(!result.json.error.message.includes("Retry:"));
    }
  }
  assert.equal(existsSync(stateFile(ws.root)), false);
  const setupFailure = binary(ws, [
    "setup",
    "python",
    "--python",
    join(ws.root, "missing python"),
    "--json",
  ]);
  assert.equal(setupFailure.code, 1);
  assert.equal(setupFailure.stderr, "");
  assert.equal(setupFailure.json.error.code, "ADAPTER_UNAVAILABLE");
  assert(setupFailure.json.data[0].commands.length);
  assert.match(setupFailure.json.data[0].docs, /^https:\/\//);
  const config = JSON.parse(readFileSync(join(ws.home, "dap.json"), "utf8"));
  delete config.adapters.instrumented;
  writeFileSync(join(ws.home, "dap.json"), JSON.stringify(config));
  const doctorFailure = binary(ws, ["doctor", "--json"]);
  assert.equal(doctorFailure.code, 1);
  assert.equal(doctorFailure.stderr, "");
  assert.equal(doctorFailure.json.error.code, "ADAPTER_UNAVAILABLE");
  assert(doctorFailure.json.data.adapters.every((a: Json) => !a.available));
  const human = binary(ws, ["evaluate", "--", "--json"]);
  assert.equal(human.code, 1);
  assert.equal(human.stdout, "");
  assert.match(human.stderr, /Retry: codex-dap evaluate --apply -- --json/);
});

test("CLI: JSON broker errors preserve codes and actionable recovery across IPC", async (t) => {
  const ws = app(t, {
    replyErrorsOnce: { evaluate: "sentinel backend failure" },
  });
  await ws.launch();
  const start = await ws.invoke([
    "continue",
    "--session",
    "trial",
    "--apply",
    "--json",
  ]);
  await ws.invoke([
    "events",
    "--session",
    "trial",
    "--after",
    String(start.json.afterCursor),
    "--event",
    "stopped",
    "--wait",
    "1",
    "--json",
  ]);
  await ws.invoke(["stack-trace", "--session", "trial"]);
  await ws.invoke(["scopes", "--session", "trial", "--frame-id", "10"]);
  const failed = binary(ws, [
    "evaluate",
    "value",
    "--frame-id",
    "10",
    "--session",
    "trial",
    "--apply",
    "--json",
  ]);
  assert.equal(failed.code, 1);
  assert.equal(failed.stderr, "");
  assert.equal(failed.json.error.code, "DAP_REQUEST_FAILED");
  assert.match(failed.json.error.message, /sentinel backend failure/);
  assert.equal(
    failed.json.error.nextCommand,
    "codex-dap stack-trace --session trial --json",
  );
  const missing = binary(ws, ["threads", "--session", "absent", "--json"]);
  assert.equal(missing.json.error.code, "SESSION_NOT_FOUND");
  const resumed = await ws.invoke([
    "continue",
    "--session",
    "trial",
    "--apply",
    "--json",
  ]);
  await ws.invoke([
    "events",
    "--session",
    "trial",
    "--after",
    String(resumed.json.afterCursor),
    "--event",
    "stopped",
    "--wait",
    "1",
    "--json",
  ]);
  const before = trace(ws).filter((r) => r.command === "variables").length;
  const stale = binary(ws, [
    "variables",
    "--variables-reference",
    "41",
    "--session",
    "trial",
    "--json",
  ]);
  assert.equal(stale.json.error.code, "STALE_REFERENCE");
  assert.equal(
    stale.json.error.nextCommand,
    "codex-dap stack-trace --session trial --json",
  );
  assert.equal(
    trace(ws).filter((r) => r.command === "variables").length,
    before,
  );
  const timeout = binary(ws, [
    "request",
    "echo",
    "--arguments",
    '{"delay":1500}',
    "--session",
    "trial",
    "--timeout",
    "1",
    "--apply",
    "--json",
  ]);
  assert.equal(timeout.code, 1);
  assert.equal(timeout.json.error.code, "DAP_REQUEST_TIMEOUT");
  assert.equal(
    timeout.json.error.nextCommand,
    "codex-dap terminate --session trial --apply --json",
  );
  assert.equal(timeout.stderr, "");
  assert.equal(
    binary(ws, [
      "request",
      "emit",
      "--arguments",
      '{"events":[{"event":"exited","body":{"exitCode":0}}]}',
      "--session",
      "trial",
      "--apply",
      "--json",
    ]).code,
    0,
  );
  const ended = binary(ws, ["stack-trace", "--session", "trial", "--json"]);
  assert.equal(ended.code, 1);
  assert.equal(ended.json.error.code, "SESSION_ENDED");
  assert.equal(
    ended.json.error.nextCommand,
    "codex-dap output --session trial --json",
  );
});

test("CLI: long backend errors preserve the cause and recovery with an explicit raw escape", async (t) => {
  const message = "ValueError: " + "😀".repeat(5000) + " useful error tail";
  const ws = app(t, {
    replyErrorsOnce: { evaluate: message, threads: message },
  });
  const replies: ReturnType<typeof binary>[] = [];
  for (const session of ["compact", "rawtext"]) {
    await ws.invoke([
      "launch",
      "--adapter",
      "instrumented",
      "--program",
      process.execPath,
      "--session",
      session,
      "--apply",
      "--json",
    ]);
    replies.push(
      binary(ws, [
        "evaluate",
        "--frame-id",
        "10",
        "--session",
        session,
        "--apply",
        "--json",
        ...(session === "rawtext" ? ["--raw"] : []),
        "--",
        "--raw",
      ]),
    );
  }
  const [compact, raw] = replies;
  for (const reply of replies) {
    assert.equal(reply.code, 1);
    assert.equal(reply.stderr, "");
    assert.equal(reply.stdout.trim().split("\n").length, 1);
    assert.equal(reply.json.error.code, "DAP_REQUEST_FAILED");
    assert.match(reply.json.error.message, /ValueError:/);
    assert.match(reply.json.error.message, /useful error tail$/);
    assert.equal(
      Buffer.from(reply.json.error.message).toString(),
      reply.json.error.message,
    );
  }
  assert.equal(compact.json.error.messageLength, raw.json.error.message.length);
  assert(compact.json.error.message.length <= 2051);
  assert(Buffer.byteLength(compact.stdout) < Buffer.byteLength(raw.stdout) / 3);
  assert.equal(
    compact.json.error.nextCommand,
    "codex-dap stack-trace --session compact --json",
  );
  assert.equal(raw.json.error.messageLength, undefined);
  assert(raw.json.error.message.includes(message));
  const threads = binary(ws, [
    "threads",
    "--session",
    "rawtext",
    "--raw",
    "--json",
  ]);
  assert.equal(threads.code, 1);
  assert.equal(threads.json.error.code, "DAP_REQUEST_FAILED");
  assert(threads.json.error.message.includes(message));
  assert.equal(
    trace(ws).filter((r) => ["evaluate", "threads"].includes(r.command)).length,
    3,
  );
  const human = binary(ws, ["unknown".repeat(2000)]);
  assert.equal(human.code, 1);
  assert.equal(human.stdout, "");
  assert(human.stderr.length < 2300);
  assert.match(human.stderr, /--raw/);
});

for (const ended of [false, true])
  test(`CLI: duplicate session names expose a targeted JSON recovery (ended=${ended})`, async (t) => {
    const ws = app(t);
    const argv = [
      "launch",
      "--adapter",
      "instrumented",
      "--program",
      process.execPath,
      "--session",
      "trial",
      "--apply",
      "--json",
    ];
    assert.equal((await ws.invoke(argv)).code, 0);
    if (ended) {
      await ws.invoke(["continue", "--session", "trial", "--apply", "--json"]);
      await ws.invoke([
        "request",
        "finish",
        "--session",
        "trial",
        "--apply",
        "--json",
      ]);
    }
    const before = trace(ws).length;
    const duplicate = binary(ws, argv);
    assert.equal(duplicate.code, 1);
    assert.equal(duplicate.stderr, "");
    assert.equal(duplicate.json.error.code, "SESSION_EXISTS");
    assert.equal(
      duplicate.json.error.nextCommand,
      "codex-dap terminate --session trial --apply --json",
    );
    assert.equal(trace(ws).length, before);
    const recovery = binary(
      ws,
      duplicate.json.error.nextCommand.split(" ").slice(1),
    );
    assert.equal(recovery.code, 0);
    assert.equal(recovery.json.terminated, true);
    assert.equal(binary(ws, argv).code, 0);
  });

test("CLI: an extensionless executable asks for an adapter instead of repeating setup", async (t) => {
  const ws = app(t);
  const argv = [
    "launch",
    "--program",
    process.execPath,
    "--session",
    "native",
    "--apply",
    "--json",
  ];
  const failed = binary(ws, argv);
  assert.equal(failed.code, 1);
  assert.equal(failed.json.error.code, "ADAPTER_REQUIRED");
  assert.equal(failed.json.error.nextCommand, "codex-dap doctor --json");
  assert.match(failed.json.error.message, /--adapter/);
  assert.deepEqual(trace(ws), []);
  const discovery = binary(
    ws,
    failed.json.error.nextCommand.split(" ").slice(1),
  );
  assert.equal(discovery.code, 0);
  assert(
    discovery.json.adapters.some(
      (a: Json) => a.name === "instrumented" && a.available,
    ),
  );
  assert.equal(
    (await ws.invoke([...argv, "--adapter", "instrumented"])).code,
    0,
  );
});

test("CLI: a failed entry stop exposes an executable event-cursor recovery without replaying control", async (t) => {
  const ws = app(t, {
    noStartupStop: true,
    eventsBeforeReplyOnce: {
      configurationDone: [
        {
          event: "output",
          body: {
            category: "stderr",
            output: "SyntaxError: startup sentinel\n",
          },
        },
        { event: "exited", body: { exitCode: 1 } },
        { event: "terminated", body: {} },
      ],
    },
  });
  await ws.launch();
  const failed = binary(ws, [
    "continue",
    "--session",
    "trial",
    "--apply",
    "--json",
  ]);
  assert.equal(failed.code, 1);
  assert.equal(failed.stderr, "");
  assert.equal(failed.stdout.trim().split("\n").length, 1);
  assert.equal(failed.json.error.code, "DAP_STARTUP_FAILED");
  const retry = failed.json.error.nextCommand;
  assert.match(
    retry,
    /^codex-dap events --session trial --after \d+ --event stopped exited terminated --wait 10 --json$/,
  );
  const events = binary(ws, retry.split(" ").slice(1));
  assert.equal(events.code, 0);
  assert(
    events.json.some(
      (e: Json) => e.event === "exited" && e.body.exitCode === 1,
    ),
  );
  const output = binary(ws, [
    "output",
    "--session",
    "trial",
    "--fields",
    "output",
  ]);
  assert.match(
    output.json.map((e: Json) => e.output).join(""),
    /SyntaxError: startup sentinel/,
  );
  assert.equal(
    trace(ws).filter((request) => request.command === "configurationDone")
      .length,
    1,
  );
  assert.equal(
    trace(ws).filter((request) => request.command === "continue").length,
    0,
  );
});

test("CLI: a late rendering error produces one JSON failure without a partial success", async (t) => {
  const ws = app(t, {
    variables: [
      {
        name: { toString: 42 },
        value: "bad adapter value",
        variablesReference: 7,
      },
    ],
  });
  await ws.launch();
  const result = binary(ws, [
    "variables",
    "--variables-reference",
    "41",
    "--session",
    "trial",
    "--json",
  ]);
  assert.equal(result.code, 1);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout.trim().split("\n").length, 1);
  assert.equal(result.json.error.code, "CLI_ERROR");
  assert.equal(result.json.error.nextCommand, "codex-dap variables --help");
  assert.equal(result.json.body, undefined);
});

test("CLI: a missing PID fails before broker startup while EPERM leaves the adapter to decide", async (t) => {
  const ws = app(t),
    original = process.kill.bind(process);
  let code = "ESRCH";
  t.mock.method(
    process,
    "kill",
    (pid: number, signal?: NodeJS.Signals | number) => {
      if (pid === 123) {
        assert.equal(signal, 0);
        throw Object.assign(new Error("injected process probe failure"), {
          code,
        });
      }
      return original(pid, signal);
    },
  );
  const args = [
    "attach",
    "--adapter",
    "instrumented",
    "--pid",
    "123",
    "--apply",
  ];
  await assert.rejects(ws.invoke(args), /Process 123 does not exist/);
  assert.equal(existsSync(stateFile(ws.root)), false);
  assert.deepEqual(trace(ws), []);
  code = "EPERM";
  assert.equal((await ws.invoke(args)).code, 0);
});

test("CLI: flags belonging to another command fail before setup or broker startup", async (t) => {
  const ws = app(t);
  for (const args of [
    ["doctor", "--adapter", "instrumented", "--json"],
    ["status", "--program", process.execPath],
    ["sessions", "--session", "trial"],
    [
      "launch",
      "--program",
      process.execPath,
      "--adapter",
      "instrumented",
      "--pid",
      "123",
      "--apply",
    ],
    [
      "launch",
      "--program",
      process.execPath,
      "--adapter",
      "instrumented",
      "--host",
      "example.invalid",
      "--apply",
    ],
    [
      "attach",
      "--pid",
      "123",
      "--adapter",
      "instrumented",
      "--launch-json",
      "{}",
      "--apply",
    ],
    ["setup", "python", "--file", "source.py"],
    ["events", "--frame-id", "10"],
    [
      "attach",
      "--pid",
      "123",
      "--adapter",
      "instrumented",
      "--host",
      "example.invalid",
      "--apply",
    ],
    ["terminate", "--session", "", "--apply"],
  ])
    await assert.rejects(
      ws.invoke(args),
      /Unknown option|not supported|--host requires --port|Invalid session/,
    );
  assert.equal(existsSync(stateFile(ws.root)), false);
  assert.deepEqual(trace(ws), []);
});

test("CLI: inapplicable flags cannot silently alter an active session", async (t) => {
  const ws = app(t);
  await ws.launch();
  await ws.invoke([
    "launch",
    "--program",
    process.execPath,
    "--adapter",
    "instrumented",
    "--apply",
  ]);
  const before = trace(ws).length;
  for (const args of [
    ["terminate", "--session", "trial", "--pid", "123", "--apply"],
    ["continue", "--session", "trial", "--frame-id", "10", "--apply"],
    [
      "set-breakpoints",
      "--session",
      "trial",
      "--file",
      "source.ts",
      "--lines",
      "4",
      "--port",
      "5678",
      "--apply",
    ],
    ["terminate", "--session", "", "--apply"],
  ])
    await assert.rejects(
      ws.invoke(args),
      /Unknown option|not supported|Invalid session/,
    );
  assert.equal(trace(ws).length, before);
  assert.deepEqual(
    (await ws.invoke(["sessions"])).json
      .map((session: Json) => session.name)
      .sort(),
    ["default", "trial"],
  );
});

test("CLI: list flags normalize shell words and quoted space or comma separated arguments", async (t) => {
  const ws = app(t);
  await ws.launch();
  await ws.invoke([
    "set-breakpoints",
    "--session",
    "trial",
    "--file",
    "source.ts",
    "--lines",
    "4,8 12",
    "--apply",
  ]);
  assert.deepEqual(
    trace(ws)
      .findLast((message) => message.command === "setBreakpoints")
      ?.arguments.breakpoints.map((bp: Json) => bp.line),
    [4, 8, 12],
  );
  await ws.invoke(["continue", "--session", "trial", "--apply"]);
  for (const flags of [
    ["--event", "stopped exited terminated"],
    ["--event", "stopped,exited，terminated"],
    ["--event=stopped,exited"],
    ["--event", "stopped", "exited", "terminated"],
  ]) {
    const result = await ws.invoke([
      "events",
      "--session",
      "trial",
      ...flags,
      "--json",
    ]);
    assert(result.json.some((event: Json) => event.event === "stopped"));
  }
});

test("CLI: separator-only list values fail without clearing breakpoints or querying events", async (t) => {
  const ws = app(t);
  await ws.launch();
  const common = ["--file", "source.ts", "--session", "trial", "--apply"];
  await ws.invoke(["set-breakpoints", ...common, "--lines", "4"]);
  const before = trace(ws).length;
  for (const value of ["", "   ", ",，"])
    await assert.rejects(
      ws.invoke(["set-breakpoints", ...common, "--lines", value]),
      /line|list values/i,
    );
  await assert.rejects(
    ws.invoke(["events", "--session", "trial", "--event", " ,， "]),
    /list values/,
  );
  assert.equal(trace(ws).length, before);
});

test("CLI: printed navigation commands use the frame and scope IDs from the actual replies", async (t) => {
  const ws = app(t);
  await ws.launch();
  const stack = await ws.invoke([
    "stack-trace",
    "--session",
    "trial",
    "--json",
  ]);
  const scopesHint = stack.notices.find((line) =>
    line.includes("codex-dap scopes"),
  );
  assert(scopesHint, "print the next command with the returned frame ID");
  assert(scopesHint.includes("--json"));
  const scopes = await ws.invoke(
    scopesHint.slice(scopesHint.indexOf("codex-dap ") + 10).split(" "),
  );
  assert.equal(
    trace(ws).findLast((message) => message.command === "scopes")?.arguments
      .frameId,
    stack.json.body.stackFrames[0].id,
  );
  assert.equal(scopes.output[0], JSON.stringify(scopes.json));
  const variablesHint = scopes.notices.find((line) =>
    line.includes("codex-dap variables"),
  );
  assert(
    variablesHint,
    "print the next command with the returned scope reference",
  );
  const variables = await ws.invoke(
    variablesHint.slice(variablesHint.indexOf("codex-dap ") + 10).split(" "),
  );
  assert.equal(variables.output[0], JSON.stringify(variables.json));
  assert.equal(
    trace(ws).findLast((message) => message.command === "variables")?.arguments
      .variablesReference,
    scopes.json.body.scopes[0].variablesReference,
  );
});

test("CLI: missing, singular or conflicting breakpoint lists cannot clear existing breakpoints", async (t) => {
  const ws = app(t);
  await ws.launch();
  const common = ["--file", "source.ts", "--session", "trial", "--apply"];
  await ws.invoke(["set-breakpoints", ...common, "--lines", "4"]);
  const count = trace(ws).filter(
    (message) => message.command === "setBreakpoints",
  ).length;
  for (const flags of [
    [],
    ["--line", "9"],
    ["--lines", "4", "--breakpoints-json", '[{"line":8}]'],
  ])
    await assert.rejects(
      ws.invoke(["set-breakpoints", ...common, ...flags]),
      /--lines/,
    );
  assert.equal(
    trace(ws).filter((message) => message.command === "setBreakpoints").length,
    count,
  );
  await ws.invoke(["set-breakpoints", ...common, "--lines"]);
  assert.deepEqual(
    trace(ws).findLast((message) => message.command === "setBreakpoints")
      ?.arguments.breakpoints,
    [],
  );
});

test("CLI: unexpected positional arguments cannot control the default session", async (t) => {
  const ws = app(t);
  await ws.launch();
  await ws.invoke([
    "launch",
    "--program",
    process.execPath,
    "--adapter",
    "instrumented",
    "--apply",
  ]);
  const before = trace(ws).length;
  for (const args of [
    ["continue", "trial", "--apply"],
    ["terminate", "trial", "--apply"],
    ["threads", "trial"],
    ["request", "threads", "trial"],
  ])
    await assert.rejects(ws.invoke(args), /positional|one DAP method/i);
  assert.equal(trace(ws).length, before);
  assert.deepEqual(
    (await ws.invoke(["sessions"])).json
      .map((session: Json) => session.name)
      .sort(),
    ["default", "trial"],
  );
});

test("CLI: JSON results remain parseable while launch, breakpoint and continue guidance goes to stderr", async (t) => {
  const ws = app(t, { unverified: true });
  const common = ["--session", "trial", "--json", "--apply"];
  for (const args of [
    [
      "launch",
      "--program",
      process.execPath,
      "--adapter",
      "instrumented",
      ...common,
    ],
    ["set-breakpoints", "--file", "source.ts", "--lines", "4", ...common],
    ["continue", ...common],
  ]) {
    const reply = await ws.invoke(args);
    assert.equal(reply.code, 0);
    assert.deepEqual(JSON.parse(reply.output.join("\n")), reply.json);
    assert(
      reply.notices.length > 0,
      "keep actionable guidance available on stderr",
    );
  }
});

test("CLI: setup JSON preserves missing interpreter installation commands and official docs", async (t) => {
  const ws = app(t);
  const python = join(ws.root, "missing python");
  const reply = await ws.invoke([
    "setup",
    "python",
    "--python",
    python,
    "--json",
  ]);
  assert.equal(reply.code, 1);
  const failure = JSON.parse(reply.output.join("\n"));
  assert.equal(failure.error.code, "ADAPTER_UNAVAILABLE");
  const [result] = failure.data;
  assert.equal(result.language, "python");
  assert.equal(result.available, false);
  assert(result.commands[0].includes(python));
  assert.match(result.docs, /^https:\/\//);
  assert.equal(existsSync(stateFile(ws.root)), false);
});

test("CLI: launch resolves a relative program from the calling directory while cwd controls the target", async (t) => {
  const ws = app(t);
  const directory = join(ws.root, "source dir"),
    cwd = join(ws.root, "runtime dir");
  mkdirSync(join(ws.root, ".git"));
  mkdirSync(directory);
  mkdirSync(cwd);
  writeFileSync(join(directory, "app.js"), "console.log('hello');\n");
  t.mock.method(process, "cwd", () => directory);
  const result = await ws.invoke([
    "launch",
    "--adapter",
    "instrumented",
    "--program",
    "app.js",
    "--cwd",
    cwd,
    "--apply",
  ]);
  assert.equal(result.json.program, join(directory, "app.js"));
  const launch = trace(ws).find((message) => message.command === "launch");
  assert.equal(launch?.arguments.program, join(directory, "app.js"));
  assert.equal(launch?.arguments.cwd, cwd);
});

test("CLI: commands requiring an existing session do not start an empty broker", async (t) => {
  const ws = app(t);
  for (const args of [
    ["threads"],
    ["stack-trace"],
    ["events"],
    ["output"],
    ["request", "threads"],
    ["next", "--apply"],
  ]) {
    await assert.rejects(ws.invoke(args), /No session.*Launch|launch.*attach/i);
    assert.equal(existsSync(stateFile(ws.root)), false, args.join(" "));
  }
  assert.deepEqual(trace(ws), []);
});

test("CLI: help, version and status are read-only and describe this installation", async (t) => {
  const ws = app(t);
  assert((await ws.invoke(["--version"])).output[0].includes(version));
  for (const args of [
    [],
    ["--help"],
    ["launch", "--help"],
    ["events", "-h"],
    ["events", "--event", "stopped", "-h"],
  ])
    assert.equal((await ws.invoke(args)).code, 0);
  const status = await ws.invoke(["status", "--json"]);
  assert.equal(status.json.cli.version, version);
  assert(
    status.json.adapters.find((a: Json) => a.name === "instrumented").available,
  );
  assert.deepEqual((await ws.invoke(["sessions"])).json, []);
  assert.equal((await ws.invoke(["doctor", "--json"])).code, 0);
  assert.equal(existsSync(stateFile(ws.root)), false);
  assert.equal(trace(ws).length, 0);
});

test("CLI: missing adapters make doctor fail without starting a broker", async (t) => {
  const ws = app(t),
    config = JSON.parse(readFileSync(join(ws.home, "dap.json"), "utf8"));
  delete config.adapters.instrumented;
  writeFileSync(join(ws.home, "dap.json"), JSON.stringify(config));
  const failed = await ws.invoke(["doctor", "--json"]);
  assert.equal(failed.code, 1);
  assert.equal(failed.json.error.code, "ADAPTER_UNAVAILABLE");
  assert(failed.json.data.adapters.every((a: Json) => !a.available));
  assert.equal((await ws.invoke(["status"])).code, 0);
  assert.equal(existsSync(stateFile(ws.root)), false);
});

test("CLI: missing apply prints a complete quoted retry and leaves the session unchanged", async (t) => {
  const ws = app(t);
  await ws.launch();
  await ws.invoke(["continue", "--session", "trial", "--apply"]);
  const before = trace(ws).length;
  const expression = "value + 'quoted' + `literal` + $(untrusted)";
  const attempts = [
    ["launch", "--adapter", "instrumented", "--program", process.execPath],
    ["attach", "--adapter", "instrumented", "--pid", String(process.pid)],
    [
      "evaluate",
      expression,
      "--session",
      "trial",
      "--frame-id",
      "10",
      "--json",
    ],
    [
      "set-breakpoints",
      "--session",
      "trial",
      "--file",
      "source.ts",
      "--lines",
      "4",
    ],
    ["continue", "--session", "trial"],
    [
      "request",
      "writeMemory",
      "--session",
      "trial",
      "--arguments",
      '{"memoryReference":"0x10","data":"AA=="}',
    ],
    ["terminate", "--session", "trial"],
    ["shutdown"],
  ];
  for (const argv of attempts) {
    await assert.rejects(ws.invoke(argv), (error: Error) => {
      assert(error instanceof CommandError);
      assert.match(error.message, /Add --apply/);
      assert(
        error.nextCommand!.startsWith("codex-dap " + argv[0] + " --apply"),
      );
      if (argv[0] === "evaluate") {
        assert(
          error.nextCommand!.includes(
            "evaluate --apply " +
              quote(expression) +
              " --session trial --frame-id 10 --json",
          ),
        );
      }
      return true;
    });
  }
  assert.equal(trace(ws).length, before);
  assert.equal((await ws.invoke(["sessions"])).json[0].state, "stopped");
  assert.equal(
    (await ws.invoke(["evaluate", "value", "--session", "trial", "--apply"]))
      .code,
    0,
  );
  assert(
    trace(ws).some(
      (message) =>
        message.command === "evaluate" &&
        message.arguments.expression === "value",
    ),
  );
});

test("CLI: apply retry places the flag before a literal positional delimiter", async (t) => {
  const ws = app(t);
  await ws.launch();
  await ws.invoke(["continue", "--session", "trial", "--apply"]);
  await assert.rejects(
    ws.invoke(["evaluate", "--session", "trial", "--", "--apply"]),
    (error: Error) => {
      assert(error instanceof CommandError);
      assert(
        error.nextCommand!.includes(
          "codex-dap evaluate --apply --session trial -- --apply",
        ),
      );
      return true;
    },
  );
  assert.equal(
    (
      await ws.invoke([
        "evaluate",
        "--apply",
        "--session",
        "trial",
        "--",
        "--apply",
      ])
    ).code,
    0,
  );
  assert.equal(
    trace(ws).findLast((message) => message.command === "evaluate")?.arguments
      .expression,
    "--apply",
  );
});

test("CLI: complete named-session workflow sends the expected DAP messages", async (t) => {
  const ws = app(t);
  assert.equal((await ws.launch()).json.name, "trial");
  const control = ["--session", "trial", "--apply"];
  await ws.invoke([
    "set-breakpoints",
    "--file",
    "file with spaces.ts",
    "--lines=4",
    "8",
    ...control,
  ]);
  const configured = (await ws.invoke(["continue", ...control])).json;
  const events = (
    await ws.invoke([
      "events",
      "--session",
      "trial",
      "--after",
      String(configured.afterCursor),
      "--event",
      "stopped",
      "--wait=1",
    ])
  ).json;
  assert(events.some((e: Json) => e.event === "stopped"));
  assert.equal(
    (await ws.invoke(["threads", "--session", "trial"])).json.body.threads[0]
      .id,
    7,
  );
  assert.equal(
    (await ws.invoke(["stack-trace", "--levels", "2", "--session", "trial"]))
      .json.body.stackFrames[0].id,
    10,
  );
  await ws.invoke(["scopes", "--frame-id", "10", "--session", "trial"]);
  await ws.invoke([
    "variables",
    "--variables-reference",
    "1",
    "--session",
    "trial",
  ]);
  await ws.invoke([
    "evaluate",
    "value",
    "+",
    "1",
    "--frame-id",
    "10",
    "--context",
    "watch",
    ...control,
  ]);
  for (const command of ["next", "step-over", "step-in", "step-out", "pause"])
    await ws.invoke([command, "--thread-id", "7", ...control]);
  await ws.invoke([
    "breakpoint-locations",
    "--file",
    "file.ts",
    "--line",
    "4",
    "--end-line",
    "8",
    "--session",
    "trial",
  ]);
  await ws.invoke([
    "request",
    "modules",
    "--arguments",
    '{"startModule":0}',
    "--session",
    "trial",
  ]);
  await ws.invoke([
    "set-breakpoints",
    "--file",
    "file.ts",
    "--lines",
    ...control,
  ]);
  const wire = trace(ws);
  assert(
    wire.some(
      (m) =>
        m.command === "setBreakpoints" && m.arguments.breakpoints.length === 2,
    ),
  );
  assert(
    wire.some(
      (m) =>
        m.command === "setBreakpoints" && m.arguments.breakpoints.length === 0,
    ),
  );
  assert(
    wire.some(
      (m) =>
        m.command === "evaluate" &&
        m.arguments.expression === "value + 1" &&
        m.arguments.frameId === 10,
    ),
  );
  assert(wire.some((m) => m.command === "stepIn"));
  assert(wire.some((m) => m.command === "stepOut"));
  await ws.invoke(["request", "finish", ...control]);
  assert(
    (
      await ws.invoke(["output", "--session", "trial", "--limit", "1"])
    ).json[0].output.includes("result=15"),
  );
  assert.equal(
    (await ws.invoke(["terminate", ...control])).json.terminated,
    true,
  );
  assert.equal(
    (await ws.invoke(["terminate", ...control])).json.terminated,
    false,
  );
});

test("CLI: expression evaluation defaults to watch and permits explicit debugger commands", async (t) => {
  const ws = app(t);
  await ws.launch();
  const control = ["--session", "trial", "--apply"];
  await ws.invoke(["continue", ...control]);
  for (const options of [[], ["--context", "watch"], ["--context", "repl"]]) {
    assert.equal(
      (
        await ws.invoke([
          "evaluate",
          "n",
          "--frame-id",
          "10",
          ...options,
          ...control,
        ])
      ).code,
      0,
    );
  }
  assert.deepEqual(
    trace(ws)
      .filter((message) => message.command === "evaluate")
      .map((message) => message.arguments),
    ["watch", "watch", "repl"].map((context) => ({
      expression: "n",
      frameId: 10,
      context,
    })),
  );
});

test("CLI: PID attach and argument JSON reach the adapter intact", async (t) => {
  const ws = app(t);
  await ws.invoke([
    "attach",
    "--adapter",
    "instrumented",
    "--pid",
    String(process.pid),
    "--attach-json",
    '{"extra":"value"}',
    "--apply",
  ]);
  await ws.invoke(["continue", "--apply"]);
  const request = trace(ws).find((m) => m.command === "attach");
  assert.equal(request?.arguments.processId, process.pid);
  assert.equal(request?.arguments.extra, "value");
  await ws.invoke(["shutdown", "--apply"]);
});

test("CLI: js-debug PID-only attach explains the inspector endpoint before adapter traffic", async (t) => {
  const ws = app(t);
  writeFileSync(
    join(ws.home, "dap.json"),
    JSON.stringify({ adapters: { "js-debug": adapter(ws, {}, "js-debug") } }),
  );
  const failed = binary(ws, [
    "attach",
    "--adapter",
    "js-debug",
    "--pid",
    String(process.pid),
    "--session",
    "node-trial",
    "--apply",
    "--json",
  ]);
  assert.equal(failed.code, 1);
  assert.equal(failed.json.error.code, "INSPECTOR_ENDPOINT_REQUIRED");
  assert.match(failed.json.error.message, /--port/);
  assert.equal(failed.json.error.nextCommand, "codex-dap attach --help");
  assert.deepEqual(trace(ws), []);
  assert.deepEqual((await ws.invoke(["sessions"])).json, []);
});

test("CLI: js-debug port attach sends the Node inspector endpoint", async (t) => {
  const ws = app(t);
  writeFileSync(
    join(ws.home, "dap.json"),
    JSON.stringify({ adapters: { "js-debug": adapter(ws, {}, "js-debug") } }),
  );
  const result = await ws.invoke([
    "attach",
    "--adapter",
    "js-debug",
    "--port",
    "9237",
    "--host",
    "127.0.0.2",
    "--apply",
    "--json",
  ]);
  assert.equal(result.code, 0);
  await ws.invoke(["continue", "--apply"]);
  const parameters = trace(ws).find((m) => m.command === "attach")?.arguments;
  assert.equal(parameters.port, 9237);
  assert.equal(parameters.address, "127.0.0.2");
  assert.equal(parameters.connect, undefined);
  assert.equal(parameters.processId, undefined);
});

for (const [label, args] of [
  [
    "program args",
    [
      "launch",
      "--program",
      process.execPath,
      "--adapter",
      "instrumented",
      "--args-json",
      "[1]",
      "--apply",
    ],
  ],
  [
    "breakpoint line",
    [
      "set-breakpoints",
      "--file",
      "file.ts",
      "--breakpoints-json",
      '[{"line":0}]',
      "--apply",
    ],
  ],
  ["empty numeric value", ["events", "--after="]],
] as const)
  test(`CLI: invalid ${label} is rejected before starting a broker`, async (t) => {
    const ws = app(t);
    await assert.rejects(ws.invoke([...args]), /strings|line|number|value/);
    assert.equal(existsSync(stateFile(ws.root)), false);
    assert.equal(trace(ws).length, 0);
  });

test("CLI: compact JSON session summaries retain full metadata through --raw", async (t) => {
  const ws = app(t);
  const launched = await ws.launch();
  assert.equal(Object.hasOwn(launched.json, "capabilities"), false);
  const brief = await ws.invoke(["sessions", "--json"]);
  const full = await ws.invoke(["sessions", "--raw", "--json"]);
  assert.equal(brief.output[0].includes("\n"), false);
  assert.equal(
    full.json[0].capabilities.supportsConfigurationDoneRequest,
    true,
  );
  const { capabilities, ...summary } = full.json[0];
  assert.deepEqual(brief.json, [summary]);
  for (const command of ["doctor", "status"]) {
    const status = await ws.invoke([command, "--json"]);
    assert.deepEqual(status.json.sessions, brief.json);
    assert(
      (await ws.invoke([command, "--raw", "--json"])).json.sessions[0]
        .capabilities,
    );
  }
});

test("CLI: a leading JSON flag works and invalid options include the command grammar", async (t) => {
  const ws = app(t);
  assert.deepEqual((await ws.invoke(["--json", "sessions"])).json, []);
  await assert.rejects(
    ws.invoke(["evaluate", "--expression", "budget"]),
    /Usage: codex-dap evaluate EXPRESSION/,
  );
  assert.equal(existsSync(stateFile(ws.root)), false);
});

test("CLI: terminated statistics are opt-in and raw reads preserve the retained event", async (t) => {
  const ws = app(t);
  await ws.launch();
  const body = {
    restart: { statistics: "application data" },
    statistics: "diagnostic data",
    $__lldb_statistics: { memory: "verbose" },
  };
  await ws.invoke([
    "request",
    "inject",
    "--session",
    "trial",
    "--apply",
    "--arguments",
    JSON.stringify({
      messages: [
        {
          type: "event",
          event: "output",
          seq: 100,
          body: {
            category: "stdout",
            output: "ok",
            statistics: "keep non-termination data",
          },
        },
        {
          type: "event",
          event: "terminated",
          seq: 101,
          statistics: { modules: [1, 2] },
          body,
        },
      ],
    }),
  ]);
  const brief = (
    await ws.invoke([
      "events",
      "--session",
      "trial",
      "--event",
      "terminated",
      "--json",
    ])
  ).json[0];
  assert.deepEqual(brief.body, { restart: body.restart });
  assert.equal(Object.hasOwn(brief, "statistics"), false);
  const full = (
    await ws.invoke([
      "events",
      "--session",
      "trial",
      "--event",
      "terminated",
      "--raw",
      "--json",
    ])
  ).json[0];
  assert.deepEqual(full.body, body);
  assert.deepEqual(full.statistics, { modules: [1, 2] });
  const output = (
    await ws.invoke([
      "events",
      "--session",
      "trial",
      "--event",
      "output",
      "--json",
    ])
  ).json[0];
  assert.equal(output.body.statistics, "keep non-termination data");
});

test("CLI: stack pages default to five and print an exact next-page command", async (t) => {
  const ws = app(t, {
    stackFrames: Array.from({ length: 12 }, (_, index) => ({
      id: index + 10,
      name: "frame" + index,
      line: index + 1,
      column: 1,
    })),
  });
  await ws.launch();
  await ws.invoke(["continue", "--session", "trial", "--apply"]);
  const page = await ws.invoke(["stack-trace", "--session", "trial", "--json"]);
  assert.equal(page.json.body.stackFrames.length, 5);
  assert.equal(page.json.body.totalFrames, 12);
  assert(
    page.notices.some((line) =>
      line.includes(
        "stack-trace --session trial --json --thread-id 7 --start-frame 5 --levels 5",
      ),
    ),
  );
  const next = await ws.invoke([
    "stack-trace",
    "--session",
    "trial",
    "--start-frame",
    "5",
    "--levels",
    "2",
    "--json",
  ]);
  assert.deepEqual(
    next.json.body.stackFrames.map((frame: Json) => frame.id),
    [15, 16],
  );
  const before = trace(ws).length;
  await assert.rejects(
    ws.invoke(["stack-trace", "--session", "trial", "--start-frame", "-1"]),
    /--start-frame/,
  );
  assert.equal(trace(ws).length, before);
});

test("CLI: empty variables preserve the result and explain current-stop references", async (t) => {
  const ws = app(t, { replyBodiesOnce: { variables: { variables: [] } } });
  await ws.launch();
  const result = await ws.invoke([
    "variables",
    "--session",
    "trial",
    "--variables-reference",
    "999",
    "--json",
  ]);
  assert.deepEqual(result.json.body.variables, []);
  assert(
    result.notices.some((line) =>
      /No child variables.*current stop/.test(line),
    ),
  );
});

test("CLI: variable previews page the complete reply and print executable page commands", async (t) => {
  const variables = Array.from({ length: 47 }, (_, index) => ({
    name: String(index),
    value: `item ${index}`,
    variablesReference: index + 100,
  }));
  const ws = app(t, { variables });
  await ws.launch();
  const base = [
    "variables",
    "--session",
    "trial",
    "--variables-reference",
    "41",
    "--json",
  ];
  const first = await ws.invoke(base);
  assert.deepEqual(first.json.body.variables, variables.slice(0, 20));
  assert.equal(
    first.notices.filter((line) => line.startsWith("Expand ")).length,
    1,
  );
  assert.deepEqual(first.json.preview, {
    start: 0,
    shown: 20,
    total: 47,
    truncated: true,
  });
  const next = first.notices.find((line) =>
    line.startsWith("More variables: "),
  );
  assert(next);
  const second = await ws.invoke(
    next.slice("More variables: codex-dap ".length).split(" "),
  );
  assert.equal(second.output[0], JSON.stringify(second.json));
  assert.deepEqual(second.json.body.variables, variables.slice(20, 40));
  const last = await ws.invoke([...base, "--start", "40"]);
  assert.deepEqual(last.json.body.variables, variables.slice(40));
  assert.equal(
    last.notices.some((line) => line.startsWith("More variables:")),
    false,
  );
  const empty = await ws.invoke([...base, "--start", "47"]);
  assert.deepEqual(empty.json.body.variables, []);
  assert(empty.notices.some((line) => /offset 47.*47 total/.test(line)));
  assert.deepEqual(
    (await ws.invoke([...base, "--limit", "0"])).json.body.variables,
    variables,
  );
  assert.deepEqual((await ws.invoke([...base, "--raw"])).json, {
    method: "variables",
    body: { variables },
  });
  assert.deepEqual(
    trace(ws)
      .filter((message) => message.command === "variables")
      .map((message) => message.arguments),
    Array.from({ length: 6 }, () => ({ variablesReference: 41 })),
  );
});

test("CLI: long variable values have explicit previews while raw and request preserve full values", async (t) => {
  const variables = [
    {
      name: "data_ptr",
      value: "a".repeat(511) + "😀" + "tail".repeat(200),
      type: "unsigned char *",
      variablesReference: 42,
      memoryReference: "0x123",
      evaluateName: "text.data_ptr",
    },
  ];
  const ws = app(t, { variables });
  await ws.launch();
  const base = [
    "variables",
    "--session",
    "trial",
    "--variables-reference",
    "41",
    "--json",
  ];
  const result = await ws.invoke(base);
  assert.equal(result.json.body.variables[0].value, "a".repeat(511) + "…");
  assert.equal(
    result.json.body.variables[0].valueLength,
    variables[0].value.length,
  );
  assert.equal(result.json.body.variables[0].variablesReference, 42);
  assert.equal(result.json.body.variables[0].memoryReference, "0x123");
  assert(
    result.notices.some(
      (line) => line.includes("Full values:") && line.includes("--raw"),
    ),
  );
  const raw = await ws.invoke([...base, "--raw"]);
  assert.deepEqual(raw.json, { method: "variables", body: { variables } });
  const request = await ws.invoke([
    "request",
    "variables",
    "--session",
    "trial",
    "--arguments",
    '{"variablesReference":41}',
    "--json",
  ]);
  assert.deepEqual(request.json, raw.json);
});

test("CLI: long evaluation results preview without losing expansion and raw reevaluates in full", async (t) => {
  const evaluation = {
    result: "x".repeat(1600),
    type: "str",
    variablesReference: 42,
  };
  const ws = app(t, { evaluation });
  await ws.launch();
  const result = await ws.invoke([
    "evaluate",
    "text",
    "--frame-id",
    "10",
    "--session",
    "trial",
    "--apply",
    "--json",
  ]);
  assert.equal(result.json.body.result, "x".repeat(512) + "…");
  assert.equal(result.json.body.resultLength, 1600);
  assert.equal(result.json.body.variablesReference, 42);
  assert(result.notices.some((line) => line.includes("Expand result:")));
  const retry = result.notices.find((line) =>
    line.startsWith("Full result: codex-dap "),
  );
  assert(retry);
  assert.equal(
    retry,
    `Full result: codex-dap evaluate --session trial --json --frame-id 10 --context ${quote("watch")} --apply --raw -- ${quote("text")}`,
  );
  const full = await ws.invoke([
    "evaluate",
    "text",
    "--session",
    "trial",
    "--frame-id",
    "10",
    "--context",
    "watch",
    "--apply",
    "--raw",
    "--json",
  ]);
  assert.deepEqual(full.json, { method: "evaluate", body: evaluation });
  assert.deepEqual(
    trace(ws)
      .filter((message) => message.command === "evaluate")
      .map((message) => message.arguments),
    Array.from({ length: 2 }, () => ({
      expression: "text",
      frameId: 10,
      context: "watch",
    })),
  );
});

test("CLI: invalid preview ranges fail before broker startup", async (t) => {
  const ws = app(t);
  for (const options of [
    ["--start", "-1"],
    ["--start", "0.5"],
    ["--limit", "-1"],
    ["--limit", "1.5"],
  ])
    await assert.rejects(
      ws.invoke(["variables", "--variables-reference", "41", ...options]),
      /--start|--limit/,
    );
  assert.equal(existsSync(stateFile(ws.root)), false);
  assert.deepEqual(trace(ws), []);
});

test("CLI: variable preview errors preserve the adapter failure and permit a clean retry", async (t) => {
  const variables = [{ name: "leaf", value: "ok", variablesReference: 0 }];
  const ws = app(t, {
    variables,
    replyErrorsOnce: { variables: "injected variable lookup failure" },
  });
  await ws.launch();
  const base = [
    "variables",
    "--session",
    "trial",
    "--variables-reference",
    "41",
    "--json",
  ];
  await assert.rejects(ws.invoke(base), /injected variable lookup failure/);
  assert.equal(
    trace(ws).filter((message) => message.command === "variables").length,
    1,
  );
  const retry = await ws.invoke(base);
  assert.deepEqual(retry.json, { method: "variables", body: { variables } });
});

test("CLI: previews preserve short values and unrecognized adapter entries", async (t) => {
  const variables = [
    null,
    "adapter extension",
    { name: "boundary", value: "a".repeat(512), variablesReference: 0 },
  ];
  const ws = app(t, { variables });
  await ws.launch();
  const result = await ws.invoke([
    "variables",
    "--session",
    "trial",
    "--variables-reference",
    "41",
    "--json",
  ]);
  assert.deepEqual(result.json, { method: "variables", body: { variables } });
});

test("CLI: inspection guides select locals and expose expandable variables and evaluation", async (t) => {
  const ws = app(t, {
    replyBodiesOnce: {
      scopes: {
        scopes: [
          { name: "Locals", variablesReference: 41 },
          { name: "Globals", variablesReference: 42 },
        ],
      },
      variables: {
        variables: [
          { name: "budget", value: "Budget @ 0x123", variablesReference: 7 },
          { name: "leaf", value: "2", variablesReference: 0 },
        ],
      },
      evaluate: { result: "Budget @ 0x123", variablesReference: 8 },
    },
  });
  await ws.launch();
  await ws.invoke(["continue", "--session", "trial", "--apply"]);
  const scopes = await ws.invoke([
    "scopes",
    "--session",
    "trial",
    "--frame-id",
    "10",
    "--json",
  ]);
  assert.equal(scopes.notices.length, 1);
  assert.match(scopes.notices[0], /Read Locals:.*--variables-reference 41/);
  const variables = await ws.invoke([
    "variables",
    "--session",
    "trial",
    "--variables-reference",
    "41",
    "--json",
  ]);
  assert(
    variables.notices.some(
      (line) =>
        line.includes("Expand budget:") &&
        line.includes("--variables-reference 7"),
    ),
  );
  const evaluated = await ws.invoke([
    "evaluate",
    "budget",
    "--session",
    "trial",
    "--frame-id",
    "10",
    "--apply",
    "--json",
  ]);
  assert(
    evaluated.notices.some((line) => line.includes("--variables-reference 8")),
  );
});

test("CLI: malformed breakpoint replies report the protocol error and permit retry", async (t) => {
  const ws = app(t, {
    replyBodiesOnce: { setBreakpoints: { breakpoints: {} } },
  });
  await ws.launch();
  const args = [
    "set-breakpoints",
    "--file",
    "source.ts",
    "--lines",
    "4",
    "--session",
    "trial",
    "--apply",
    "--json",
  ];
  await assert.rejects(ws.invoke(args), /Invalid setBreakpoints response/);
  const reply = await ws.invoke(args);
  assert.equal(reply.code, 0);
  assert.equal(reply.json.body.breakpoints[0].verified, true);
  assert.equal((await ws.invoke(["sessions"])).json[0].adapterAlive, true);
});

test("CLI: an unverified breakpoint in a missing file returns guidance without losing the response", async (t) => {
  const ws = app(t, { unverified: true });
  await ws.launch();
  const reply = await ws.invoke([
    "set-breakpoints",
    "--file",
    "missing-file.ts",
    "--lines",
    "4",
    "--session",
    "trial",
    "--apply",
  ]);
  assert.equal(reply.code, 0);
  assert.equal(reply.json.body.breakpoints[0].verified, false);
  assert(reply.output.some((line) => line.includes("Unverified breakpoints")));
});

test("CLI: setup handles language separators and preserves explicit interpreter guidance", async (t) => {
  const ws = app(t);
  const result = await ws.invoke([
    "setup",
    "python，go",
    "--python",
    join(ws.root, "Python's interpreter"),
  ]);
  assert.equal(result.code, 1);
  assert(result.output[0].includes("Official docs:"));
  assert(result.output[0].includes("interpreter"));
  assert(result.output[1].includes("go install"));
  await assert.rejects(ws.invoke(["setup"]), /Specify languages/);
});

test("CLI: setup accepts optional apply with identical registration and no broker", async (t) => {
  const ws = app(t),
    file = join(ws.home, "dap.json"),
    entry = join(ws.root, "server.js");
  writeFileSync(entry, "");
  writeFileSync(
    file,
    JSON.stringify({
      adapters: {
        "js-debug": {
          command: process.execPath,
          args: [entry],
          transport: "stdio",
        },
      },
    }),
  );
  const args = ["setup", "typescript", "--js-debug", entry, "--json"];
  const initial = await ws.invoke(args),
    registered = readFileSync(file, "utf8");
  const confirmed = await ws.invoke([...args, "--apply"]);
  assert.equal(initial.code, 0);
  assert.equal(confirmed.code, 0);
  assert.deepEqual(confirmed.json, initial.json);
  assert.equal(readFileSync(file, "utf8"), registered);
  assert.equal(existsSync(stateFile(ws.root)), false);
});

test("CLI: separator-only setup input fails without rewriting configuration", async (t) => {
  const ws = app(t),
    file = join(ws.home, "dap.json"),
    before = readFileSync(file, "utf8");
  await assert.rejects(ws.invoke(["setup", ",，", " "]), /Specify languages/);
  assert.equal(readFileSync(file, "utf8"), before);
});

async function hook(
  t: TestContext,
  ws: ReturnType<typeof app>,
  input: Buffer,
  split?: number,
) {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("../dist/session-start.js", import.meta.url))],
    { cwd: ws.root, env: process.env, stdio: "pipe" },
  );
  ws.cleanup.push(() => {
    if (child.exitCode === null) child.kill();
  });
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  child.stdin.on("error", () => {});
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const timer = setTimeout(() => child.kill(), 5000);
  try {
    if (split !== undefined) {
      child.stdin.write(input.subarray(0, split));
      await new Promise((resolve) => setTimeout(resolve, 200));
      child.stdin.end(input.subarray(split));
    } else child.stdin.end(input);
    assert.equal(await exited, 0, stderr);
    return stdout.trim();
  } finally {
    clearTimeout(timer);
  }
}

test("hook: valid context reports adapters without starting a debugger", async (t) => {
  const ws = app(t);
  const result = JSON.parse(
    await hook(t, ws, Buffer.from(JSON.stringify({ cwd: ws.root }))),
  );
  assert.equal(result.hookSpecificOutput.hookEventName, "SessionStart");
  assert.match(result.hookSpecificOutput.additionalContext, /instrumented/);
  assert.equal(existsSync(stateFile(ws.root)), false);
  assert.equal(trace(ws).length, 0);
});

test("hook: fragmented UTF-8 preserves non-ASCII workspace paths", async (t) => {
  const ws = app(t),
    root = join(ws.root, "中文项目");
  mkdirSync(root);
  const input = Buffer.from(JSON.stringify({ cwd: root })),
    split = input.indexOf(Buffer.from("中")) + 1;
  const result = await hook(t, ws, input, split);
  assert(result, "valid UTF-8 hook input should produce context");
  assert.match(
    JSON.parse(result).hookSpecificOutput.additionalContext,
    /instrumented/,
  );
});

test("hook: malformed, oversized and invalid-directory inputs exit quietly", async (t) => {
  const ws = app(t);
  for (const input of [
    "{broken",
    "null",
    "[]",
    JSON.stringify({ cwd: join(ws.root, "missing") }),
    "x".repeat(1024 * 1024 + 1),
  ])
    assert.equal(await hook(t, ws, Buffer.from(input)), "");
  assert.equal(existsSync(stateFile(ws.root)), false);
});

test("hook: existing sessions are summarized without changing debugger state", async (t) => {
  const ws = app(t);
  await ws.launch();
  const before = trace(ws);
  const result = JSON.parse(
    await hook(t, ws, Buffer.from(JSON.stringify({ cwd: ws.root }))),
  );
  assert.match(
    result.hookSpecificOutput.additionalContext,
    /trial \(instrumented, starting\)/,
  );
  assert.deepEqual(trace(ws), before);
});
