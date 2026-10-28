import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Json } from "../../src/dap/types.js";

const options: Json = JSON.parse(
  readFileSync(
    join(process.env.CODEX_HOME!, "adapters/frida/test.json"),
    "utf8",
  ),
);
function record(action: string, args: unknown = {}) {
  appendFileSync(options.trace, JSON.stringify({ action, args }) + "\n");
}
function signal() {
  const handlers: ((...args: any[]) => void)[] = [];
  return {
    connect(handler: (...args: any[]) => void) {
      handlers.push(handler);
    },
    disconnect(handler: (...args: any[]) => void) {
      const index = handlers.indexOf(handler);
      if (index >= 0) handlers.splice(index, 1);
    },
    get size() {
      return handlers.length;
    },
    emit(...args: any[]) {
      for (const handler of handlers) handler(...args);
    },
  };
}
let attempts = 0;
const emittedChildren = new Set<number>();
const device = {
  output: signal(),
  childAdded: signal(),
  async spawn(argv: string[], args: Json) {
    record("spawn", { argv, cwd: args.cwd, env: args.env, stdio: args.stdio });
    return 71;
  },
  async resume(pid: number) {
    record("resume", { pid });
    if (options.resumeError) throw new Error("injected resume failure");
    if (options.outputChunks)
      for (const chunk of options.outputChunks)
        device.output.emit(pid, chunk.fd, Buffer.from(chunk.hex, "hex"));
    else device.output.emit(pid, 1, Buffer.from("目标已恢复\n"));
  },
  async kill(pid: number) {
    record("kill", { pid });
    if (options.killError) throw new Error("injected kill failure");
  },
  async attach(target: number | string) {
    record("attach", { target });
    const attempt = ++attempts;
    const session = {
      pid: options.returnPid ?? (typeof target === "number" ? target : 42),
      detached: signal(),
      async enableChildGating() {
        record("child-gating", { pid: session.pid });
        if (options.gatingError) throw new Error("injected gating failure");
        setImmediate(() => {
          for (const child of options.children || [])
            if (!emittedChildren.has(child.pid)) {
              emittedChildren.add(child.pid);
              device.childAdded.emit(child);
            }
        });
      },
      async detach() {
        record("detach", { pid: session.pid });
        session.detached.emit("application-requested");
        if (options.detachError) throw new Error("injected detach failure");
      },
      async createScript(source: string, scriptOptions: Json = {}) {
        const memory = Buffer.alloc(65536);
        record("createScript", {
          embedded: source.includes("Interceptor.attach"),
          name: scriptOptions.name,
        });
        const script = {
          logHandler(_level: string, _text: string) {
            throw new Error("default log handler must not write outside DAP");
          },
          message: signal(),
          async load() {
            record("load");
            if (options.loadError || (options.loadErrorOnce && attempt === 1))
              throw new Error("injected load failure");
            if (scriptOptions.name && options.userScriptLoadError)
              throw new Error("injected user script load failure");
          },
          async unload() {
            record("unload", { name: scriptOptions.name });
            if (options.unloadError) throw new Error("injected unload failure");
          },
          post(message: Json) {
            record("post", message);
            const command = message.payload;
            if (options.postContinueError && command.op === "continue") {
              options.postContinueError = false;
              throw new Error("injected continue post failure");
            }
            if (options.postError && command.op === "evaluate")
              throw new Error("injected post failure");
            if (!["evaluate", "registers"].includes(command.op)) return;
            setImmediate(() => {
              if (options.detachOnEvaluate)
                session.detached.emit("process-terminated");
              else if (options.scriptError)
                script.message.emit({
                  type: "error",
                  description: "injected script failure",
                });
              else if (!options.holdEvaluation)
                script.message.emit({
                  type: "send",
                  payload: {
                    type: "codex-dap-evaluate-result",
                    id: command.id,
                    ...(command.op === "registers"
                      ? {
                          result: JSON.stringify(
                            options.registersOnQuery ||
                              (options.stops || [options.stop]).find(
                                (stop: Json) =>
                                  message.type ===
                                  `dap-command-${stop?.stopId}`,
                              )?.registers ||
                              [],
                          ),
                        }
                      : command.expression === "throw"
                        ? { error: "injected expression failure" }
                        : { result: "evaluated:" + command.expression }),
                  },
                });
            });
          },
          exports: {
            async modules(start: number, count: number) {
              record("modules", { start, count });
              return {
                modules: [{ id: "app", name: "app", path: "/app" }],
                totalModules: 1,
              };
            },
            async symbols(module: string, query: string, limit: number) {
              record("symbols", { module, query, limit });
              return {
                symbols: [{ name: "probe", address: "0x100" }],
                total: 1,
              };
            },
            async readMemory(reference: string, offset: number, count: number) {
              record("read-memory", { reference, offset, count });
              return {
                address: reference,
                bytes: Array.from(memory.subarray(offset, offset + count)),
              };
            },
            async writeMemory(
              reference: string,
              offset: number,
              bytes: number[],
            ) {
              record("write-memory", { reference, offset, bytes });
              memory.set(bytes, offset);
              return { bytesWritten: bytes.length, offset };
            },
            async scanMemory(
              address: string,
              count: number,
              pattern: string,
              limit: number,
            ) {
              record("scan-memory", { address, count, pattern, limit });
              return { matches: [{ address, size: 2 }], truncated: false };
            },
            async traceStart(args: Json) {
              record("trace-start", args);
              if (options.traceError)
                throw new Error("injected trace startup failure");
              setImmediate(() => {
                for (const item of options.traceRecords || [])
                  script.message.emit({
                    type: "send",
                    payload: {
                      type: "codex-dap-trace",
                      id: args.id,
                      active: true,
                      summary: { calls: item.callId, matched: item.callId },
                      record: item,
                    },
                  });
              });
              return { id: args.id };
            },
            async traceStop(id: string) {
              record("trace-stop", { id });
              script.message.emit({
                type: "send",
                payload: { type: "codex-dap-trace", id, active: false },
              });
              return { id, stopped: true };
            },
            async threads() {
              return [{ id: 9, name: "worker" }];
            },
            async evaluate(expression: string) {
              record("evaluate", { expression });
              if (expression === "detach-unexpected")
                session.detached.emit("application-requested");
              if (expression === "handler-counts")
                return JSON.stringify({
                  output: device.output.size,
                  childAdded: device.childAdded.size,
                });
              if (expression === "emit-exec")
                device.childAdded.emit({
                  pid: 73,
                  parentPid: 73,
                  origin: "exec",
                  path: "/child",
                });
              if (expression === "emit-dx-messages")
                for (const item of options.messages || []) {
                  if (item.message.type === "log")
                    script.logHandler(item.message.level, item.message.payload);
                  else
                    script.message.emit(
                      item.message,
                      item.binary === undefined
                        ? null
                        : Buffer.from(item.binary, "base64"),
                    );
                }
              if (expression === "resources")
                return JSON.stringify(process.getActiveResourcesInfo());
              return "global:" + expression;
            },
            async setFunctionBreakpoints(breakpoints: Json[]) {
              record("breakpoints", breakpoints);
              if (options.stop || options.stops)
                setImmediate(() => {
                  for (const stopped of options.stops || [options.stop])
                    script.message.emit({
                      type: "send",
                      payload: { type: "codex-dap-stopped", ...stopped },
                    });
                });
              return breakpoints.map(({ id }) => ({ id, verified: true }));
            },
          },
        };
        return script;
      },
    };
    return session;
  },
};
export async function getLocalDevice() {
  record("local");
  return device;
}
export async function getDevice(id: string, options: Json) {
  record("remote", { id, ...options });
  return device;
}
