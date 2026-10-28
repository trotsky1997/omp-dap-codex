import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { join, delimiter } from "node:path";
import {
  MessageFramer,
  MessageFramingError,
  encodeMessageFrame,
} from "../dist/dap/message-framing.js";
import { loadConfig, readJson, resolveAdapter } from "../dist/config.js";
import { run } from "../dist/cli.js";
import { workspace } from "./helpers.ts";

test("framing: every byte split preserves UTF-8 and concatenated messages", () => {
  const messages = [
    { value: "中文🙂" },
    { seq: 0, body: "\r\n\r\n" },
    { value: [1, null, true] },
  ];
  const bytes = Buffer.concat(messages.map(encodeMessageFrame));
  for (let split = 0; split <= bytes.length; split++) {
    const parser = new MessageFramer(bytes.subarray(0, split));
    const actual = [...parser.drain(() => assert.fail("unexpected resync"))];
    parser.push(bytes.subarray(split));
    actual.push(...parser.drain(() => assert.fail("unexpected resync")));
    assert.deepEqual(
      actual.map((text) => JSON.parse(text)),
      messages,
      `split ${split}`,
    );
    assert.equal(parser.remainder().length, 0);
  }
});

test("framing: seeded chunk partitions and mid-body handoff", () => {
  const messages = Array.from({ length: 40 }, (_, id) => ({
    id,
    text: "变量🙂".repeat(id % 7),
  }));
  const bytes = Buffer.concat(messages.map(encodeMessageFrame));
  for (let seed = 1; seed <= 16; seed++) {
    const parser = new MessageFramer(Buffer.alloc(0)),
      actual: string[] = [];
    let random = seed;
    for (let offset = 0; offset < bytes.length; ) {
      random = (random * 1664525 + 1013904223) >>> 0;
      const size = 1 + (random % 97);
      parser.push(bytes.subarray(offset, (offset += size)));
      actual.push(...parser.drain(() => assert.fail("unexpected resync")));
    }
    assert.deepEqual(
      actual.map((text) => JSON.parse(text)),
      messages,
      `seed ${seed}`,
    );
  }
  const frame = encodeMessageFrame(messages[0]),
    partial = new MessageFramer(frame.subarray(0, frame.length - 2));
  assert.deepEqual([...partial.drain(() => {})], []);
  const resumed = new MessageFramer(partial.remainder());
  resumed.push(frame.subarray(-2));
  assert.deepEqual(
    [...resumed.drain(() => {})].map((text) => JSON.parse(text)),
    [messages[0]],
  );
});

test("framing: noise recovery, extra headers and case-insensitive length", () => {
  const noise: string[] = [];
  const parser = new MessageFramer(
    Buffer.from(
      "adapter banner\r\n\r\ncontent-length:\t2\r\nContent-Type: application/json\r\n\r\n{}",
    ),
  );
  assert.deepEqual(
    [...parser.drain((text: string) => noise.push(text))],
    ["{}"],
  );
  assert.deepEqual(noise, ["adapter banner"]);
});

test("framing: hostile lengths fail permanently without retaining data", async (t) => {
  for (const length of [
    "-1",
    "1.5",
    "nope",
    "16777217",
    "9007199254740992",
    "2\r\nContent-Length: 2",
  ]) {
    await t.test(length, () => {
      const parser = new MessageFramer(
        Buffer.from(`Content-Length: ${length}\r\n\r\n{}`),
      );
      assert.throws(() => [...parser.drain(() => {})], MessageFramingError);
      assert.equal(parser.remainder().length, 0);
      assert.throws(() => parser.push(Buffer.from("{}")), MessageFramingError);
      assert.throws(() => [...parser.drain(() => {})], MessageFramingError);
    });
  }
  assert.throws(
    () => [...new MessageFramer(Buffer.alloc(16384, 65)).drain(() => {})],
    /header exceeds/,
  );
  assert.throws(
    () => encodeMessageFrame({ text: "x".repeat(16777216) }),
    /16 MiB/,
  );
});

test("framing: invalid UTF-8 never silently changes a JSON string", async (t) => {
  for (const bytes of [
    [0xc3],
    [0xc0, 0xaf],
    [0xed, 0xa0, 0x80],
    [0xf4, 0x90, 0x80, 0x80],
  ])
    await t.test(Buffer.from(bytes).toString("hex"), () => {
      const body = Buffer.concat([
        Buffer.from('{"value":"'),
        Buffer.from(bytes),
        Buffer.from('"}'),
      ]);
      const parser = new MessageFramer(
        Buffer.concat([
          Buffer.from(`Content-Length: ${body.length}\r\n\r\n`),
          body,
          encodeMessageFrame({ later: "must not be dispatched" }),
        ]),
      );
      assert.throws(
        () => [...parser.drain(() => {})],
        (error) => {
          assert(error instanceof MessageFramingError);
          assert.match(error.message, /UTF-8/);
          return true;
        },
      );
      assert.equal(parser.remainder().length, 0);
      assert.throws(
        () => parser.push(encodeMessageFrame({ retry: true })),
        MessageFramingError,
      );
    });
});

