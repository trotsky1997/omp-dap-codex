import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  executable,
  expand,
  findRoot,
  loadConfig,
  quote,
  resolveAdapter,
  setup,
  stateHome,
} from "../dist/config.js";
import { workspace } from "./helpers.ts";

test("config: root discovery handles nested directories and worktree git files", (t) => {
  const ws = workspace(t),
    nested = join(ws.root, "a/b");
  fs.mkdirSync(nested, { recursive: true });
  assert.equal(findRoot(nested), fs.realpathSync(nested));
  fs.writeFileSync(join(ws.root, ".git"), "gitdir: elsewhere\n");
  assert.equal(findRoot(nested), fs.realpathSync(ws.root));
});

test("config: variable expansion, explicit state home and executable lookup are deterministic", (t) => {
  const ws = workspace(t);
  const previous = process.env.DAP_TEST_PATH;
  process.env.DAP_TEST_PATH = ws.root;
  t.after(() => {
    if (previous === undefined) delete process.env.DAP_TEST_PATH;
    else process.env.DAP_TEST_PATH = previous;
  });
  assert.equal(expand("${DAP_TEST_PATH}/a"), ws.root + "/a");
  assert.equal(
    expand("$DAP_TEST_PATH/%DAP_TEST_PATH%"),
    ws.root + "/" + ws.root,
  );
  assert.equal(expand("${DAP_TEST_UNSET_83937}"), "${DAP_TEST_UNSET_83937}");
  assert.equal(stateHome(), join(ws.root, "state"));
  assert.equal(executable(process.execPath, ws.root), process.execPath);
  assert.equal(executable(ws.root, ws.root), undefined);
});

test("config: adapter names cannot alter the adapter map prototype", (t) => {
  const ws = workspace(t);
  fs.writeFileSync(
    join(ws.home, "dap.json"),
    '{"adapters":{"__proto__":{"command":"custom","args":[]}}}',
  );
  const config = loadConfig(ws.root);
  assert(Object.hasOwn(config, "__proto__"));
  assert.equal(
    Object.getOwnPropertyDescriptor(config, "__proto__")?.value.command,
    "custom",
  );
  assert.equal(config.toString, undefined);
});

test("config: inherited language names are rejected with setup guidance", (t) => {
  const ws = workspace(t);
  for (const name of ["constructor", "toString", "__proto__"])
    assert.throws(
      () => setup(name, ws.root, {}),
      /Unknown language.*Supported/,
    );
});

test("config: setup preserves unrelated keys and writes private project config", (t) => {
  const ws = workspace(t);
  fs.writeFileSync(
    join(ws.home, "dap.json"),
    JSON.stringify({
      adapters: {
        dlv: { command: process.execPath, args: ["custom", "${port}"] },
      },
    }),
  );
  fs.mkdirSync(join(ws.root, ".codex"));
  const file = join(ws.root, ".codex/dap.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      note: "preserve",
      adapters: { custom: { command: process.execPath } },
    }),
  );
  const result = setup("go", ws.root, { project: true });
  assert(result.available);
  assert.equal(result.path, file);
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(saved.note, "preserve");
  assert(saved.adapters.custom);
  assert.deepEqual(saved.adapters.dlv.args, ["custom", "${port}"]);
  if (process.platform !== "win32")
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

for (const fault of ["partial write", "rename"])
  test(`config: ${fault} failure preserves the previous setup config and removes temporary files`, (t) => {
    const ws = workspace(t),
      file = join(ws.home, "dap.json");
    const original = JSON.stringify({
      note: "keep",
      adapters: { dlv: { command: process.execPath } },
    });
    fs.writeFileSync(file, original);
    const write = fs.writeFileSync;
    if (fault === "partial write")
      t.mock.method(
        fs,
        "writeFileSync",
        (path: fs.PathOrFileDescriptor, ...args: unknown[]) => {
          if (String(path).startsWith(file)) {
            write(path, "{");
            throw new Error("injected disk full");
          }
          return Reflect.apply(write, fs, [path, ...args]);
        },
      );
    else
      t.mock.method(fs, "renameSync", () => {
        throw new Error("injected rename failure");
      });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    assert.throws(() => setup("go", ws.root, {}), /injected/);
    assert.equal(fs.readFileSync(file, "utf8"), original);
    assert.deepEqual(fs.readdirSync(ws.home), ["dap.json"]);
  });

