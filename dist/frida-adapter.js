#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { encodeMessageFrame, MessageFramer } from "./dap/message-framing.js";
import { fridaModule } from "./config.js";
import { agentSource } from "./frida-agent.js";
import { FridaTools } from "./frida-tools.js";
import { createServer, Socket } from "node:net";
import { randomUUID } from "node:crypto";
const vector = /^(?:[qvdsf]\d+|(?:mm|xmm|ymm|zmm|st)\d+)$/i;
class FridaAdapter {
    input;
    output;
    sharedDevice;
    token;
    constructor(input = process.stdin, output = (frame) => {
        process.stdout.write(frame);
    }, sharedDevice, token) {
        this.input = input;
        this.output = output;
        this.sharedDevice = sharedDevice;
        this.token = token;
    }
    sequence = 0;
    device;
    session;
    script;
    pid;
    spawned = false;
    resumed = false;
    closing = false;
    done = false;
    stopped;
    pendingStops = [];
    threads = [];
    evaluations = new Map();
    evaluationId = 0;
    flushOutput;
    tools;
    gated = false;
    followChildren = false;
    gatedChildren = new Set();
    childPids = new Set();
    reverse = new Map();
    childServers = new Set();
    childAdapters = new Set();
    closePromise;
    authenticated = false;
    connections = [];
    connect(signal, handler) {
        signal.connect(handler);
        this.connections.push(() => signal.disconnect(handler));
    }
    send(value) {
        this.output(encodeMessageFrame({ seq: ++this.sequence, ...value }));
    }
    event(event, body = {}) {
        this.send({ type: "event", event, body });
    }
    async start(frida, mode, args) {
        if (this.token && args.__fridaToken !== this.token)
            throw new Error("Invalid Frida child connection token");
        this.authenticated = true;
        this.closePromise = undefined;
        this.device =
            this.sharedDevice ??
                (args.deviceId
                    ? await frida.getDevice(String(args.deviceId), { timeout: 5000 })
                    : await frida.getLocalDevice());
        if (mode === "launch") {
            if (typeof args.program !== "string" || !args.program)
                throw new Error("launch requires a program");
            if (args.args !== undefined &&
                (!Array.isArray(args.args) ||
                    args.args.some((value) => typeof value !== "string")))
                throw new Error("launch args must be strings");
            const options = { stdio: "pipe" };
            if (args.cwd)
                options.cwd = args.cwd;
            if (args.env && typeof args.env === "object") {
                options.env = { ...process.env };
                for (const [key, value] of Object.entries(args.env)) {
                    if (value === null)
                        delete options.env[key];
                    else
                        options.env[key] = String(value);
                }
            }
            this.pid = await this.device.spawn([args.program, ...(args.args || [])], options);
            this.spawned = true;
        }
        const target = this.pid ?? args.processName ?? args.processId ?? args.pid;
        if (target === undefined)
            throw new Error("attach requires processId or processName");
        const attached = await this.device.attach(target);
        if (typeof target === "number" && attached.pid !== target)
            throw new Error(`Frida attached PID ${attached.pid}, expected ${target}; refusing to control a different process`);
        this.session = attached;
        this.pid = this.session.pid;
        this.gated = args.__fridaGated === true;
        this.followChildren = args.followChildren === true;
        const session = this.session;
        const decoders = new Map([1, 2].map((fd) => [fd, new TextDecoder()]));
        const output = (fd, data) => {
            const decoder = decoders.get(fd);
            const text = decoder?.decode(data?.length ? data : undefined, {
                stream: !!data?.length,
            });
            if (text)
                this.event("output", {
                    category: fd === 2 ? "stderr" : "stdout",
                    output: text,
                });
        };
        this.flushOutput = () => {
            for (const fd of decoders.keys())
                output(fd);
        };
        this.connect(this.device.output, (pid, fd, data) => {
            if ((this.session === session && !this.closing && pid === session.pid) ||
                (this.followChildren &&
                    (pid === session.pid || this.childPids.has(pid))))
                output(fd, data);
        });
        this.connect(session.detached, (reason) => {
            if (this.closing || this.session !== session)
                return;
            this.flushOutput?.();
            this.event("output", {
                category: ["process-terminated", "process-replaced"].includes(reason)
                    ? "console"
                    : "stderr",
                source: { name: "frida" },
                output: `Frida detached: ${reason}\n`,
            });
            this.event("terminated");
            this.rejectEvaluations(new Error(`Frida detached: ${reason}`));
            void this.tools?.close(true);
            this.reset(!["process-terminated", "process-replaced"].includes(reason));
        });
        this.script = await this.session.createScript(agentSource);
        this.script.logHandler = (level, text) => {
            if (this.closing || this.session !== session)
                return;
            this.event("output", {
                category: ["error", "warning", "warn"].includes(level)
                    ? "stderr"
                    : "console",
                source: { name: "frida" },
                level,
                output: text + "\n",
            });
        };
        this.connect(this.script.message, (message, data) => {
            if (this.closing || this.session !== session)
                return;
            if (message.type === "error") {
                const error = String(message.stack || message.description);
                this.event("output", {
                    category: "stderr",
                    output: `${error}\n`,
                });
                this.rejectEvaluations(new Error(error));
                return;
            }
            if (message.type !== "send")
                return;
            const payload = message.payload;
            if (payload?.type === "codex-dap-evaluate-result") {
                const evaluation = this.evaluations.get(payload.id);
                this.evaluations.delete(payload.id);
                if (payload.error)
                    evaluation?.reject(new Error(payload.error));
                else
                    evaluation?.resolve(String(payload.result));
            }
            else if (payload?.type === "codex-dap-stopped" &&
                Number.isSafeInteger(payload.stopId) &&
                payload.stopId > 0 &&
                Array.isArray(payload.frames) &&
                Array.isArray(payload.registers) &&
                Array.isArray(payload.threads)) {
                if (this.stopped)
                    this.pendingStops.push(payload);
                else
                    this.publishStop(payload);
            }
            else if (payload?.type === "codex-dap-trace") {
                this.tools?.traceMessage(payload);
            }
            else if (payload?.type === "codex-dap-breakpoint") {
                this.event("breakpoint", {
                    reason: "changed",
                    breakpoint: payload.breakpoint,
                });
            }
            else if (payload?.type === "codex-dap-diagnostic") {
                this.event("output", {
                    category: "stderr",
                    source: { name: "frida" },
                    output: String(payload.message) + "\n",
                });
            }
            else
                this.event("output", {
                    category: "console",
                    source: { name: "frida" },
                    output: (typeof payload === "string" ? payload : JSON.stringify(payload)) +
                        "\n",
                    data: payload,
                    ...(data
                        ? {
                            binary: {
                                encoding: "base64",
                                data: data.toString("base64"),
                                bytes: data.length,
                            },
                        }
                        : {}),
                });
        });
        await this.script.load();
        this.tools = new FridaTools(session, this.script, (body) => this.event("output", body));
        this.threads = await this.script.exports.threads();
        if (args.followChildren === true) {
            const device = this.device;
            this.connect(device.childAdded, (child) => {
                this.event("fridaChild", {
                    pid: child.pid,
                    parentPid: child.parentPid,
                    origin: child.origin,
                    path: child.path,
                });
                if (child.parentPid !== session.pid || !this.followChildren)
                    return;
                if (child.origin === "exec" && child.pid === session.pid)
                    this.followChildren = false;
                this.childPids.add(child.pid);
                this.gatedChildren.add(child.pid);
                void this.followChild(child, args, frida, device)
                    .then(() => device.resume(child.pid))
                    .catch(async (error) => {
                    this.event("output", {
                        category: "stderr",
                        output: `Frida child ${child.pid}: ${error}\n`,
                    });
                    try {
                        await device.resume(child.pid);
                    }
                    catch { }
                })
                    .finally(() => this.gatedChildren.delete(child.pid));
            });
            await session.enableChildGating();
        }
    }
    async followChild(child, args, frida, device) {
        const token = randomUUID();
        const server = createServer((socket) => {
            server.close();
            const adapter = new FridaAdapter(socket, (frame) => {
                if (!socket.destroyed)
                    socket.write(frame);
            }, device, token);
            this.childAdapters.add(adapter);
            void adapter
                .run(frida)
                .catch((error) => this.event("output", {
                category: "stderr",
                output: `Frida child transport: ${error}\n`,
            }))
                .finally(() => {
                this.childAdapters.delete(adapter);
                this.childServers.delete(server);
                socket.destroy();
            });
        });
        server.maxConnections = 1;
        this.childServers.add(server);
        await new Promise((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
        }).catch((error) => {
            this.childServers.delete(server);
            throw error;
        });
        const port = server.address().port;
        const seq = this.sequence + 1;
        try {
            await new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    this.reverse.delete(seq);
                    reject(new Error("Child debugging startup timed out"));
                }, 30000);
                this.reverse.set(seq, {
                    resolve: () => {
                        clearTimeout(timer);
                        resolve();
                    },
                    reject: (error) => {
                        clearTimeout(timer);
                        reject(error);
                    },
                });
                this.send({
                    type: "request",
                    command: "startDebugging",
                    arguments: {
                        request: "attach",
                        configuration: {
                            type: "frida",
                            name: child.identifier || child.path || `PID ${child.pid}`,
                            processId: child.pid,
                            deviceId: args.deviceId,
                            followChildren: true,
                            __fridaGated: true,
                            __fridaPort: port,
                            __fridaToken: token,
                        },
                    },
                });
            });
        }
        finally {
            if (server.listening)
                server.close();
            this.childServers.delete(server);
        }
    }
    publishStop(payload) {
        this.stopped = payload;
        this.threads = payload.threads;
        this.event("stopped", {
            reason: payload.reason || "function breakpoint",
            description: `Stopped at ${payload.functionName}`,
            threadId: payload.threadId,
            allThreadsStopped: false,
            hitBreakpointIds: [payload.breakpointId],
        });
    }
    async resume(args) {
        if (!this.script)
            throw new Error("No active Frida session");
        if ((this.spawned || this.gated) && !this.resumed) {
            // The parent connection owns the child gate and releases it after startup acknowledgement.
            if (!this.gated)
                await this.device.resume(this.pid);
            this.resumed = true;
        }
        else if (this.stopped) {
            const stopped = this.stopped;
            if (args.threadId !== undefined && args.threadId !== stopped.threadId)
                throw new Error(`Frida's active hook is on thread ${stopped.threadId}; continue that thread first`);
            const next = this.pendingStops.shift();
            this.stopped = next;
            try {
                this.script.post({
                    type: `dap-command-${stopped.stopId}`,
                    payload: { op: "continue" },
                });
            }
            catch (error) {
                if (next)
                    this.pendingStops.unshift(next);
                this.stopped = stopped;
                throw error;
            }
            this.rejectEvaluations(new Error("Frida's active hook resumed"));
            if (this.stopped === next) {
                this.event("continued", {
                    threadId: stopped.threadId,
                    allThreadsContinued: false,
                });
                if (next)
                    this.publishStop(next);
            }
            return { allThreadsContinued: false };
        }
        if (!this.stopped)
            this.event("continued", {
                threadId: args.threadId ?? this.threads[0]?.id ?? this.pid ?? 1,
                allThreadsContinued: false,
            });
        return { allThreadsContinued: false };
    }
    rejectEvaluations(error) {
        for (const pending of this.evaluations.values())
            pending.reject(error);
        this.evaluations.clear();
    }
    reset(keepTarget = false) {
        this.closing = true;
        if (!keepTarget) {
            this.device = undefined;
            this.pid = undefined;
            this.spawned = false;
            this.resumed = false;
            this.gated = false;
        }
        this.script = undefined;
        this.session = undefined;
        this.stopped = undefined;
        this.pendingStops = [];
        this.flushOutput = undefined;
        this.threads = [];
        for (const pending of this.reverse.values())
            pending.reject(new Error("Frida session closed"));
        this.reverse.clear();
    }
    cleanup(terminate) {
        return (this.closePromise ??= this.closeSession(terminate));
    }
    async closeSession(terminate) {
        this.followChildren = false;
        this.closing = true;
        this.flushOutput?.();
        this.rejectEvaluations(new Error("Frida session closed"));
        const errors = [];
        for (const disconnect of this.connections.splice(0)) {
            try {
                disconnect();
            }
            catch (error) {
                errors.push(error);
            }
        }
        for (const server of this.childServers) {
            if (server.listening)
                server.close();
        }
        this.childServers.clear();
        for (const child of this.childAdapters) {
            child.done = true;
            try {
                await child.cleanup(terminate);
            }
            catch (error) {
                errors.push(error);
            }
            if (child.input instanceof Socket)
                child.input.destroy();
        }
        this.childAdapters.clear();
        let killed = false;
        if (terminate && this.pid !== undefined) {
            try {
                await this.device?.kill(this.pid);
                killed = true;
            }
            catch (error) {
                errors.push(error);
            }
        }
        if (!killed &&
            (this.spawned || this.gated) &&
            !this.resumed &&
            this.pid !== undefined) {
            try {
                await this.device?.resume(this.pid);
            }
            catch (error) {
                errors.push(error);
            }
        }
        try {
            await this.tools?.close(killed);
        }
        catch (error) {
            errors.push(error);
        }
        for (const pid of this.gatedChildren) {
            try {
                await this.device?.resume(pid);
            }
            catch (error) {
                errors.push(error);
            }
        }
        this.gatedChildren.clear();
        try {
            await this.session?.detach();
        }
        catch (error) {
            errors.push(error);
        }
        this.reset();
        if (errors.length)
            throw new Error(`Frida cleanup failed: ${errors.map(String).join("; ")}`);
    }
    hookRequest(command) {
        if (!this.stopped || !this.script)
            throw new Error("No active Frida hook");
        const stopId = this.stopped.stopId, id = ++this.evaluationId;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.evaluations.delete(id);
                reject(new Error(`Frida ${command.op} timed out`));
            }, 15000);
            this.evaluations.set(id, {
                resolve: (value) => {
                    clearTimeout(timer);
                    resolve(value);
                },
                reject: (error) => {
                    clearTimeout(timer);
                    reject(error);
                },
            });
            try {
                this.script.post({
                    type: `dap-command-${stopId}`,
                    payload: { ...command, id },
                });
            }
            catch (error) {
                clearTimeout(timer);
                this.evaluations.delete(id);
                reject(error);
            }
        });
    }
    async dispatch(frida, method, args) {
        if (this.token &&
            !this.authenticated &&
            !["initialize", "attach"].includes(method))
            throw new Error("Authenticate the Frida child attach before other requests");
        if (method === "stackTrace" &&
            this.stopped &&
            args.threadId !== undefined &&
            args.threadId !== this.stopped.threadId)
            throw new Error(`Frida's active hook is on thread ${this.stopped.threadId}; inspect that thread before continuing`);
        if (["scopes", "evaluate"].includes(method) &&
            args.frameId !== undefined &&
            (!this.stopped || args.frameId !== this.stopped.frames[0]?.id))
            throw new Error("Frida exposes arguments and registers only for the active hook frame; caller frames contain stack addresses");
        if (method === "initialize")
            return {
                supportsConfigurationDoneRequest: true,
                supportsFunctionBreakpoints: true,
                supportsTerminateRequest: true,
                supportsEvaluateForHovers: true,
                supportsConditionalBreakpoints: true,
                supportsHitConditionalBreakpoints: true,
                supportsDataBreakpoints: true,
                supportsReadMemoryRequest: true,
                supportsWriteMemoryRequest: true,
                supportsModulesRequest: true,
            };
        if (method === "launch" || method === "attach") {
            if (this.pid !== undefined)
                throw new Error("A Frida session is already active");
            this.closing = false;
            try {
                await this.start(frida, method, args);
            }
            catch (error) {
                try {
                    await this.cleanup(method === "launch");
                }
                catch (cleanupError) {
                    throw new Error(`${String(error)}; ${String(cleanupError)}`);
                }
                throw error;
            }
            return {};
        }
        if (method === "configurationDone") {
            if ((this.spawned || this.gated) && !this.resumed)
                await this.resume({});
            return {};
        }
        if (method === "continue")
            return this.resume(args);
        const toolResult = await this.tools?.dispatch(method, args);
        if (toolResult !== undefined)
            return toolResult;
        if (method === "setFunctionBreakpoints") {
            if (!this.script)
                throw new Error("No active Frida session");
            if (this.stopped)
                throw new Error("Continue the stopped function before changing Frida hooks");
            if (!Array.isArray(args.breakpoints) ||
                args.breakpoints.some((item) => !item || typeof item !== "object" || Array.isArray(item)))
                throw new Error("breakpoints must be an array of objects");
            return {
                breakpoints: await this.script.exports.setFunctionBreakpoints(args.breakpoints.map((item, index) => ({
                    ...item,
                    id: index + 1,
                }))),
            };
        }
        if (method === "setBreakpoints")
            return {
                breakpoints: (args.breakpoints || []).map((bp) => ({
                    verified: false,
                    line: bp.line,
                    message: "Frida supports function and address breakpoints",
                })),
            };
        if (method === "threads") {
            if (this.script)
                this.threads = await this.script.exports.threads();
            return { threads: this.threads };
        }
        if (method === "stackTrace") {
            const frames = this.stopped?.frames || [], start = Math.max(0, args.startFrame || 0);
            return {
                stackFrames: args.levels > 0
                    ? frames.slice(start, start + args.levels)
                    : frames.slice(start),
                totalFrames: frames.length,
            };
        }
        if (method === "scopes")
            return {
                scopes: [false, true].flatMap((isVector, index) => {
                    const registers = (this.stopped?.registers || []).filter(([name]) => vector.test(name) === isVector);
                    return registers.length
                        ? [
                            {
                                name: isVector
                                    ? "Vector/FPU registers"
                                    : "General-purpose registers",
                                presentationHint: "registers",
                                variablesReference: index + 1,
                                namedVariables: registers.length,
                                expensive: false,
                            },
                        ]
                        : [];
                }),
            };
        if (method === "variables") {
            if (this.stopped && [1, 2].includes(args.variablesReference))
                this.stopped.registers = JSON.parse(await this.hookRequest({ op: "registers" }));
            return {
                variables: [1, 2].includes(args.variablesReference)
                    ? (this.stopped?.registers || [])
                        .filter(([name]) => vector.test(name) === (args.variablesReference === 2))
                        .map(([name, value]) => ({
                        name,
                        value,
                        type: "register value",
                        variablesReference: 0,
                    }))
                    : [],
            };
        }
        if (method === "evaluate") {
            if (typeof args.expression !== "string")
                throw new Error("evaluate requires an expression");
            if (!this.script)
                throw new Error("No active Frida session");
            const result = this.stopped
                ? await this.hookRequest({
                    op: "evaluate",
                    expression: args.expression,
                })
                : await this.script.exports.evaluate(args.expression);
            return { result: String(result), variablesReference: 0 };
        }
        if (["pause", "next", "stepIn", "stepOut"].includes(method))
            throw new Error("Frida hooks do not provide source stepping or arbitrary pause");
        if (method === "terminate" || method === "disconnect") {
            try {
                await this.cleanup(method === "terminate" || args.terminateDebuggee === true);
            }
            finally {
                this.done = true;
            }
            return {};
        }
        throw new Error(`Unsupported Frida DAP request: ${method}`);
    }
    async handleRequest(frida, request) {
        try {
            if (request.arguments !== undefined &&
                (!request.arguments ||
                    typeof request.arguments !== "object" ||
                    Array.isArray(request.arguments)))
                throw new Error("DAP arguments must be an object");
            const args = (request.arguments || {});
            const body = await this.dispatch(frida, request.command, args);
            this.send({
                type: "response",
                request_seq: request.seq,
                command: request.command,
                success: true,
                body,
            });
            if (["launch", "attach"].includes(request.command)) {
                this.event("process", {
                    name: args.program || String(this.pid),
                    systemProcessId: this.pid,
                    isLocalProcess: !args.deviceId,
                    startMethod: request.command,
                });
                this.event("initialized");
            }
        }
        catch (error) {
            this.send({
                type: "response",
                request_seq: request.seq,
                command: request.command,
                success: false,
                message: error.message,
            });
        }
    }
    async run(frida) {
        const framer = new MessageFramer(Buffer.alloc(0));
        try {
            read: for await (const chunk of this.input) {
                framer.push(chunk);
                for (const text of framer.drain(() => { })) {
                    let request;
                    try {
                        const message = JSON.parse(text);
                        if (message?.type === "response" &&
                            this.reverse.has(message.request_seq)) {
                            const pending = this.reverse.get(message.request_seq);
                            if (message.command !== "startDebugging" ||
                                typeof message.success !== "boolean")
                                throw new Error("Invalid reverse response");
                            this.reverse.delete(message.request_seq);
                            if (message.success)
                                pending.resolve();
                            else
                                pending.reject(new Error(message.message || "Child startup failed"));
                            continue;
                        }
                        request = message;
                        if (!request ||
                            typeof request !== "object" ||
                            Array.isArray(request) ||
                            request.type !== "request" ||
                            !Number.isSafeInteger(request.seq) ||
                            request.seq <= 0 ||
                            typeof request.command !== "string" ||
                            !request.command)
                            throw new Error("Invalid DAP request");
                    }
                    catch (error) {
                        this.event("output", {
                            category: "stderr",
                            output: `${String(error)}\n`,
                        });
                        continue;
                    }
                    const pending = this.handleRequest(frida, request);
                    // Hook inspection waits for the target; keep execution control and EOF readable.
                    if ([
                        "evaluate",
                        "variables",
                        "threads",
                        "modules",
                        "readMemory",
                        "writeMemory",
                    ].includes(request.command) ||
                        request.command.startsWith("frida"))
                        void pending;
                    else
                        await pending;
                    if (this.done) {
                        this.event("terminated");
                        break read;
                    }
                }
            }
        }
        finally {
            if (!this.done)
                await this.cleanup(this.spawned);
        }
    }
}
async function main() {
    const module = fridaModule();
    if (!module)
        throw new Error("Frida JavaScript bindings are missing. Run codex-dap setup frida for installation commands.");
    const frida = (await import(pathToFileURL(module).href));
    if (process.argv.includes("--check")) {
        console.log("Frida JavaScript bindings available");
        return;
    }
    await new FridaAdapter().run(frida);
    await new Promise((resolve) => process.stdout.write("", () => resolve()));
}
main()
    .then(() => process.exit(0))
    .catch((error) => {
    console.error(`codex-dap-frida: ${error.message}`);
    process.exit(1);
});