test("framing: a literal replacement character remains valid UTF-8 across every byte split", () => {
  const value = { text: "真实的�和中文🙂" };
  const frame = encodeMessageFrame(value);
  for (let split = 0; split <= frame.length; split++) {
    const parser = new MessageFramer(frame.subarray(0, split));
    const bodies = [...parser.drain(() => assert.fail("resync"))];
    parser.push(frame.subarray(split));
    bodies.push(...parser.drain(() => assert.fail("resync")));
    assert.deepEqual(
      bodies.map((text) => JSON.parse(text)),
      [value],
    );
  }
});

test("config: project overrides win without mutating defaults", (t) => {
  const ws = workspace(t);
  writeFileSync(
    join(ws.home, "dap.json"),
    JSON.stringify({
      adapters: { gdb: { command: process.execPath, args: ["user"] } },
    }),
  );
  mkdirSync(join(ws.root, ".codex"));
  writeFileSync(
    join(ws.root, ".codex/dap.json"),
    JSON.stringify({ adapters: { gdb: { args: ["project"] } } }),
  );
  const loaded = loadConfig(ws.root);
  assert.deepEqual(loaded.gdb.args, ["project"]);
  assert.equal(loaded.gdb.command, process.execPath);
  loaded.gdb.args.push("mutation");
  assert.deepEqual(loadConfig(ws.root).gdb.args, ["project"]);
});

test("config: malformed and unsafe adapter shapes are rejected", (t) => {
  const ws = workspace(t),
    file = join(ws.home, "dap.json");
  for (const value of [null, [], 1, "value"]) {
    writeFileSync(file, JSON.stringify(value));
    assert.throws(() => readJson(file), /JSON object/);
  }
  for (const override of [
    { command: "" },
    { args: "--stdio" },
    { args: [1] },
    { launchDefaults: [] },
    { languages: [false] },
    { transport: "udp" },
    { transport: "tcp-listen", args: [] },
  ]) {
    writeFileSync(
      file,
      JSON.stringify({
        adapters: { injected: { command: process.execPath, ...override } },
      }),
    );
    assert.throws(
      () => loadConfig(ws.root),
      /Adapter injected|needs a command/,
    );
  }
});

test("config: an explicit missing LLDB command never selects a different installation", (t) => {
  const ws = workspace(t);
  assert.equal(
    resolveAdapter(
      "lldb-dap",
      { command: join(ws.root, "missing-lldb"), args: [] },
      ws.root,
    ),
    undefined,
  );
});

test(
  "config: Linux LLVM discovery respects executable bits, versions and PATH order",
  { skip: process.platform !== "linux" },
  (t) => {
    const ws = workspace(t),
      first = join(ws.root, "first"),
      second = join(ws.root, "second"),
      previous = process.env.PATH;
    mkdirSync(first);
    mkdirSync(second);
    try {
      for (const [directory, name, mode] of [
        [first, "lldb-dap-17", 0o755],
        [first, "lldb-dap-18", 0o755],
        [first, "lldb-dap-99", 0o644],
        [second, "lldb-dap-20", 0o755],
      ] as const) {
        const file = join(directory, name);
        writeFileSync(file, "#!/bin/sh\nexit 0\n");
        chmodSync(file, mode);
      }
      process.env.PATH = [first, second].join(delimiter);
      assert.equal(
        resolveAdapter("lldb-dap", { command: "lldb-dap", args: [] }, ws.root)
          ?.resolvedCommand,
        join(first, "lldb-dap-18"),
      );
      assert.equal(
        resolveAdapter(
          "lldb-dap",
          { command: "explicit-missing", args: [] },
          ws.root,
        ),
        undefined,
      );
    } finally {
      process.env.PATH = previous;
    }
  },
);

test("CLI: mutation guard and invalid input do not start a broker", async (t) => {
  const ws = workspace(t);
  for (const args of [
    ["launch", "--program", process.execPath],
    ["attach", "--pid", "1"],
    ["continue"],
    ["next"],
    ["evaluate", "value"],
    ["terminate"],
    ["shutdown"],
    ["request", "evaluate", "--arguments", "{}"],
  ]) {
    await assert.rejects(run(args), /--apply/);
  }
  for (const args of [
    ["attach", "--port", "0", "--apply"],
    ["attach", "--port", "65536", "--apply"],
    ["launch", "--program", process.execPath, "--launch-json", "[]", "--apply"],
    ["request", "threads", "--arguments", "[]"],
    ["events", "--unknown"],
    ["events", "--wait", "NaN"],
  ]) {
    await assert.rejects(run(args));
  }
  assert.equal(existsSync(join(ws.root, "state")), false);
});
