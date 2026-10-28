// Independent wire encoder/parser keeps protocol tests from sharing production framing bugs.
import { appendFileSync } from "node:fs";
import { createServer } from "node:net";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
type Json = Record<string, any>;
const options: Json = JSON.parse(process.argv[2] || "{}");
function channel(input: Readable, output: Writable, channelId: number) {
  let seq = 0,
    buffer = Buffer.alloc(0),
    configured = false,
    paused = false;
  let launch: Json | undefined,
    started = false,
    writeQueue = Promise.resolve();
  const reverse = new Map<number, Json>();
  let childRequest: number | undefined;
  let breakpointCalls = 0;
  function raw(frame: Buffer) {
    writeQueue = writeQueue.then(async () => {
      const size = options.fragment || frame.length;
      for (let offset = 0; offset < frame.length; offset += size) {
        await new Promise<void>((resolve, reject) =>
          output.write(frame.subarray(offset, offset + size), (error) =>
            error ? reject(error) : resolve(),
          ),
        );
        if (options.fragment) await sleep(0);
      }
    });
    writeQueue.catch(() => process.exit(1));
  }
  function send(value: Json) {
    const body = Buffer.from(JSON.stringify({ seq: ++seq, ...value }));
    raw(
      Buffer.concat([
        Buffer.from(`Content-Length: ${body.length}\r\n\r\n`),
        body,
      ]),
    );
  }
  function response(request: Json, body: Json = {}, error?: string) {
    send({
      type: "response",
      request_seq: request.seq,
      command: request.command,
      success: !error,
      body,
      ...(error ? { message: error } : {}),
    });
  }
  function event(name: string, body: Json = {}) {
    send({ type: "event", event: name, body });
  }
  function stop(reason = "breakpoint") {
    paused = true;
    event("stopped", {
      reason,
      threadId: 7,
      allThreadsStopped: true,
      hitBreakpointIds: [1],
      ...options.stopBody,
    });
  }
  function begin() {
    if (!launch || started) return;
    started = true;
    response(launch);
    if (!options.earlyStop && !options.noStartupStop)
      stop(
        options.reason ||
          (launch.arguments?.stopOnEntry ? "entry" : "breakpoint"),
      );
  }
  function handle(request: Json, record = true) {
    if (record)
      appendFileSync(
        options.trace,
        JSON.stringify({ ...request, channel: channelId, pid: process.pid }) +
          "\n",
      );
    if (request.type === "response") {
      if (request.request_seq === childRequest && launch) {
        started = true;
        response(launch, {}, request.success ? undefined : request.message);
        return;
      }
      const original = reverse.get(request.request_seq);
      if (original) {
        reverse.delete(request.request_seq);
        response(original, request);
      }
      return;
    }
    const args = request.arguments || {};
    const beforeReply = options.eventsBeforeReplyOnce?.[request.command];
    if (beforeReply) {
      delete options.eventsBeforeReplyOnce[request.command];
      for (const message of beforeReply) event(message.event, message.body);
    }
    if (Object.hasOwn(options.replyErrorsOnce || {}, request.command)) {
      const error = options.replyErrorsOnce[request.command];
      delete options.replyErrorsOnce[request.command];
      response(request, {}, error);
      return;
    }
    if (
      (options.replyChannel === undefined ||
        options.replyChannel === channelId) &&
      Object.hasOwn(options.replyBodiesOnce || {}, request.command)
    ) {
      const body = options.replyBodiesOnce[request.command];
      delete options.replyBodiesOnce[request.command];
      response(request, body);
      return;
    }
    switch (request.command) {
      case "initialize":
        if (options.initializeDelay) {
          const delay = options.initializeDelay;
          options.initializeDelay = 0;
          setTimeout(() => handle(request, false), delay);
          return;
        }
        if (channelId > 0 && options.childFailure) {
          response(request, {}, "injected child failure");
          return;
        }
        response(request, {
          supportsConfigurationDoneRequest: true,
          supportsTerminateRequest: true,
          ...options.capabilities,
        });
        if (options.earlyInitialize) {
          if (options.initializedDelay)
            setTimeout(() => event("initialized"), options.initializedDelay);
          else event("initialized");
        }
        return;
      case "launch":
      case "attach":
        launch = request;
        if (options.failLaunch) {
          started = true;
          response(request, {}, "injected launch failure");
          return;
        }
        if (!options.earlyInitialize) event("initialized");
        if (options.earlyStop) {
          started = true;
          response(request);
          stop(options.reason);
        } else if (configured) begin();
        return;
      case "configurationDone":
        configured = true;
        response(request);
        if (options.child && channelId === 0) {
          childRequest = seq + 1;
          send({
            type: "request",
            command: "startDebugging",
            arguments: {
              request: "launch",
              configuration: { stopOnEntry: true },
            },
          });
          return;
        }
        begin();
        return;
      case "setBreakpoints":
        if (++breakpointCalls === options.failBreakpointCall) {
          response(request, {}, "injected breakpoint restore failure");
          return;
        }
        response(request, {
          breakpoints: args.breakpoints.map((bp: Json, i: number) => ({
            ...bp,
            id: i + 1,
            verified: !options.unverified,
            source: args.source,
          })),
        });
        return;
      case "dataBreakpointInfo":
        response(
          request,
          options.dataBreakpointInfo || {
            dataId: `address:${args.name}`,
            description: args.name,
            accessTypes: ["write", "readWrite"],
            canPersist: false,
          },
        );
        return;
      case "setDataBreakpoints":
        response(request, {
          breakpoints: args.breakpoints.map((bp: Json, i: number) => ({
            id: i + 100,
            verified: !options.unverifiedWatch,
          })),
        });
        return;
      case "breakpointLocations":
        response(request, {
          breakpoints: [
            { line: args.line, column: 2 },
            { line: args.endLine, column: 1 },
          ],
        });
        return;
      case "threads":
        if (options.requireStoppedThreads && !paused) {
          response(request, {}, "notStopped");
          return;
        }
        response(request, {
          threads: options.threads ?? [{ id: 7, name: "main" }],
        });
        return;
      case "fixtureVariables":
        options.variablesByReference = args.variablesByReference;
        response(request);
        return;
      case "stackTrace":
        if (options.stackErrors?.[args.threadId]) {
          response(request, {}, options.stackErrors[args.threadId]);
          return;
        }
        if (args.threadId === undefined) {
          response(request, {}, "stackTrace requires threadId");
          return;
        }
        if (options.stopDuringStack) stop("breakpoint");
        const frames = options.stackFrames ?? [
          { id: 10, name: "main", line: 4, column: 1 },
        ];
        const start = args.startFrame || 0;
        response(request, {
          stackFrames: frames.slice(
            start,
            start + (args.levels || frames.length),
          ),
          totalFrames: frames.length,
        });
        return;
      case "variables":
        response(
          request,
          options.variablesByReference || options.variables
            ? {
                variables:
                  options.variablesByReference?.[args.variablesReference] ||
                  options.variables ||
                  [],
              }
            : args,
        );
        return;
      case "evaluate":
      case "scopes":
        if (options.frameError && args.frameId === options.invalidFrameId)
          response(request, {}, options.frameError);
        else
          response(
            request,
            request.command === "scopes"
              ? {
                  scopes: options.scopes || [
                    { name: "Locals", variablesReference: 41 },
                  ],
                }
              : (options.evaluation ?? args),
          );
        return;
      case "continue":
      case "next":
      case "stepIn":
      case "stepOut":
        paused = false;
        if (options.earlyControlStop) stop("breakpoint");
        response(request);
        if (!options.noControlEvents && !options.earlyControlStop) {
          event("continued", { threadId: args.threadId });
          stop(request.command === "continue" ? "breakpoint" : "step");
        }
        return;
      case "pause":
        response(request);
        stop("pause");
        return;
      case "echo":
        setTimeout(() => response(request, args), args.delay || 0);
        return;
      case "spoof":
        send({
          type: "response",
          request_seq: request.seq,
          command: request.command,
          success: true,
          body: { spoofed: true },
          ...args,
        });
        setTimeout(() => response(request, { accepted: true }), 5);
        return;
      case "inject":
        for (const value of args.messages) {
          const body = Buffer.from(JSON.stringify(value));
          raw(
            Buffer.concat([
              Buffer.from(`Content-Length: ${body.length}\r\n\r\n`),
              body,
            ]),
          );
        }
        response(request, { accepted: true });
        return;
      case "hold":
        return;
      case "fail":
        response(request, {}, "injected request failure");
        return;
      case "failDetails":
        send({
          type: "response",
          request_seq: request.seq,
          command: request.command,
          success: false,
          ...args,
        });
        return;
      case "reverse": {
        const id = seq + 1;
        reverse.set(id, request);
        send({
          type: "request",
          command: args.command || "runInTerminal",
          arguments: args.arguments || {},
        });
        return;
      }
      case "emit":
        for (const item of args.events) event(item.event, item.body);
        response(request);
        return;
      case "malformed":
        raw(Buffer.from("Content-Length: 1\r\n\r\n{"));
        response(request, { recovered: true });
        return;
      case "badFrame":
        raw(Buffer.from("Content-Length: -1\r\n\r\n"));
        return;
      case "badUtf8": {
        const body = Buffer.concat([
          Buffer.from(
            '{"seq":9999,"type":"event","event":"corrupt","body":{"value":"',
          ),
          Buffer.from([0xc3]),
          Buffer.from('"}}'),
        ]);
        raw(
          Buffer.concat([
            Buffer.from(`Content-Length: ${body.length}\r\n\r\n`),
            body,
          ]),
        );
        response(request, { accepted: true });
        return;
      }
      case "close":
        response(request);
        void writeQueue.then(() => output.end());
        return;
      case "exit":
        process.stderr.write("injected adapter exit\n");
        process.exit(7);
      case "finish":
        event("output", { category: "stdout", output: "result=15\n" });
        event("exited", { exitCode: 0 });
        event("terminated");
        response(request);
        return;
      case "terminate":
      case "disconnect":
        response(request);
        void writeQueue.then(async () => {
          if (options.closeDelay) await sleep(options.closeDelay);
          if (
            channelId > 0 ||
            (options.persistentTcp &&
              request.command === "disconnect" &&
              args.terminateDebuggee === false)
          )
            output.end();
          else process.exit(0);
        });
        return;
      default:
        response(request, args);
    }
  }
  input.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      const length = Number(
        buffer
          .subarray(0, end)
          .toString()
          .match(/^Content-Length: (\d+)$/im)?.[1],
      );
      if (!Number.isSafeInteger(length))
        throw new Error("invalid test input header");
      if (buffer.length < end + 4 + length) return;
      const message = JSON.parse(
        buffer.subarray(end + 4, end + 4 + length).toString(),
      );
      buffer = buffer.subarray(end + 4 + length);
      handle(message);
    }
  });
}
if (options.quietStartup) {
  appendFileSync(
    options.trace,
    JSON.stringify({ pid: process.pid, stage: "startup" }) + "\n",
  );
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
} else if (process.argv[3]) {
  const port = Number(process.argv[3]);
  let nextChannel = 0;
  createServer((socket) => {
    socket.on("error", () => {});
    channel(socket, socket, nextChannel++);
  }).listen(port, "127.0.0.1", () =>
    process.stdout.write(`listening ${port}\n`),
  );
} else channel(process.stdin, process.stdout, 0);
