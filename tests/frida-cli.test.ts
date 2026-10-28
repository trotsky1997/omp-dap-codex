import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { fridaParameters } from "../dist/frida-cli.js";
import type { Json } from "../src/dap/types.js";
import { workspace } from "./helpers.ts";

test("frida cli: trace options preserve typed selections, file paths and fractional durations", () => {
  const { method, parameters } = fridaParameters(
    "trace",
    {
      capture: "i32,utf8",
      sample: "3",
      "max-events": "7",
      duration: "0.5",
      output: "calls.jsonl",
    },
    ["lib!work"],
  );
  const p = parameters as Json;
  assert.equal(method, "fridaTrace");
  assert.equal(p.durationMs, 500);
  assert.equal(p.sample, 3);
  assert.equal(p.limit, 7);
  assert.deepEqual(p.capture, ["i32", "utf8"]);
  assert(p.output.endsWith("/calls.jsonl"));
  for (const args of [
    { capture: "i33" },
    { sample: "0" },
    { duration: "NaN" },
    { "return-type": "float" },
  ])
    assert.throws(() => fridaParameters("trace", args, ["f"]));
});
test("frida cli: memory commands reject malformed values and encode bytes exactly", () => {
  assert.equal(
    (
      fridaParameters("memory-write", { data: "00 ff 01", offset: "-2" }, [
        "0x1234",
      ]).parameters as Json
    ).data,
    "AP8B",
  );
  for (const [command, args, pos] of [
    ["memory-write", { data: "abc" }, ["0x1234"]],
    ["memory-read", { count: "65537" }, ["0x1234"]],
    ["memory-search", { pattern: "bad!" }, ["0x1234"]],
    ["memory-read", {}, ["name"]],
  ] as [string, Record<string, string>, string[]][])
    assert.throws(() => fridaParameters(command, args, pos));
});
test("frida cli: script file loading and function breakpoint JSON retain source and predicates", (t) => {
  const ws = workspace(t),
    file = join(ws.root, "probe.js");
  writeFileSync(file, "console.log('hello')\n");
  const p = fridaParameters("script-load", {}, [file]).parameters as Json;
  assert.equal(p.name, "probe");
  assert.equal(p.source, "console.log('hello')\n");
  const bps = [
    {
      name: "f",
      when: "return",
      condition: "retval.toInt32() < 0",
      hitCondition: ">=2",
    },
  ];
  assert.deepEqual(
    (
      fridaParameters(
        "set-function-breakpoints",
        { "breakpoints-json": JSON.stringify(bps) },
        [],
      ).parameters as Json
    ).breakpoints,
    bps,
  );
  assert.throws(() =>
    fridaParameters(
      "set-function-breakpoints",
      { "breakpoints-json": "[null]" },
      [],
    ),
  );
});
