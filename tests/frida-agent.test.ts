import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { agentSource } from "../dist/frida-agent.js";
import type { Json } from "../src/dap/types.js";

interface Pointer {
  toString(): string;
  toJSON(): string;
  sub(base: Pointer): Pointer;
  add(offset: number): Pointer;
  toInt32(): number;
  toUInt32(): number;
  isNull(): boolean;
}
function pointer(value: number): Pointer {
  return {
    toString: () => `0x${value.toString(16)}`,
    toJSON: () => `0x${value.toString(16)}`,
    sub: (base: ReturnType<typeof pointer>) =>
      pointer(value - Number(base.toString())),
    add: (offset) => pointer(value + offset),
    toInt32: () => value | 0,
    toUInt32: () => value >>> 0,
    isNull: () => value === 0,
  };
}
function agent(options: Json = {}) {
  const messages: Json[] = [],
    commands: Json[] = [],
    hooks: Json[] = [],
    detached: string[] = [];
  const scheduled: (() => void)[] = [];
  const module = {
    name: "app",
    base: pointer(0x1000),
    findSymbolByName: (name: string) =>
      name === "local" ? pointer(0x1001) : null,
    findExportByName: (name: string) =>
      name === "exported" ? pointer(0x1002) : null,
  };
  const rpc: Json = {};
  let threadObserver: Json = {};
  let inException = false;
  let moduleObserver: Json = {},
    exceptionHandler: (details: Json) => boolean = () => false;
  const modules = new Map<string, Json>([["app", module]]),
    hardware: Json[] = [];
  const memory = new Uint8Array(65536);
  const nativePointer = (value: number): any => ({
    ...pointer(value),
    add: (offset: number) => nativePointer(value + offset),
    readByteArray: (size: number) => memory.slice(value, value + size).buffer,
    writeByteArray: (bytes: number[]) => memory.set(bytes, value),
    readU8: () => memory[value],
    readUtf8String: (size: number) => {
      const bytes = memory.subarray(value, value + size);
      if (bytes.includes(0)) throw new Error("NUL in requested UTF8 slice");
      return new TextDecoder("utf8", { fatal: true }).decode(bytes);
    },
  });
  memory.set(Buffer.from("fixture-text"), 0x2000);
  runInNewContext(agentSource, {
    ArrayBuffer,
    Uint8Array,
    rpc,
    setImmediate: (callback: () => void) => scheduled.push(callback),
    setTimeout,
    clearTimeout,
    Process: {
      getCurrentThreadId: () => 9,
      setExceptionHandler: (handler: typeof exceptionHandler) => {
        exceptionHandler = handler;
      },
      enumerateThreads: () => {
        throw new Error(
          "hook-time polling must not capture other thread contexts",
        );
      },
      attachThreadObserver: (callbacks: Json) => {
        threadObserver = callbacks;
        for (const thread of [{ id: 9 }, { id: 10, name: "worker" }])
          callbacks.onAdded({
            ...thread,
            setHardwareWatchpoint: (
              id: number,
              address: Pointer,
              size: number,
              access: string,
            ) => {
              if (options.hardwareError)
                throw new Error("injected hardware failure");
              hardware.push({
                thread: thread.id,
                id,
                address: String(address),
                size,
                access,
              });
            },
            unsetHardwareWatchpoint: (id: number) => {
              if (inException)
                throw new Error("signal handler cannot modify debug registers");
              hardware.push({ unset: id, thread: thread.id });
            },
          });
        return { detach() {} };
      },
      findModuleByName: (name: string) => modules.get(name) || null,
      getModuleByName: (name: string) => {
        const m = modules.get(name);
        if (!m) throw new Error("Module missing");
        return m;
      },
      enumerateModules: () => Array.from(modules.values()),
      attachModuleObserver: (callbacks: Json) => {
        moduleObserver = callbacks;
        return { detach() {} };
      },
      findModuleByAddress: () => (options.noModule ? null : module),
    },
    DebugSymbol: {
      findFunctionsNamed: (name: string) =>
        name === "local" ? [pointer(0x1001)] : [],
      fromAddress: () =>
        options.noSymbol
          ? {}
          : { name: "add", fileName: "C:\\src\\main.c", lineNumber: 4 },
    },
    Module: {
      findGlobalExportByName: (name: string) =>
        name === "global" ? pointer(0x1003) : null,
    },
    Thread: {
      backtrace: (context: Json) => {
        if (options.backtraceError) throw new Error("injected unwind failure");
        if (options.callerOnly) return [pointer(0x2000)];
        return [context.pc];
      },
    },
    Backtracer: { ACCURATE: 1 },
    ptr: (address: string) => nativePointer(Number(address)),
    Memory: {
      scan: (
        address: Pointer,
        count: number,
        pattern: string,
        callbacks: Json,
      ) => {
        const start = Number(String(address)),
          parts = pattern.split(/\s+/);
        for (let offset = 0; offset <= count - parts.length; offset++) {
          if (
            parts.every(
              (p: string, i: number) =>
                p === "??" || memory[start + offset + i] === parseInt(p, 16),
            )
          )
            if (
              callbacks.onMatch(nativePointer(start + offset), parts.length) ===
              "stop"
            )
              break;
        }
        callbacks.onComplete();
      },
    },
    Interceptor: {
      attach: (address: ReturnType<typeof pointer>, callbacks: Json) => {
        if (address.toString() === "0xdead")
          throw new Error("injected attach failure");
        hooks.push({ address: address.toString(), callbacks });
        return { detach: () => detached.push(address.toString()) };
      },
    },
    send: (message: Json) => messages.push(JSON.parse(JSON.stringify(message))),
    recv: (_type: string, callback: (message: Json) => void) => ({
      wait() {
        for (const callback of scheduled.splice(0)) {
          const previous = inException;
          inException = false;
          try {
            callback();
          } finally {
            inException = previous;
          }
        }
        assert(commands.length, "hook must receive continue to finish");
        callback({ payload: commands.shift() });
      },
    }),
  });
  const set = (breakpoints: Json[]) =>
    JSON.parse(JSON.stringify(rpc.exports.setFunctionBreakpoints(breakpoints)));
  const hit = (registers: Json = {}) => {
    hooks
      .at(-1)!
      .callbacks.onEnter.call(
        { threadId: 9, context: { pc: pointer(0x1001), ...registers } },
        [pointer(7), pointer(8)],
      );
  };
  return {
    rpc: rpc.exports,
    set,
    hit,
    messages,
    commands,
    hooks,
    detached,
    threadObserver,
    get moduleObserver() {
      return moduleObserver;
    },
    modules,
    memory,
    ptr: nativePointer,
    hardware,
    exception: (details: Json) => {
      inException = true;
      try {
        return exceptionHandler(details);
      } finally {
        inException = false;
      }
    },
  };
}

