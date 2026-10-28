import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cargoTarget, prepareTest } from "../dist/test-target.js";
import { adapter, broker, trace, workspace } from "./helpers.ts";
import type { AdapterProcess } from "../src/dap/runtime.js";

test("test targets: Cargo selects only runnable test artifacts and retains package cwd metadata", () => {
  const artifact = {
    reason: "compiler-artifact",
    profile: { test: true },
    executable: "/w/target/test",
    manifest_path: "/w/crate/Cargo.toml",
    target: { name: "suite", kind: ["test"] },
  };
  assert.deepEqual(
    cargoTarget(
      [
        "compiler noise",
        JSON.stringify({ ...artifact, profile: { test: false } }),
        JSON.stringify(artifact),
        JSON.stringify(artifact),
      ].join("\n"),
    ),
    artifact,
  );
  for (const values of [
    [],
    [artifact, { ...artifact, executable: "/w/target/other" }],
  ])
    assert.throws(
      () => cargoTarget(values.map((v) => JSON.stringify(v)).join("\n")),
      (e: any) => e.code === "TEST_TARGET_AMBIGUOUS",
    );
});

test("test targets: pytest keeps a parameterized nodeid as one argv token", async (t) => {
  const ws = workspace(t);
  const owner = {
    check() {},
    process() {
      assert.fail("pytest must not start a preparatory process");
    },
    output() {},
  };
  const plan = await prepareTest(
    {
      runner: "pytest",
      selector: "tests/a.py::test_case[value with spaces]",
      args: ["-q"],
    },
    ws.root,
    adapter(ws),
    100,
    owner,
  );
  assert.equal(plan.module, "pytest");
  assert.deepEqual(plan.programArgs, [
    "tests/a.py::test_case[value with spaces]",
    "-s",
    "-q",
  ]);
});

test("test targets: a fragmented Vitest inspector URL is discovered and large UTF-8 stdout is drained", async (t) => {
  const ws = workspace(t),
    dir = join(ws.root, "node_modules/vitest"),
    chunks: string[] = [];
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "vitest",
      exports: { "./package.json": "./package.json" },
    }),
  );
  writeFileSync(join(ws.root, "one.test.ts"), "");
  writeFileSync(
    join(dir, "vitest.mjs"),
    `process.stdout.write('值'.repeat(50000)); process.stderr.write('Debugger listening on ws://127.0.0.1:'); setTimeout(()=>process.stderr.write('9237/owned\\n'),10);setInterval(()=>{},1000);`,
  );
  let job: AdapterProcess | undefined;
  ws.cleanup.push(async () => {
    job?.kill();
    await job?.exited;
  });
  const plan = await prepareTest(
    { runner: "vitest", selector: "one.test.ts" },
    ws.root,
    adapter(ws),
    1500,
    {
      check() {},
      process(p: AdapterProcess) {
        job = p;
      },
      output(category: string, text: string) {
        if (category === "stdout") chunks.push(text);
      },
    },
  );
  assert.equal(
    plan.attachArguments?.websocketAddress,
    "ws://127.0.0.1:9237/owned",
  );
  assert.equal(chunks.join(""), "值".repeat(50000));
});

test("test targets: Vitest honors the selected Node runtime, arguments and environment", async (t) => {
  const ws = workspace(t),
    dir = join(ws.root, "node_modules/vitest"),
    receipt = join(ws.root, "runtime.json");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "vitest",
      exports: { "./package.json": "./package.json" },
    }),
  );
  writeFileSync(join(ws.root, "one.test.ts"), "");
  const worker = join(ws.root, "worker.cjs"),
    preload = join(ws.root, "preload with spaces.cjs");
  writeFileSync(preload, "globalThis.dapPreload='selected'");
  writeFileSync(
    worker,
    "process.send({executable:process.execPath,args:process.execArgv,options:process.env.NODE_OPTIONS,stackLimit:Error.stackTraceLimit,preload:globalThis.dapPreload});setInterval(()=>{},1000)",
  );
  writeFileSync(
    join(dir, "vitest.mjs"),
    `import fs from 'node:fs';import {fork} from 'node:child_process';const child=fork(${JSON.stringify(worker)},[],{execArgv:[]});child.on('message',worker=>{fs.writeFileSync(${JSON.stringify(receipt)},JSON.stringify({executable:process.execPath,args:process.execArgv,worker,value:process.env.DX_NODE_SENTINEL}));process.stderr.write('Debugger listening on ws://127.0.0.1:9237/owned\\n');});setInterval(()=>{},1000);`,
  );
  let job: AdapterProcess | undefined;
  ws.cleanup.push(async () => {
    job?.kill();
    await job?.exited;
  });
  const config = {
    ...adapter(ws),
    resolvedCommand: join(ws.root, "missing-adapter-node"),
  };
  const plan = await prepareTest(
    { runner: "vitest", selector: "one.test.ts" },
    ws.root,
    config,
    1500,
    {
      check() {},
      process(p: AdapterProcess) {
        job = p;
      },
      output() {},
    },
    {
      runtimeExecutable: process.execPath,
      runtimeArgs: [
        "--no-warnings",
        "--stack-trace-limit=17",
        "--require",
        preload,
      ],
      env: { DX_NODE_SENTINEL: "selected" },
    },
  );
  const runtime = JSON.parse(readFileSync(receipt, "utf8"));
  assert.equal(runtime.executable, process.execPath);
  assert(runtime.args.includes("--no-warnings"));
  assert.equal(runtime.worker.executable, process.execPath);
  assert.deepEqual(runtime.worker.args, []);
  assert.equal(runtime.worker.stackLimit, 17);
  assert.equal(runtime.worker.preload, "selected");
  assert(runtime.worker.options.includes("--no-warnings"));
  assert.equal(runtime.value, "selected");
  assert("runtimeExecutable" in plan.test);
  assert.equal(plan.test.runtimeExecutable, process.execPath);
  for (const launch of [
    { runtimeExecutable: "" },
    { runtimeExecutable: 42 },
    { runtimeArgs: ["--no-warnings", 42] },
    { runtimeArgs: null },
  ]) {
    let spawned = false;
    await assert.rejects(
      prepareTest(
        { runner: "vitest", selector: "one.test.ts" },
        ws.root,
        config,
        1500,
        {
          check() {},
          process(p: AdapterProcess) {
            spawned = true;
            ws.cleanup.push(async () => {
              p.kill();
              await p.exited;
            });
          },
          output() {},
        },
        launch,
      ),
      { code: "INVALID_ARGUMENT" },
    );
    assert.equal(spawned, false);
  }
});

test("test targets: failed worker startup cleans its owned process without starting a DAP adapter", async (t) => {
  const ws = broker(t, {}, "js-debug"),
    dir = join(ws.root, "node_modules/vitest"),
    pidFile = join(ws.root, "pid");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "vitest",
      exports: { "./package.json": "./package.json" },
    }),
  );
  writeFileSync(join(ws.root, "one.test.ts"), "");
  writeFileSync(
    join(dir, "vitest.mjs"),
    `import fs from 'node:fs';fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));process.stderr.write('injected runner failure');process.exit(2);`,
  );
  await assert.rejects(
    ws.dap.call("test", {
      test: { runner: "vitest", selector: "one.test.ts" },
      timeout: 1,
    }),
    (e: any) => e.code === "TEST_STARTUP_FAILED",
  );
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.throws(
    () => process.kill(pid, 0),
    (e: any) => e.code === "ESRCH",
  );
  assert.deepEqual(trace(ws), []);
  assert.equal(ws.dap.starting.size, 0);
  assert.deepEqual(await ws.dap.call("sessions"), []);
});
