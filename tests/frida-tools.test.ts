import assert from "node:assert/strict";
import test from "node:test";
import { closeSync } from "node:fs";
import { join } from "node:path";
import { FridaTools } from "../dist/frida-tools.js";
import { workspace } from "./helpers.ts";
import type { Script, NativeSession } from "../src/frida-adapter.js";

test("frida tools: JSONL write failure closes the owned descriptor and retains inspection results", async (t) => {
  const ws = workspace(t),
    output: any[] = [];
  const agent = {
    exports: { traceStart: async () => ({}) },
  } as unknown as Script;
  const tools = new FridaTools(
    {} as NativeSession,
    agent,
    (body: Record<string, any>) => output.push(body),
  );
  const r = await tools.dispatch("fridaTrace", {
    name: "f",
    output: join(ws.root, "trace.jsonl"),
  });
  const owned = tools.traces.get(r!.id)!;
  closeSync(owned.fd);
  tools.traceMessage({
    id: r!.id,
    active: true,
    summary: { calls: 1 },
    record: { callId: 1 },
  });
  const result = await tools.dispatch("fridaTraceResults", { id: r!.id });
  assert.equal(result!.records.length, 1);
  assert.equal(result!.written, 0);
  assert.match(result!.fileError, /EBADF/);
  assert.equal(owned.fd, undefined);
  assert(output.some((e) => e.category === "stderr"));
  await tools.close(true);
  assert.deepEqual(await tools.dispatch("fridaUntrace", { id: r!.id }), {
    stopped: [r!.id],
  });
  assert.equal(
    (await tools.dispatch("fridaTraceResults", { id: r!.id }))!.active,
    false,
  );
  await assert.rejects(
    tools.dispatch("readMemory", { memoryReference: "0x1", count: 1 }),
    /target has exited/,
  );
});
test("frida tools: replacement cannot load new code when the previous script fails to unload", async () => {
  let creates = 0;
  const script = {
    load: async () => {},
    unload: async () => {
      throw Error("unload blocked");
    },
    message: { connect() {} },
    logHandler() {},
  } as unknown as Script;
  const session = {
    createScript: async () => {
      creates++;
      return script;
    },
  } as unknown as NativeSession;
  const tools = new FridaTools(session, {} as Script, () => {});
  await tools.dispatch("fridaScriptLoad", { name: "probe", source: "1" });
  await assert.rejects(
    tools.dispatch("fridaScriptLoad", {
      name: "probe",
      source: "2",
      replace: true,
    }),
    /unload blocked/,
  );
  assert.equal(creates, 1);
  assert.equal((await tools.dispatch("fridaScripts", {}))!.scripts.length, 1);
  await tools.close(true);
});