test("frida agent: observed thread metadata follows additions, renames and removals without polling contexts", () => {
  const a = agent();
  a.threadObserver.onAdded({ id: 11, name: "new" });
  a.threadObserver.onRenamed({ id: 10, name: "renamed" });
  a.threadObserver.onRemoved({ id: 9 });
  assert.deepEqual(JSON.parse(JSON.stringify(a.rpc.threads())), [
    { id: 10, name: "renamed" },
    { id: 11, name: "new" },
  ]);
});

test("frida agent: structured evaluations retain objects and arrays while pointers stay readable", () => {
  const a = agent();
  assert.equal(
    a.rpc.evaluate("({answer:42,nested:{ok:true}})"),
    '{"answer":42,"nested":{"ok":true}}',
  );
  assert.equal(a.rpc.evaluate("[1,{answer:42}]"), '[1,{"answer":42}]');
  assert.equal(a.rpc.evaluate('ptr("0x1234")'), "0x1234");
});

test("frida agent: the current instruction is present before a caller-only unwind", () => {
  const a = agent({ callerOnly: true });
  a.set([{ name: "local" }]);
  a.commands.push({ op: "continue" });
  a.hit();
  assert.deepEqual(
    a.messages[0].frames.map(
      (frame: Json) => frame.instructionPointerReference,
    ),
    ["0x1001", "0x2000"],
  );
});

