import test from "node:test";
import assert from "node:assert/strict";
import { broker, trace } from "./helpers.ts";

test("watch: an explicit memory address bypasses locals and a disarmed watch reuses its ID", async (t) => {
  const ws = broker(t, { capabilities: { supportsDataBreakpoints: true } });
  await ws.launch();
  await ws.stop((await ws.request("continue")).afterCursor);
  const result = await ws.dap.call("watch", {
    name: "0x1000:4",
    memoryReference: "0x1000",
    bytes: 4,
    timeout: 1,
  });
  const records = trace(ws);
  assert(!records.some((m) => m.command === "scopes"));
  assert.equal(
    records.find((m) => m.command === "dataBreakpointInfo")!.arguments
      .memoryReference,
    "0x1000",
  );
  const session = ws.dap.get("default");
  session.record({
    seq: 0,
    type: "event",
    event: "breakpoint",
    body: {
      reason: "changed",
      breakpoint: { id: result.body.watch.nativeId, verified: false },
    },
  });
  const rearmed = await ws.dap.call("watch", {
    name: "0x1000:4",
    memoryReference: "0x1000",
    bytes: 4,
    timeout: 1,
  });
  assert.equal(rearmed.body.watch.id, result.body.watch.id);
  assert.equal(rearmed.body.watch.verified, true);
  assert.equal(
    trace(ws).filter((m) => m.command === "setDataBreakpoints").length,
    2,
  );
  assert.equal(
    trace(ws).findLast((m) => m.command === "setDataBreakpoints")!.arguments
      .breakpoints.length,
    1,
  );
});

test("watch: native data breakpoints preserve existing watches and support targeted removal", async (t) => {
  const ws = broker(t, { capabilities: { supportsDataBreakpoints: true } });
  await ws.launch();
  await ws.stop((await ws.request("continue")).afterCursor);
  const first = await ws.dap.call("watch", { name: "counter", timeout: 1 });
  assert.equal(first.body.watch.id, "w1");
  assert.equal(first.body.watch.verified, true);
  const second = await ws.dap.call("watch", { name: "state", timeout: 1 });
  assert.equal(second.body.watch.id, "w2");
  assert.deepEqual(
    trace(ws)
      .findLast((m) => m.command === "setDataBreakpoints")
      ?.arguments.breakpoints.map((b: any) => b.dataId),
    ["address:counter", "address:state"],
  );
  assert.equal((await ws.dap.call("watches")).length, 2);
  await ws.dap.call("unwatch", { id: "w1", timeout: 1 });
  assert.deepEqual(
    (await ws.dap.call("watches")).map((w: any) => w.id),
    ["w2"],
  );
  assert.deepEqual(
    trace(ws)
      .findLast((m) => m.command === "setDataBreakpoints")
      ?.arguments.breakpoints.map((b: any) => b.dataId),
    ["address:state"],
  );
});

test("watch: unsupported adapters and unsupported access fail before changing breakpoints", async (t) => {
  const ws = broker(t);
  await ws.launch();
  await ws.stop((await ws.request("continue")).afterCursor);
  const before = trace(ws).length;
  await assert.rejects(
    ws.dap.call("watch", { name: "counter", timeout: 1 }),
    (e: any) => e.code === "CAPABILITY_UNAVAILABLE",
  );
  assert.equal(trace(ws).length, before);
});

test("watch: stale scope references cannot install a watch and raw replacements invalidate removed IDs", async (t) => {
  const ws = broker(t, { capabilities: { supportsDataBreakpoints: true } });
  await ws.launch();
  await ws.stop((await ws.request("continue")).afterCursor);
  await ws.request("scopes", { frameId: 10 });
  await ws.stop((await ws.request("next")).afterCursor);
  const before = trace(ws).length;
  await assert.rejects(
    ws.dap.call("watch", { name: "x", variablesReference: 41, timeout: 1 }),
    (e: any) => e.code === "STALE_REFERENCE",
  );
  assert.equal(trace(ws).length, before);
  await ws.dap.call("watch", { name: "x", timeout: 1 });
  await ws.request("setDataBreakpoints", { breakpoints: [] });
  assert.deepEqual(await ws.dap.call("watches"), []);
});

test("watch: optional wait returns the data-breakpoint scene and leaves the watch armed", async (t) => {
  const ws = broker(t, {
    earlyStop: true,
    capabilities: { supportsDataBreakpoints: true },
    stopBody: { reason: "data breakpoint", hitBreakpointIds: [100] },
    variables: [{ name: "counter", value: "1", variablesReference: 0 }],
  });
  await ws.launch();
  await ws.request("continue");
  const result = await ws.dap.call("watch", {
    name: "counter",
    wait: 1,
    timeout: 1,
  });
  assert.equal(result.body.snapshot.stop.reason, "data breakpoint");
  assert.equal(result.body.snapshot.locals.variables[0].value, "1");
  assert.equal((await ws.dap.call("watches")).length, 1);
});
