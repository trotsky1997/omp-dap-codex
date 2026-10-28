import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { terminalModule } from "../dist/config.js";
import { Terminal } from "../dist/terminal.js";
import { workspace, until, broker, trace } from "./helpers.ts";
const nativeModule = terminalModule();

test("terminal: pipe input and EOF preserve literal Unicode data and never echo it in status", async (t) => {
  const ws = workspace(t),
    output: string[] = [];
  const term = new Terminal(
    "t1",
    "pipe",
    {
      args: [
        process.execPath,
        "-e",
        "let s='';process.stdin.setEncoding('utf8');process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>console.log(JSON.stringify({input:s,args:process.argv.slice(1)})))",
        "a b",
        "$(literal)",
      ],
      env: { TERM_TEST: "yes" },
    },
    ws.root,
    (_: string, value: string) => output.push(value),
    () => {},
  );
  ws.cleanup.push(() => term.close());
  const written = await term.input("你好 $(literal)", true, true);
  await until(() => term.exitCode !== null);
  assert.equal(term.exitCode, 0);
  assert.deepEqual(JSON.parse(output.join("")), {
    input: "你好 $(literal)\n",
    args: ["a b", "$(literal)"],
  });
  assert(!JSON.stringify(term.summary()).includes("literal"));
  assert(written.writtenBytes > 8);
  await assert.rejects(
    term.input("late", true, false),
    (e: any) => e.code === "TERMINAL_INPUT_CLOSED",
  );
});

test("terminal: invalid reverse arguments cannot start commands", (t) => {
  const ws = workspace(t);
  for (const args of [
    { args: [] },
    { args: [process.execPath], env: { X: 1 } },
    { args: [process.execPath], argsCanBeInterpretedByShell: true },
    { args: [process.execPath], cwd: join(ws.root, "missing") },
  ])
    assert.throws(
      () =>
        new Terminal(
          "bad",
          "pipe",
          args,
          ws.root,
          () => {},
          () => {},
        ),
      (e: any) => e.code === "INVALID_ARGUMENT",
    );
});

test(
  "terminal: real PTY exposes TTY input and window resizing",
  { skip: !nativeModule && "optional node-pty backend is absent" },
  async (t) => {
    const ws = workspace(t),
      modules = join(ws.home, "adapters/terminal/node_modules");
    mkdirSync(modules, { recursive: true });
    symlinkSync(
      dirname(dirname(nativeModule!)),
      join(modules, "node-pty"),
      "junction",
    );
    const output: string[] = [];
    const term = new Terminal(
      "pty",
      "pty",
      {
        args: [
          process.execPath,
          "-e",
          `process.stdout.on('resize',()=>console.log('resized:'+process.stdout.columns));console.log(JSON.stringify({tty:process.stdin.isTTY}));require('node:readline').createInterface({input:process.stdin}).once('line',line=>{console.log(JSON.stringify({line,columns:process.stdout.columns,rows:process.stdout.rows}));process.exit(0)})`,
        ],
      },
      ws.root,
      (_: string, value: string) => output.push(value),
      () => {},
    );
    ws.cleanup.push(() => term.close());
    await until(() => output.join("").includes('"tty":true'));
    term.resize(123, 37);
    await until(() => output.join("").includes("resized:123"));
    await term.input("typed", true, false);
    await until(() => term.exitCode !== null);
    assert(output.join("").includes('"line":"typed","columns":123,"rows":37'));
  },
);

test("terminal: reverse requests own a pipe process, concurrent input bypasses debugger waits, shutdown reaps it", async (t) => {
  const ws = broker(t, {
    earlyStop: true,
    noControlEvents: true,
    variables: [],
  });
  await ws.launch({ terminal: "pipe" });
  const init = trace(ws).find((message) => message.command === "initialize")!;
  assert.equal(init.arguments.supportsRunInTerminalRequest, true);
  assert.equal(init.arguments.supportsArgsCanBeInterpretedByShell, false);
  const reverse = await ws.request("reverse", {
    command: "runInTerminal",
    arguments: {
      args: [
        process.execPath,
        "-e",
        "process.stdin.setEncoding('utf8');process.stdin.on('data',d=>console.log('received:'+d.trim()))",
      ],
    },
  });
  assert.equal(reverse.body.success, true);
  const terminal = (await ws.dap.call("terminal"))[0];
  assert.equal(terminal.pid, reverse.body.body.processId);
  const session = ws.dap.get("default");
  await ws.request("continue");
  const waiting = ws.dap.call("run-to", {
    source: { path: "/target.ts" },
    line: 9,
    wait: 1,
  });
  await until(() => session.state === "running");
  const written = await ws.dap.call("input", {
    text: "secret-text",
    newline: true,
    eof: false,
  });
  assert(!JSON.stringify(written).includes("secret-text"));
  await until(() =>
    session.events.some(
      (event: any) =>
        event.event === "output" &&
        event.body.output.includes("received:secret-text"),
    ),
  );
  await session.client.sendRequest("emit", {
    events: [{ event: "stopped", body: { reason: "breakpoint", threadId: 7 } }],
  });
  await waiting;
  await ws.dap.call("shutdown");
  await until(() => {
    try {
      process.kill(terminal.pid, 0);
      return false;
    } catch {
      return true;
    }
  });
});

test("terminal: disabled reverse request and invalid terminal configuration fail before spawning", async (t) => {
  const ws = broker(t, { earlyStop: true });
  await ws.launch();
  const reply = await ws.request("reverse", {
    command: "runInTerminal",
    arguments: { args: [process.execPath] },
  });
  assert.equal(reply.body.success, false);
  assert.match(reply.body.message, /--terminal/);
  await assert.rejects(
    ws.launch({ session: "invalid", terminal: "external" }),
    (e: any) => e.code === "INVALID_ARGUMENT",
  );
  await assert.rejects(
    ws.launch({ session: "invalid", columns: 80 }),
    (e: any) => e.code === "INVALID_ARGUMENT",
  );
  assert.equal(ws.dap.starting.size, 0);
});