test("frida agent: symbols, exports, module-qualified names and literal addresses resolve", () => {
  const a = agent();
  assert.deepEqual(
    a.set(
      ["local", "global", "app!local", "app!exported", "0x1010"].map(
        (name) => ({ name }),
      ),
    ),
    [1, 2, 3, 4, 5].map((id) => ({ id, verified: true })),
  );
  assert.deepEqual(
    a.hooks.map((h) => h.address),
    ["0x1001", "0x1003", "0x1001", "0x1002", "0x1010"],
  );
  a.set([]);
  assert.deepEqual(a.detached, [
    "0x1001",
    "0x1003",
    "0x1001",
    "0x1002",
    "0x1010",
  ]);
});

test("frida agent: invalid and pending breakpoints do not block valid peers", () => {
  const a = agent();
  const result = a.set([
    { name: "" },
    { name: "local", condition: "x(" },
    { name: "local", hitCondition: "-2" },
    { name: "missing" },
    { name: "absent!local" },
    { name: "0xdead" },
    { name: "local" },
  ]);
  assert.deepEqual(
    result.map((b: Json) => b.verified),
    [false, false, false, false, false, false, true],
  );
  assert.match(result[0].message, /name or address is required/);
  assert.equal(result[3].pending, true);
  assert.match(result[3].message, /Waiting for function/);
  assert.match(result[5].message, /injected attach failure/);
});

test("frida agent: entry predicates and hit counts filter before pausing; condition errors preserve execution", () => {
  const a = agent();
  a.set([
    { name: "local", condition: "args[0].toInt32() === 7", hitCondition: "%2" },
  ]);
  a.hit();
  assert.equal(a.messages.length, 0);
  a.commands.push({ op: "continue" });
  a.hit();
  assert.equal(a.messages[0].hitCount, 2);
  assert.equal(a.messages[0].type, "codex-dap-stopped");
  a.set([{ name: "local", condition: "missing.value" }]);
  a.hit();
  assert.match(a.messages.at(-1)!.message, /Condition.*failed/);
});
test("frida agent: return breakpoints expose retval, arguments and per-invocation hit counts", () => {
  const a = agent();
  a.set([
    {
      name: "local",
      when: "return",
      condition: "retval.toInt32() === -1",
      hitCondition: ">=2",
    },
  ]);
  const hook = a.hooks[0].callbacks,
    first = { threadId: 9, context: { pc: pointer(0x1001) } },
    second = { threadId: 10, context: { pc: pointer(0x1001) } };
  hook.onEnter.call(first, [pointer(7)]);
  hook.onEnter.call(second, [pointer(8)]);
  hook.onLeave.call(first, pointer(-1));
  assert.equal(a.messages.length, 0);
  a.commands.push(
    {
      op: "evaluate",
      id: 1,
      expression: "({arg:args[0].toInt32(),result:retval.toInt32(),hitCount})",
    },
    { op: "continue" },
  );
  hook.onLeave.call(second, pointer(-1));
  assert.equal(a.messages[0].when, "return");
  assert.deepEqual(JSON.parse(a.messages[1].result), {
    arg: 8,
    result: -1,
    hitCount: 2,
  });
});
test("frida agent: deferred symbols bind once on module load and rebind after unload", () => {
  const a = agent();
  const result = a.set([{ name: "later!work" }]);
  assert.equal(result[0].pending, true);
  const late = {
    name: "later",
    base: pointer(0x3000),
    findSymbolByName: () => pointer(0x3001),
  };
  a.modules.set("later", late);
  a.moduleObserver.onAdded(late);
  a.moduleObserver.onAdded(late);
  assert.equal(a.hooks.length, 1);
  assert.equal(a.messages[0].breakpoint.verified, true);
  // The mock address resolver associates this address with app.
  a.moduleObserver.onRemoved({ name: "app" });
  assert.equal(a.messages[1].breakpoint.verified, false);
  a.moduleObserver.onAdded(late);
  assert.equal(a.hooks.length, 2);
});
test("frida agent: sampled return traces retain correlation, typed values and full aggregate counts", () => {
  const a = agent();
  a.rpc.traceStart({
    id: "tr1",
    name: "local",
    capture: ["i32", "utf8"],
    returnType: "i32",
    sample: 2,
  });
  const h = a.hooks[0].callbacks;
  for (let i = 1; i <= 4; i++) {
    const call = { threadId: 9, context: { pc: pointer(0x1001) } };
    h.onEnter.call(call, [a.ptr(i), a.ptr(0x2000)]);
    h.onLeave.call(call, a.ptr(i % 2));
  }
  const emitted = a.messages.filter((m) => m.type === "codex-dap-trace");
  assert.equal(emitted.at(-1)!.summary.calls, 4);
  assert.equal(emitted.at(-1)!.summary.matched, 4);
  assert.deepEqual(
    emitted.filter((m) => m.record).map((m) => m.record.callId),
    [2, 4],
  );
  assert.deepEqual(emitted[1].record.args, [2, "fixture-text"]);
  assert.equal(emitted[1].record.retval, 0);
  a.rpc.traceStop("tr1");
  assert.equal(a.messages.at(-1)!.active, false);
  assert.throws(() => a.rpc.traceStop("tr1"), /Unknown trace/);
});

