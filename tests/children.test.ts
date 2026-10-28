import test from "node:test";
import assert from "node:assert/strict";
import { broker, trace, until } from "./helpers.ts";

const childRequest = {
  command: "startDebugging",
  arguments: {
    request: "attach",
    configuration: { name: "worker", stopOnEntry: false },
  },
};
test("children: a Frida TCP child routes grandchildren to independent sessions", async (t) => {
  const ws = broker(t);
  await ws.launch({ followChildren: true });
  const parent = ws.dap.get("default");
  parent.adapter.name = "frida";
  (parent.client as any).port = 1;
  let opened = 0;
  t.mock.method(ws.dap, "openChild", async () => {
    opened++;
    return {};
  });
  const reply = await ws.request("reverse", childRequest);
  assert.equal(reply.body.success, true);
  assert.equal(opened, 1);
  (parent.client as any).port = undefined;
});
test("children: opt-in, inherited breakpoints, isolated references, targeted cleanup and recursive shutdown", async (t) => {
  const ws = broker(t, {
    earlyStop: true,
    reason: "breakpoint",
    variables: [],
    capabilities: { supportsDataBreakpoints: true },
  });
  await ws.launch({ followChildren: true });
  const parent = ws.dap.get("default");
  await ws.request("setBreakpoints", {
    source: { path: "/source.ts" },
    breakpoints: [{ line: 4 }],
  });
  await ws.dap.call("watch", { name: "value" });
  const epoch = parent.referenceEpoch;
  const reply = await ws.request("reverse", childRequest);
  assert.equal(reply.body.success, true);
  const first = ws.dap.get("default.1");
  assert.equal(first.summary().parent, "default");
  assert.equal(first.dataWatches.size, 0);
  assert.equal(first.breakpoints.size, 1);
  assert.equal(first.state, "stopped");
  assert.equal(parent.referenceEpoch, epoch);
  assert(
    parent.events.some(
      (event: any) =>
        event.event === "childStopped" &&
        event.body.childSession === first.name,
    ),
  );
  await ws.request("setBreakpoints", {
    source: { path: "/source.ts" },
    breakpoints: [],
  });
  assert.deepEqual(
    first.breakpoints.get('setBreakpoints"/source.ts"')?.[1].breakpoints,
    [],
  );
  assert(
    !trace(ws).some(
      (message) =>
        message.pid === first.client.proc.pid &&
        message.command === "setDataBreakpoints",
    ),
  );
  await ws.request("reverse", childRequest);
  const second = ws.dap.get("default.2");
  await first.request("reverse", childRequest, 1000);
  const nested = ws.dap.get("default.1.3");
  await ws.dap.call("terminate", { session: first.name });
  assert(!ws.dap.sessions.has(nested.name));
  assert.equal(second.client.isAlive(), true);
  assert.equal(parent.client.isAlive(), true);
  await ws.dap.call("shutdown");
  assert.equal(second.client.isAlive(), false);
  assert.equal(ws.dap.sessions.size, 0);
  assert.equal(ws.dap.starting.size, 0);
});

test("children: following disabled rejects extra processes before spawning", async (t) => {
  const ws = broker(t, { earlyStop: true });
  await ws.launch();
  const reply = await ws.request("reverse", childRequest);
  assert.equal(reply.body.success, false);
  assert.match(reply.body.message, /--follow-children/);
  assert.equal(ws.dap.sessions.size, 1);
  assert.equal(ws.dap.starting.size, 0);
});

test("children: TCP primary target stays transparent while subsequent targets are named", async (t) => {
  const ws = broker(t, { tcp: true, child: true });
  await ws.launch({ followChildren: true });
  await ws.stop((await ws.request("continue")).afterCursor);
  const session = ws.dap.get("default");
  assert(session.child);
  assert.equal(ws.dap.sessions.size, 1);
  const reply = await session.child.sendRequest("reverse", childRequest);
  assert.equal(reply.success, true);
  assert.equal(ws.dap.get("default.1").summary().parent, "default");
  await ws.dap.call("shutdown");
  assert.equal(session.child.isAlive(), false);
});

test("children: failed child setup returns an error and leaves the parent usable", async (t) => {
  const ws = broker(t, { tcp: true, earlyStop: true, childFailure: true });
  await ws.launch({ followChildren: true });
  const parent = ws.dap.get("default");
  // The first TCP reverse request creates the primary target; reserve it here to exercise named-child failure.
  parent.childStarting = Promise.resolve();
  const reply = await ws.request("reverse", childRequest);
  assert.equal(reply.body.success, false);
  assert.equal(parent.children.size, 0);
  assert.equal(ws.dap.starting.size, 0);
  assert(parent.events.some((event: any) => event.event === "childError"));
  assert.deepEqual((await ws.request("echo", { alive: true })).body, {
    alive: true,
  });
});

test("children: parent run-to reports a child stop with a snapshot from that session", async (t) => {
  const ws = broker(t, {
    earlyStop: true,
    reason: "breakpoint",
    noControlEvents: true,
    variables: [],
  });
  await ws.launch({ followChildren: true });
  await ws.request("reverse", childRequest);
  const parent = ws.dap.get("default"),
    child = ws.dap.get("default.1");
  await ws.request("continue");
  const waiting = ws.dap.call("run-to", {
    source: { path: "/target.ts" },
    line: 9,
    wait: 1,
  });
  await until(() => parent.state === "running");
  await child.client.sendRequest("emit", {
    events: [{ event: "stopped", body: { reason: "breakpoint", threadId: 7 } }],
  });
  const result = await waiting;
  assert.equal(result.body.outcome, "childStopped");
  assert.equal(result.body.childSession, child.name);
  assert.equal(result.body.snapshot.session, child.name);
});

test("children: debugpy rejects malformed subprocess endpoints without a transport", async (t) => {
  const ws = broker(t, { earlyStop: true });
  await ws.launch({ followChildren: true });
  ws.dap.get("default").adapter.name = "debugpy";
  const reply = await ws.request("reverse", {
    ...childRequest,
    arguments: { request: "attach", configuration: { connect: { port: -1 } } },
  });
  assert.equal(reply.body.success, false);
  assert.match(reply.body.message, /valid host and port/);
  assert.equal(ws.dap.starting.size, 0);
});
