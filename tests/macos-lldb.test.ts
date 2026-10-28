import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appleLldb, lldbLauncher } from "../dist/macos-lldb.js";

test("native terminal: ordinary adapters keep their original executable", () => {
  assert.equal(appleLldb(process.execPath), false);
  assert.throws(
    () => lldbLauncher("/missing/codex-dap-adapter"),
    (error: any) => error.code === "NATIVE_TERMINAL_UNAVAILABLE",
  );
});

const source = "/Library/Developer/CommandLineTools/usr/bin/lldb-dap";
test(
  "native terminal: a private Apple launcher loads its framework, allows debugging and preserves the SDK",
  { skip: process.platform !== "darwin" || !existsSync(source) },
  (t) => {
    const hash = () =>
      createHash("sha256").update(readFileSync(source)).digest("hex");
    const original = hash();
    const helper = lldbLauncher(source);
    t.after(() => rmSync(helper.directory, { recursive: true, force: true }));
    assert.equal(statSync(helper.directory).mode & 0o777, 0o700);
    assert.match(
      execFileSync(helper.command, ["--version"], {
        encoding: "utf8",
        timeout: 5000,
      }),
      /LLVM version/,
    );
    assert.match(
      execFileSync("codesign", ["-d", "--entitlements", ":-", helper.command], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
      /get-task-allow/,
    );
    assert.equal(hash(), original);
  },
);