test("config: debugpy checks the selected interpreter and records it in launch defaults", (t) => {
  const ws = workspace(t),
    calls: unknown[][] = [];
  fs.writeFileSync(
    join(ws.home, "dap.json"),
    JSON.stringify({ adapters: { debugpy: { command: process.execPath } } }),
  );
  t.mock.method(childProcess, "execFileSync", (...args: unknown[]) => {
    calls.push(args);
    return Buffer.alloc(0);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert(setup("python", ws.root, { python: process.execPath }).available);
  const saved = JSON.parse(fs.readFileSync(join(ws.home, "dap.json"), "utf8"));
  assert.equal(saved.adapters.debugpy.command, process.execPath);
  assert.equal(saved.adapters.debugpy.launchDefaults.python, process.execPath);
  assert.deepEqual(saved.adapters.debugpy.args, ["-m", "debugpy.adapter"]);
  assert.deepEqual(calls[0].slice(0, 2), [
    process.execPath,
    ["-c", "import debugpy"],
  ]);
});

test("config: explicit missing Python does not select a different interpreter", (t) => {
  const ws = workspace(t);
  assert.equal(
    resolveAdapter(
      "debugpy",
      { command: join(ws.root, "missing-python"), args: [] },
      ws.root,
    ),
    undefined,
  );
});

for (const installer of ["uv", "pip", "ensurepip"])
  test(`config: missing debugpy offers ${installer} for the selected interpreter without installing`, (t) => {
    const ws = workspace(t),
      python = join(ws.root, "python env", "python's.exe"),
      bin = join(ws.root, "bin");
    fs.mkdirSync(join(ws.root, "python env"));
    fs.mkdirSync(bin);
    fs.writeFileSync(python, "", { mode: 0o755 });
    if (installer === "uv")
      fs.writeFileSync(
        join(bin, process.platform === "win32" ? "uv.exe" : "uv"),
        "",
        { mode: 0o755 },
      );
    const previous = process.env.PATH;
    process.env.PATH = bin;
    const calls: unknown[][] = [];
    t.mock.method(childProcess, "execFileSync", (...args: unknown[]) => {
      calls.push(args);
      const argv = args[1] as string[];
      if (argv.includes("import debugpy") || installer === "ensurepip")
        throw new Error("module missing");
      assert.deepEqual(argv, ["-m", "pip", "--version"]);
      return "pip ready";
    });
    syncBuiltinESMExports();
    t.after(() => {
      if (previous === undefined) delete process.env.PATH;
      else process.env.PATH = previous;
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    fs.writeFileSync(
      join(ws.home, "dap.json"),
      JSON.stringify({ adapters: { debugpy: { command: python } } }),
    );
    const before = fs.readFileSync(join(ws.home, "dap.json"), "utf8");
    const result = setup(
      "python",
      ws.root,
      installer === "uv" ? { python } : {},
    );
    assert.equal(result.available, false);
    if (installer === "uv") {
      assert.deepEqual(result.commands, [
        `uv pip install --python ${quote(python)} debugpy`,
      ]);
      assert.equal(calls.length, 1, "uv needs no pip probe");
    } else {
      const invocation = `${process.platform === "win32" ? "& " : ""}${quote(python)}`;
      assert.deepEqual(result.commands, [
        ...(installer === "ensurepip"
          ? [`${invocation} -m ensurepip --upgrade`]
          : []),
        `${invocation} -m pip install debugpy`,
      ]);
      assert.deepEqual(calls[1].slice(0, 2), [
        python,
        ["-m", "pip", "--version"],
      ]);
    }
    assert(calls.every(([command]) => command === python));
    assert.equal(fs.readFileSync(join(ws.home, "dap.json"), "utf8"), before);
  });

test("config: js-debug accepts a directory, preserves port placeholders and leaves input unchanged", (t) => {
  const ws = workspace(t),
    directory = join(ws.root, "js debugger"),
    entry = join(directory, "src/dapDebugServer.js");
  fs.mkdirSync(join(directory, "src"), { recursive: true });
  fs.writeFileSync(entry, "");
  const config = {
    command: process.execPath,
    args: [directory, "${port}"],
    transport: "tcp-listen" as const,
  };
  const result = resolveAdapter("js-debug", config, ws.root);
  assert.equal(result?.args[0], entry);
  assert.equal(result?.args[1], "${port}");
  assert.equal(result?.connectMode, "tcp");
  assert.equal(config.args[0], directory);
  assert(setup("typescript", ws.root, { "js-debug": directory }).available);
});

test("config: an explicit missing js-debug entry reports its exact path without rewriting config", (t) => {
  const ws = workspace(t),
    file = join(ws.home, "dap.json");
  fs.writeFileSync(file, JSON.stringify({ adapters: {} }));
  const before = fs.readFileSync(file, "utf8");
  for (const name of ["missing.js", "empty-directory"]) {
    const entry = join(ws.root, name);
    if (name === "empty-directory") fs.mkdirSync(entry);
    assert.throws(
      () => setup("typescript", ws.root, { "js-debug": entry }),
      /js-debug entry.*not found.*--js-debug/,
    );
  }
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

for (const legacy of [false, true])
  test(`config: Rust setup uses native inspection and removes only toolchain formatter imports (legacy=${legacy})`, (t) => {
    const ws = workspace(t);
    const custom = [
      "settings set target.max-children-count 64",
      'command script import "/custom/lldb_lookup.py"',
      'command script import "/toolchain/lib/rustlib/etc/custom.py"',
    ];
    const imports = [
      "/toolchain with spaces/lib/rustlib/etc/lldb_lookup.py",
      String.raw`C:\Rust Toolchain\lib\rustlib\etc\lldb_lookup.py`,
    ].map((path) => `command script import ${JSON.stringify(path)}`);
    const file = join(ws.home, "dap.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        adapters: {
          "lldb-dap": {
            command: process.execPath,
            launchDefaults: {
              initCommands: legacy
                ? [custom[0], ...imports, ...custom.slice(1)]
                : custom,
            },
          },
        },
      }),
    );
    const calls: unknown[][] = [];
    t.mock.method(childProcess, "execFileSync", (...args: unknown[]) => {
      calls.push(args);
      throw new Error("Rust formatter probes must not run during setup");
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    for (let run = 0; run < 2; run++) {
      assert.equal(setup("rust", ws.root, {}).available, true);
      assert.deepEqual(
        JSON.parse(fs.readFileSync(file, "utf8")).adapters["lldb-dap"]
          .launchDefaults.initCommands,
        custom,
      );
    }
    assert.deepEqual(calls, []);
  });

test("config: missing adapters give install commands and official docs without writing config", (t) => {
  const ws = workspace(t),
    adapters = Object.fromEntries(
      ["lldb-dap", "gdb", "debugpy", "js-debug", "dlv", "frida"].map((name) => [
        name,
        { command: join(ws.root, "missing-" + name) },
      ]),
    );
  fs.writeFileSync(join(ws.home, "dap.json"), JSON.stringify({ adapters }));
  const before = fs.readFileSync(join(ws.home, "dap.json"), "utf8");
  for (const language of ["rust", "python", "typescript", "go", "frida"]) {
    const result = setup(language, ws.root, {});
    assert.equal(result.available, false);
    assert(result.commands?.length);
    assert.match(result.docs!, /^https:\/\//);
  }
  assert.equal(fs.readFileSync(join(ws.home, "dap.json"), "utf8"), before);
});

test("config: malformed project config blocks setup without modifying user config", (t) => {
  const ws = workspace(t),
    file = join(ws.home, "dap.json");
  fs.writeFileSync(
    file,
    JSON.stringify({ adapters: { dlv: { command: process.execPath } } }),
  );
  fs.mkdirSync(join(ws.root, ".codex"));
  fs.writeFileSync(join(ws.root, ".codex/dap.json"), "{broken");
  const before = fs.readFileSync(file, "utf8");
  assert.throws(() => setup("go", ws.root, {}));
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test(
  "config: POSIX quoting preserves literal shell characters",
  { skip: process.platform === "win32" },
  () => {
    const value = "a ' $(printf expanded) `printf expanded` 空";
    assert.equal(
      childProcess.execFileSync(
        "/bin/sh",
        ["-c", `printf %s ${quote(value)}`],
        { encoding: "utf8" },
      ),
      value,
    );
  },
);

test("config: platform state directories are selected without probing or creating them", (t) => {
  const ws = workspace(t),
    descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  const previous = process.env.XDG_STATE_HOME;
  delete process.env.CODEX_DAP_STATE_DIR;
  process.env.XDG_STATE_HOME = join(ws.root, "xdg");
  t.after(() => {
    Object.defineProperty(process, "platform", descriptor);
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  });
  Object.defineProperty(process, "platform", { value: "linux" });
  assert.equal(stateHome(), join(ws.root, "xdg/codex-dap-ts"));
  Object.defineProperty(process, "platform", { value: "darwin" });
  assert.equal(
    stateHome(),
    join(homedir(), "Library/Application Support/Codex/dap-ts"),
  );
  Object.defineProperty(process, "platform", { value: "win32" });
  assert.equal(
    stateHome(),
    join(
      process.env.LOCALAPPDATA || join(homedir(), "AppData/Local"),
      "Codex/dap-ts",
    ),
  );
});

test("config: Windows setup guidance uses PowerShell quoting and the selected home", (t) => {
  const ws = workspace(t),
    descriptor = Object.getOwnPropertyDescriptor(process, "platform")!,
    previousPath = process.env.PATH;
  const adapters = Object.fromEntries(
    ["lldb-dap", "gdb", "debugpy", "js-debug", "dlv", "frida"].map((name) => [
      name,
      { command: join(ws.root, "missing-" + name) },
    ]),
  );
  const python = join(ws.root, "missing-python's path.exe");
  adapters.debugpy.command = python;
  fs.writeFileSync(join(ws.home, "dap.json"), JSON.stringify({ adapters }));
  process.env.PATH = ws.root;
  Object.defineProperty(process, "platform", { value: "win32" });
  t.after(() => {
    Object.defineProperty(process, "platform", descriptor);
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });
  assert.equal(quote("a'b"), "'a''b'");
  assert(
    setup("rust", ws.root, {}).commands!.some((command) =>
      command.includes("winget"),
    ),
  );
  assert.deepEqual(setup("python", ws.root, {}).commands, [
    `& ${quote(python)} -m ensurepip --upgrade`,
    `& ${quote(python)} -m pip install debugpy`,
  ]);
  const js = setup("typescript", ws.root, {}).commands!;
  assert(
    js.some((command) => command.startsWith("PowerShell: Invoke-WebRequest")),
  );
  assert(
    js
      .at(-1)!
      .includes(join(ws.home, "adapters/js-debug/src/dapDebugServer.js")),
  );
});

test("config: Windows executable discovery honors PATHEXT", (t) => {
  const ws = workspace(t),
    descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  const previous = { PATH: process.env.PATH, PATHEXT: process.env.PATHEXT };
  const file = join(ws.root, "debugger.TEST");
  fs.writeFileSync(file, "fixture");
  process.env.PATH = ws.root;
  process.env.PATHEXT = ".TEST";
  Object.defineProperty(process, "platform", { value: "win32" });
  t.after(() => {
    Object.defineProperty(process, "platform", descriptor);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  assert.equal(executable("debugger", ws.root), file);
});
