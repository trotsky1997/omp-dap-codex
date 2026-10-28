import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  pathValue,
  assertResult,
  executeRow,
  serveJsonl,
  runFlow,
  loadFlow,
} from "../dist/flow.js";
import { workflowParameters, workflowMutates } from "../dist/workflow-cli.js";
import { workspace } from "./helpers.ts";

test("workflow references and assertions use own fields and typed comparisons", async () => {
  const results = new Map<string, unknown>();
  const run = async (argv: string[], io: { out: (line: string) => void }) => {
    io.out(JSON.stringify({ value: argv[1] || "hello", nested: { n: 2 } }));
    return 0;
  };
  await executeRow(
    {
      id: "one",
      argv: ["echo", "hello"],
      expect: [{ path: "nested.n", gt: 1 }],
    },
    run,
    results,
  );
  const result = await executeRow(
    {
      id: "two",
      argv: ["echo", { $ref: "one.value" }],
      expect: [{ path: "value", equals: "hello" }],
    },
    run,
    results,
  );
  assert.equal(result.result.value, "hello");
  assert.equal(pathValue({}, "__proto__.x"), undefined);
  await assert.rejects(
    executeRow(
      { id: "three", argv: ["echo", { $ref: "one.constructor" }] },
      run,
      results,
    ),
    /Unresolved/,
  );
  await assert.rejects(
    executeRow({ id: "one", argv: ["echo"] }, run, results),
    /unique/,
  );
  assert.throws(() => assertResult({ n: 2 }, [{ path: "n", equals: "2" }]), {
    code: "ASSERTION_FAILED",
  });
  assert.throws(
    () => assertResult({}, [{ path: "n", code: "eval" }]),
    /Unknown/,
  );
});
test("JSONL stays alive after malformed input, permission failure and split UTF-8", async () => {
  const output: any[] = [],
    seen: string[][] = [];
  const bytes = Buffer.from(
    '{"id":"one","argv":["echo","你好"]}\nno-json\n{"id":"two","argv":["change"]}\n{"id":"three","argv":["echo",{"$ref":"one.text"}]}',
  );
  await serveJsonl(
    Readable.from([
      bytes.subarray(0, 34),
      bytes.subarray(34, 35),
      bytes.subarray(35),
    ]),
    (line: string) => {
      output.push(JSON.parse(line));
    },
    async (argv: string[], io: { out: (line: string) => void }) => {
      seen.push(argv);
      if (argv[0] === "change")
        throw Object.assign(new Error("needs apply"), {
          code: "APPLY_REQUIRED",
        });
      io.out(JSON.stringify({ text: argv[1] }));
      return 0;
    },
  );
  assert.equal(output.length, 4);
  assert.equal(output[0].result.text, "你好");
  assert.equal(output[1].success, false);
  assert.equal(output[2].error.code, "APPLY_REQUIRED");
  assert.equal(output[3].result.text, "你好");
  assert(!seen[1].includes("--apply"));
});
test("JSONL rejects recursive workflow entry points and recovers after oversized rows", async () => {
  const output: any[] = [],
    runner = async () => 0;
  await serveJsonl(
    Readable.from([
      "x".repeat(8 * 1024 * 1024 + 1),
      '\n{"id":"safe","argv":["--version"]}\n',
    ]),
    (line: string) => {
      output.push(JSON.parse(line));
    },
    runner,
  );
  assert.equal(output[0].error.code, "INPUT_TOO_LARGE");
  assert.equal(output[1].success, true);
  await assert.rejects(
    executeRow(
      { id: "a", argv: ["--json", "recipe", "file"] },
      runner,
      new Map(),
    ),
    /Nested/,
  );
});
test("batch fail-fast, continue-on-error and opt-in apply preserve result errors", async () => {
  const seen: string[][] = [],
    runner = async (argv: string[], io: { out: (line: string) => void }) => {
      seen.push(argv);
      io.out(
        argv[0] === "bad"
          ? '{"error":{"code":"INJECTED","message":"failure"}}'
          : '{"ok":true}',
      );
      return argv[0] === "bad" ? 1 : 0;
    };
  const rows = [
    { id: "a", argv: ["read"] },
    { id: "b", argv: ["bad"] },
    { id: "c", argv: ["change"] },
  ];
  const first = await runFlow(
    rows,
    runner,
    { apply: true },
    (cmd: string) => cmd === "change",
  );
  assert.equal(first.completed, 2);
  assert.equal((first.steps[1] as any).error.code, "INJECTED");
  assert(!seen[0].includes("--apply"));
  const second = await runFlow(
    rows,
    runner,
    { apply: true, continueOnError: true },
    (cmd: string) => cmd === "change",
  );
  assert.equal(second.completed, 3);
  assert.equal(second.success, false);
  assert(seen.at(-1)?.includes("--apply"));
});

test("batch and JSONL bound long errors while preserving code, length and raw recovery", async () => {
  const message = "head-" + "x".repeat(8000) + "-tail";
  const runner = async () => {
    throw Object.assign(new Error(message), { code: "DIAGNOSTIC" });
  };
  const steps = [{ id: "failed", argv: ["fail"] }];
  const compact = await runFlow(steps, runner, {});
  assert.equal(compact.error?.messageLength, message.length);
  assert.equal(compact.error.code, "DIAGNOSTIC");
  assert(compact.error.message.length < 2100);
  assert(compact.error.message.endsWith("-tail"));
  const raw = await runFlow(steps, runner, { raw: true });
  assert.equal(raw.error?.message, message);
  const rows: any[] = [];
  await serveJsonl(
    Readable.from([
      '{"id":"one","argv":["fail"]}\n{"id":"two","argv":["fail","--raw"]}\n',
    ]),
    (line: string) => {
      rows.push(JSON.parse(line));
    },
    runner,
  );
  assert.equal(rows[0].error.messageLength, message.length);
  assert.equal(rows[1].error.message, message);
});
test("recipe loader and command arguments validate shape and mutation boundaries", (t) => {
  const ws = workspace(t),
    file = join(ws.root, "recipe.json");
  writeFileSync(file, '{"steps":[{"id":"one","argv":["sessions"]}]}');
  assert.equal(loadFlow(file).length, 1);
  writeFileSync(file, '{"steps":[]}');
  assert.throws(() => loadFlow(file), /1–500/);
  writeFileSync(file, '{"steps":[null]}');
  assert.throws(() => loadFlow(file), /unique id/);
  writeFileSync(
    file,
    '{"steps":[{"id":"same","argv":["sessions"]},{"id":"same","argv":["sessions"]}]}',
  );
  assert.throws(() => loadFlow(file), /unique id/);
  assert.equal(
    (
      workflowParameters("snapshot-save", { depth: "0", nodes: "2" }, [
        "before",
      ]) as any
    ).depth,
    0,
  );
  assert.throws(
    () => workflowParameters("snapshot-save", { nodes: "NaN" }, ["before"]),
    /integer/,
  );
  assert(workflowMutates("catch"));
  assert(workflowMutates("profile", "run"));
  assert(!workflowMutates("profile", "show"));
  assert(workflowMutates("record", "export"));
});
