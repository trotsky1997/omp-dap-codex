import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import type { TestContext } from "node:test";
import type { Json, DapResolvedAdapter } from "../src/dap/types.js";
import { DapClient } from "../dist/dap/client.js";
import { Broker } from "../dist/broker.js";

export const fixture = fileURLToPath(
  new URL("./fixtures/adapter.ts", import.meta.url),
);

export function workspace(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "codex-dap-test-")));
  const previous = {
    CODEX_HOME: process.env.CODEX_HOME,
    CODEX_DAP_STATE_DIR: process.env.CODEX_DAP_STATE_DIR,
  };
  process.env.CODEX_HOME = join(root, "home");
  process.env.CODEX_DAP_STATE_DIR = join(root, "state");
  mkdirSync(process.env.CODEX_HOME);
  const cleanup: (() => unknown | Promise<unknown>)[] = [];
  t.after(async () => {
    try {
      for (const close of cleanup.reverse()) await close();
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 20,
      });
    }
  });
  return {
    root,
    cleanup,
    home: process.env.CODEX_HOME,
    trace: join(root, "wire.jsonl"),
  };
}
export type Workspace = ReturnType<typeof workspace>;

export function adapter(
  ws: Workspace,
  options: Json = {},
  name = "instrumented",
): DapResolvedAdapter {
  return {
    name,
    command: process.execPath,
    resolvedCommand: process.execPath,
    args: [
      ...(name === "js-debug" ? [] : ["--experimental-strip-types"]),
      fixture,
      JSON.stringify({ trace: ws.trace, ...options }),
      ...(options.tcp ? ["${port}"] : []),
    ],
    ...(name === "js-debug"
      ? { env: { NODE_OPTIONS: "--experimental-strip-types" } }
      : {}),
    transport: options.tcp ? "tcp-listen" : "stdio",
    connectMode: options.tcp ? "tcp" : undefined,
    launchDefaults: { stopOnEntry: true },
  };
}
export async function client(t: TestContext, options: Json = {}) {
  const ws = workspace(t),
    dap = await DapClient.spawn({
      adapter: adapter(ws, options),
      cwd: ws.root,
      socketReadyTimeoutMs: undefined,
    });
  ws.cleanup.push(() => dap.dispose());
  await dap.initialize({ adapterID: "instrumented" });
  return { ...ws, dap };
}
export function broker(
  t: TestContext,
  options: Json = {},
  name = "instrumented",
) {
  const ws = workspace(t),
    config = adapter(ws, options, name);
  writeFileSync(
    join(ws.home, "dap.json"),
    JSON.stringify({ adapters: { [name]: config } }),
  );
  const dap = new Broker(ws.root);
  ws.cleanup.push(() => dap.call("shutdown"));
  const request = (method: string, args: Json = {}) =>
    dap.call("request", { method, arguments: args, timeout: 1 });
  const launch = (args: Json = {}) =>
    dap.start("launch", {
      adapter: name,
      program: process.execPath,
      timeout: 1,
      ...args,
    });
  const stop = async (after: number) => {
    const events = await dap.call("events", {
      after,
      event: ["stopped", "exited", "terminated"],
      wait: 1,
    });
    const stopped = events.findLast((event: Json) => event.event === "stopped");
    assert(stopped, JSON.stringify(events));
    return stopped;
  };
  return { ...ws, dap, request, launch, stop };
}
export function trace(ws: Workspace): Json[] {
  try {
    return readFileSync(ws.trace, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
export async function until(
  check: () => boolean | Promise<boolean>,
  timeout = 2000,
) {
  const deadline = Date.now() + timeout;
  while (!(await check())) {
    assert(
      Date.now() < deadline,
      "condition did not become true before deadline",
    );
    await sleep(10);
  }
}