test("frida agent: UTF8 trace values stop at NUL, bound long strings and count prototype-like return values safely", () => {
  const a = agent();
  a.memory.set(Buffer.from("__proto__"), 0x2100);
  a.memory.fill(65, 0x2200, 0x2200 + 300);
  a.rpc.traceStart({
    id: "tr1",
    name: "local",
    capture: ["utf8"],
    returnType: "utf8",
    sample: 1,
  });
  const h = a.hooks[0].callbacks;
  for (const arg of [0x2000, 0x2200]) {
    const ctx = { threadId: 9, context: { pc: pointer(0x1001) } };
    h.onEnter.call(ctx, [a.ptr(arg)]);
    h.onLeave.call(ctx, a.ptr(0x2100));
  }
  const first = a.messages[0],
    second = a.messages[1];
  assert.equal(first.record.args[0], "fixture-text");
  assert.equal(second.record.args[0].truncated, true);
  assert.equal(second.record.args[0].value.length, 256);
  assert.equal(second.summary.returns.__proto__, 2);
  a.rpc.traceStop("tr1");
});

test("frida agent: timed traces detach without another native invocation", async () => {
  const a = agent();
  a.rpc.traceStart({
    id: "timed",
    name: "local",
    capture: [],
    sample: 1,
    durationMs: 5,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(a.messages.at(-1)!.active, false);
  assert(a.detached.includes("0x1001"));
});
test("frida agent: bounded memory access, write and wildcard search preserve bytes", async () => {
  const a = agent();
  a.memory.set([1, 2, 3, 1, 4, 3], 0x100);
  assert.deepEqual(
    JSON.parse(JSON.stringify(a.rpc.readMemory("0x100", 1, 2))).bytes,
    [2, 3],
  );
  a.rpc.writeMemory("0x100", 1, [9]);
  assert.equal(a.memory[0x101], 9);
  const found = JSON.parse(
    JSON.stringify(await a.rpc.scanMemory("0x100", 6, "01 ?? 03", 1)),
  );
  assert.deepEqual(found, {
    matches: [{ address: "0x100", size: 3 }],
    truncated: true,
  });
  assert.throws(() => a.rpc.readMemory("no", 0, 4), /hexadecimal/);
  assert.throws(() => a.rpc.readMemory("0x100", 0, 65537), /65536/);
});
test("frida agent: hardware watch traps disarm before inspection and can be rearmed", () => {
  const a = agent();
  assert.equal(a.rpc.dataBreakpointInfo("0x100:4").dataId, "0x100:4");
  a.rpc.setDataBreakpoints([{ dataId: "0x100:4", accessType: "write" }]);
  assert.equal(a.hardware.filter((h) => h.access).length, 2);
  assert.equal(
    a.exception({ type: "access-violation", context: { pc: pointer(0x1234) } }),
    false,
  );
  a.commands.push({ op: "continue" });
  assert.equal(
    a.exception({ type: "single-step", context: { pc: pointer(0x1234) } }),
    true,
  );
  assert.equal(a.messages.at(-1)!.reason, "data breakpoint");
  assert(a.hardware.some((h) => h.unset === 0));
  assert.equal(
    a.exception({ type: "single-step", context: { pc: pointer(0x1234) } }),
    false,
  );
  a.rpc.setDataBreakpoints([{ dataId: "0x100:4" }]);
  a.rpc.setDataBreakpoints([]);
});

test("frida agent: invocation evaluation sees args, registers and thread; errors preserve the command loop", () => {
  const a = agent();
  a.set([{ name: "local", id: 8 }]);
  a.commands.push(
    {
      op: "evaluate",
      id: 1,
      expression: "args[0].toString() + ':' + threadId",
    },
    { op: "evaluate", id: 2, expression: "context.pc.toString()" },
    { op: "evaluate", id: 3, expression: "throw new Error('bad expression')" },
    { op: "evaluate", id: 4, expression: "undefined" },
    { op: "evaluate", id: 5, expression: "null" },
    { op: "continue" },
  );
  a.hit({ q0: Uint8Array.from([0, 1, 255]).buffer });
  assert.equal(a.messages[0].breakpointId, 8);
  assert.deepEqual(a.messages[0].frames[0].source, {
    name: "main.c",
    path: "C:\\src\\main.c",
  });
  assert.deepEqual(a.messages[0].registers, [
    ["pc", "0x1001"],
    ["q0", "0001ff"],
  ]);
  assert.deepEqual(a.messages[0].threads, [
    { id: 9, name: "Thread 9" },
    { id: 10, name: "worker" },
  ]);
  assert.deepEqual(
    a.messages.slice(1).map((m) => m.result || m.error),
    ["0x7:9", "0x1001", "Error: bad expression", "undefined", "null"],
  );
  assert.equal(a.commands.length, 0);
});

test("frida agent: unwind failure preserves the current instruction and requested function name", () => {
  const a = agent({ backtraceError: true, noSymbol: true });
  a.set([{ name: "local" }]);
  a.commands.push({ op: "continue" });
  a.hit();
  assert.deepEqual(a.messages[0].frames, [
    {
      id: 1,
      name: "local",
      line: 0,
      column: 0,
      instructionPointerReference: "0x1001",
    },
  ]);
});

test("frida agent: unsymbolized hooks keep their requested name and global evaluation prints values", () => {
  const a = agent({ noSymbol: true, noModule: true });
  a.set([{ name: "local" }]);
  a.commands.push({ op: "continue" });
  a.hit();
  assert.equal(a.messages[0].frames[0].name, "local");
  assert.equal(a.rpc.evaluate("6 * 7"), "42");
  assert.equal(a.rpc.evaluate("undefined"), "undefined");
  assert.equal(a.rpc.evaluate("null"), "null");
  assert.throws(
    () => a.rpc.evaluate("throw new Error('bad global')"),
    /bad global/,
  );
});
