import { EventEmitter } from "node:events";
import { existsSync, statSync, rmSync } from "node:fs";
import { resolve, extname } from "node:path";
import { DapClient } from "./dap/client.js";
import { loadConfig, resolveAdapter, expand, version, quote, terminalModule, } from "./config.js";
import { CommandError, errorDetails } from "./errors.js";
import { previewValue } from "./preview.js";
import { prepareTest } from "./test-target.js";
import { Terminal } from "./terminal.js";
import { appleLldb, lldbLauncher } from "./macos-lldb.js";
import { Workflows, workflowOperations } from "./workflows.js";
const resumeMethods = new Set([
    "continue",
    "next",
    "stepIn",
    "stepOut",
    "stepBack",
    "reverseContinue",
]);
const breakpointMethods = new Set([
    "setBreakpoints",
    "setFunctionBreakpoints",
    "setExceptionBreakpoints",
    "setInstructionBreakpoints",
    "setDataBreakpoints",
]);
const portableBreakpoints = new Set([
    "setBreakpoints",
    "setFunctionBreakpoints",
    "setExceptionBreakpoints",
]);
function validateBreakpointResponse(method, body) {
    const breakpoints = body?.breakpoints;
    if ((method === "breakpointLocations" ||
        (breakpointMethods.has(method) &&
            (method !== "setExceptionBreakpoints" || breakpoints !== undefined))) &&
        (!Array.isArray(breakpoints) ||
            breakpoints.some((bp) => !bp || typeof bp !== "object" || Array.isArray(bp))))
        throw new Error(`Invalid ${method} response: expected a breakpoints array of objects`);
}
const milliseconds = (seconds = 30) => {
    if (typeof seconds !== "number" ||
        !Number.isFinite(seconds) ||
        seconds < 1 ||
        seconds > 300)
        throw new Error("Timeout must be a number between 1 and 300 seconds");
    return seconds * 1000;
};
const watchKey = (bp) => JSON.stringify([
    bp.dataId,
    bp.accessType || "write",
    bp.condition ?? null,
    bp.hitCondition ?? null,
]);
function localScope(scopes) {
    const available = scopes.filter((scope) => Number.isSafeInteger(scope?.variablesReference) &&
        scope.variablesReference > 0);
    return (available.find((scope) => /^locals?(?::|$)/i.test(scope.name)) ||
        available.find((scope) => scope.presentationHint === "locals" || /local/i.test(scope.name)) ||
        available.find((scope) => !scope.expensive));
}
function elfLoaderEntry(frame, modules) {
    if (frame?.line !== 0 ||
        frame.source?.path ||
        !/^___lldb_unnamed_symbol\d+$/.test(frame.name || "") ||
        !/^0x[\da-f]+$/i.test(frame.instructionPointerReference || ""))
        return false;
    const pc = BigInt(frame.instructionPointerReference);
    const loaded = modules
        .flatMap((module) => {
        if (!module || typeof module !== "object")
            return [];
        const address = String(module.addressRange || "").split(/\s*-\s*/)[0];
        if (!/^(?:0x[\da-f]+|\d+)$/i.test(address))
            return [];
        try {
            return [{ module, address: BigInt(address) }];
        }
        catch {
            return [];
        }
    })
        .sort((a, b) => a.address < b.address ? -1 : a.address > b.address ? 1 : 0);
    const index = loaded.findLastIndex((module) => module.address <= pc);
    const candidate = loaded[index];
    return (!!candidate &&
        pc - candidate.address < 64n * 1024n * 1024n &&
        (!loaded[index + 1] || pc < loaded[index + 1].address) &&
        /^\/(?:usr\/)?lib(?:64)?\/(?:[^/]+\/)?ld-(?:linux|musl)[^/]*\.so(?:\.\d+)?$/.test(candidate.module.path || ""));
}
class Session {
    name;
    adapter;
    mode;
    cwd;
    program;
    broker;
    client;
    child;
    startingChild;
    childStarting;
    configured = false;
    entryRequested = false;
    cursor = 0;
    state = "starting";
    stateRevision = 0;
    referenceEpoch = 0;
    variableEpochs = new Map();
    frameEpochs = new Map();
    exitCode = null;
    process;
    module;
    test;
    job;
    testRunner;
    events = [];
    latestStateEvent;
    initializedClients = new WeakSet();
    changed = new EventEmitter();
    finishStart;
    breakpoints = new Map();
    breakpointRevision = 0;
    dataWatches = new Map();
    nextWatch = 0;
    queue = Promise.resolve(undefined);
    cancelled = false;
    startupDone = Promise.withResolvers();
    closing;
    parent;
    children = new Set();
    followChildren = false;
    published = false;
    terminalMode;
    dimensions = {};
    terminals = new Map();
    launcher;
    launchSpec;
    tunnel;
    remote;
    pendingWatches = [];
    watchRestoreErrors = [];
    autoException = false;
    lastException;
    constructor(name, adapter, mode, cwd, program, broker) {
        this.name = name;
        this.adapter = adapter;
        this.mode = mode;
        this.cwd = cwd;
        this.program = program;
        this.broker = broker;
    }
    record(event) {
        const body = event.body;
        if (event.event === "process")
            this.process = body;
        if (event.event === "breakpoint" && body?.breakpoint?.id !== undefined)
            for (const watch of this.dataWatches.values())
                if (watch.nativeId === body.breakpoint.id)
                    Object.assign(watch, {
                        verified: body.reason !== "removed" && body.breakpoint.verified,
                        message: body.breakpoint.message,
                    });
        const states = {
            stopped: "stopped",
            continued: "running",
            exited: "exited",
            terminated: "terminated",
        };
        const updatesState = Object.hasOwn(states, event.event);
        if (updatesState) {
            this.state = states[event.event];
            this.stateRevision++;
        }
        if (["continued", "exited", "terminated"].includes(event.event))
            this.referenceEpoch++;
        if (event.event === "exited" &&
            typeof body?.exitCode === "number")
            this.exitCode = body.exitCode;
        const logged = {
            ...event,
            body: body,
            codexDapCursor: ++this.cursor,
        };
        if (updatesState)
            this.latestStateEvent = logged;
        this.events.push(logged);
        if (this.events.length > 300)
            this.events.splice(this.events[0] === this.latestStateEvent ? 1 : 0, 1);
        this.broker.workflows.log(this.name, "event", logged);
        this.changed.emit("event");
        if (event.event === "stopped")
            this.broker.workflows.stopped(this);
        if (this.published &&
            ["stopped", "exited", "terminated"].includes(event.event))
            this.notifyParents(`child${event.event[0].toUpperCase()}${event.event.slice(1)}`, body);
    }
    notifyParents(event, body = {}) {
        for (let parent = this.parent; parent; parent = parent.parent)
            parent.record({
                seq: 0,
                type: "event",
                event,
                body: { ...body, childSession: this.name, parent: this.parent?.name },
            });
    }
    terminal(id) {
        const owner = this.terminals.size ? this : this.parent;
        if (owner && owner !== this)
            return owner.terminal(id);
        if (id !== undefined && typeof id !== "string")
            throw new CommandError("INVALID_ARGUMENT", "Terminal ID must be a string");
        if (!id && this.terminals.size > 1)
            throw new CommandError("TERMINAL_REQUIRED", "Select --terminal-id from codex-dap terminal");
        const terminal = id
            ? this.terminals.get(id)
            : [...this.terminals.values()][0];
        if (!terminal)
            throw new CommandError("TERMINAL_NOT_FOUND", "No terminal is available. Launch with --terminal pipe or --terminal pty; the adapter must request runInTerminal.", "codex-dap launch --help");
        return terminal;
    }
    wire(client) {
        client.onAnyEvent((body, event) => {
            if (event.event === "initialized")
                this.initializedClients.add(client);
            this.record({ ...event, body });
        });
        client.onReverseRequest("runInTerminal", async (raw) => {
            this.throwIfCancelled();
            if (!this.terminalMode)
                throw new CommandError("TERMINAL_DISABLED", "Launch with --terminal pipe or --terminal pty to handle runInTerminal");
            if (!raw || typeof raw !== "object" || Array.isArray(raw))
                throw new CommandError("INVALID_ARGUMENT", "runInTerminal requires an object");
            let args = raw;
            if (appleLldb(this.adapter.resolvedCommand) &&
                Array.isArray(args.args) &&
                args.args[0] === this.adapter.resolvedCommand &&
                args.args.includes("--launch-target")) {
                this.launcher ??= lldbLauncher(this.adapter.resolvedCommand);
                args = {
                    ...args,
                    args: [this.launcher.command, ...args.args.slice(1)],
                };
            }
            const id = `t${this.terminals.size + 1}`;
            const terminal = new Terminal(id, this.terminalMode, args, this.cwd, (category, output) => this.record({
                seq: 0,
                type: "event",
                event: "output",
                body: { category, output, source: "terminal", terminalId: id },
            }), (exitCode) => this.record({
                seq: 0,
                type: "event",
                event: "terminalExited",
                body: { terminalId: id, exitCode },
            }), this.dimensions);
            this.terminals.set(id, terminal);
            return { processId: terminal.pid };
        });
        client.onReverseRequest("startDebugging", async (raw) => {
            this.throwIfCancelled();
            const args = raw;
            if (!args ||
                !["launch", "attach"].includes(args.request) ||
                !args.configuration ||
                typeof args.configuration !== "object" ||
                Array.isArray(args.configuration))
                throw new Error("startDebugging requires a launch/attach configuration");
            const primary = client === this.client &&
                this.client.port &&
                !this.child &&
                !this.childStarting &&
                !["debugpy", "frida"].includes(this.adapter.name);
            if (!primary) {
                if (!this.followChildren)
                    throw new CommandError("CHILD_FOLLOW_DISABLED", "Launch or attach with --follow-children to debug additional processes and workers");
                return this.broker.openChild(this, args, client);
            }
            const starting = (async () => {
                const child = await DapClient.connect({
                    adapter: this.adapter,
                    cwd: this.cwd,
                    host: "127.0.0.1",
                    port: this.client.port,
                });
                this.startingChild = child;
                try {
                    this.throwIfCancelled();
                    this.wire(child);
                    await this.initialize(child);
                    this.throwIfCancelled();
                    const launched = await this.begin(child, args.request, args.configuration);
                    this.throwIfCancelled();
                    for (const [method, parameters] of this.breakpoints.values()) {
                        const body = await child.sendRequest(method, parameters);
                        this.broker.workflows.log(this.name, "response", { method, body });
                        validateBreakpointResponse(method, body);
                        this.throwIfCancelled();
                    }
                    if (child.capabilities?.supportsConfigurationDoneRequest)
                        await child.sendRequest("configurationDone", {});
                    await launched.complete();
                    this.throwIfCancelled();
                    this.child = child;
                }
                catch (error) {
                    await child.dispose();
                    throw error;
                }
                finally {
                    this.startingChild = undefined;
                }
            })();
            this.childStarting = starting;
            await starting;
        });
    }
    initialize(client) {
        return client.initialize({
            adapterID: this.adapter.name,
            clientID: "codex-dap",
            clientName: "codex-dap",
            linesStartAt1: true,
            columnsStartAt1: true,
            pathFormat: "path",
            supportsVariableType: true,
            supportsVariablePaging: true,
            supportsMemoryReferences: true,
            supportsRunInTerminalRequest: !!this.terminalMode,
            supportsArgsCanBeInterpretedByShell: false,
            supportsStartDebuggingRequest: true,
        });
    }
    async begin(client, method, args, timeout = 30000) {
        let started;
        const start = () => (started ??= client.sendRequest(method, args, undefined, timeout));
        // GDB initializes before launch and starts the target immediately on launch.
        if (this.initializedClients.has(client) || this.adapter.name === "gdb") {
            if (!this.initializedClients.has(client))
                await client.waitForEvent("initialized", undefined, undefined, timeout);
            return { complete: start };
        }
        const abort = new AbortController();
        const initialized = client.waitForEvent("initialized", undefined, abort.signal, timeout);
        const response = start();
        response.catch(() => { });
        try {
            await Promise.race([initialized, response.then(() => initialized)]);
        }
        finally {
            abort.abort();
        }
        return { complete: () => response };
    }
    alive() {
        return this.client.isAlive() && (!this.child || this.child.isAlive());
    }
    summary() {
        const alive = this.alive();
        return {
            name: this.name,
            adapter: this.adapter.name,
            mode: this.mode,
            cwd: this.cwd,
            program: this.program,
            ...(this.module ? { module: this.module } : {}),
            ...(this.parent ? { parent: this.parent.name } : {}),
            ...(this.process ? { process: this.process } : {}),
            ...(this.followChildren ? { followChildren: true } : {}),
            ...(this.remote ? { remote: this.remote } : {}),
            ...(this.pendingWatches.length
                ? { pendingWatches: this.pendingWatches.map((watch) => watch.name) }
                : {}),
            ...(this.watchRestoreErrors.length
                ? { watchRestoreErrors: this.watchRestoreErrors }
                : {}),
            ...(this.autoException ? { autoException: true } : {}),
            ...(this.terminalMode ? { terminal: this.terminalMode } : {}),
            ...(this.test
                ? {
                    test: this.test,
                    ...(this.testRunner
                        ? {
                            runnerPid: this.testRunner.pid,
                            runnerExitCode: this.testRunner.exitCode,
                        }
                        : {}),
                }
                : {}),
            state: alive || ["exited", "terminated"].includes(this.state)
                ? this.state
                : "disconnected",
            adapterAlive: alive,
            exitCode: this.exitCode,
            capabilities: this.client.capabilities,
        };
    }
    async recent(after = 0, names = [], wait = 0) {
        const select = () => this.events.filter((event) => event.codexDapCursor > after &&
            (!names.length || names.includes(event.event)));
        const deadline = Date.now() + Math.max(0, Math.min(60, wait)) * 1000;
        while (!select().length && this.alive() && Date.now() < deadline) {
            await new Promise((resolve) => {
                const finish = () => {
                    clearTimeout(timer);
                    this.changed.off("event", finish);
                    resolve();
                };
                const timer = setTimeout(finish, Math.min(250, deadline - Date.now()));
                this.changed.once("event", finish);
            });
        }
        return select();
    }
    async send(method, args, timeout) {
        if (args.frameId !== undefined &&
            this.frameEpochs.has(args.frameId) &&
            this.frameEpochs.get(args.frameId) !== this.referenceEpoch)
            throw new CommandError("STALE_REFERENCE", `Frame ${args.frameId} expired after execution. Refresh with codex-dap stack-trace --session ${this.name} and use a returned frame ID.`, `codex-dap stack-trace --session ${this.name} --json`);
        if (["variables", "dataBreakpointInfo"].includes(method) &&
            this.variableEpochs.has(args.variablesReference) &&
            this.variableEpochs.get(args.variablesReference) !== this.referenceEpoch)
            throw new CommandError("STALE_REFERENCE", `Variable reference ${args.variablesReference} expired after execution. Refresh stack with codex-dap stack-trace --session ${this.name}, then scopes and use their current variablesReference.`, `codex-dap stack-trace --session ${this.name} --json`);
        const epoch = this.referenceEpoch;
        const client = this.child && !["terminate", "disconnect", "restart"].includes(method)
            ? this.child
            : this.client;
        let lastLine;
        if (method === "breakpointLocations" && args.endColumn === undefined) {
            lastLine = args.endLine ?? args.line;
            args = { ...args, endLine: lastLine + 1, endColumn: 1 };
        }
        let body;
        this.broker.workflows.log(this.name, "request", {
            method,
            arguments: args,
        });
        try {
            body =
                (await client.sendRequest(method, args, undefined, timeout)) ||
                    {};
        }
        catch (error) {
            this.broker.workflows.log(this.name, "error", {
                method,
                error: errorDetails(error),
            });
            if (error?.code === "DAP_REQUEST_TIMEOUT")
                throw Object.assign(new CommandError("DAP_REQUEST_TIMEOUT", `${error instanceof Error ? error.message : String(error)}. The adapter may still be processing this request. Read events/output; to reset the session use codex-dap terminate --session ${this.name} --apply, then launch or attach again.`, `codex-dap terminate --session ${this.name} --apply --json`), { cause: error });
            if (method === "variables")
                throw Object.assign(new CommandError(errorDetails(error).code, `variables failed for reference ${args.variablesReference}. Last reported state: ${this.state}. Refresh stack with codex-dap stack-trace --session ${this.name}, then scopes and use their current variablesReference. Adapter: ${error instanceof Error ? error.message : String(error)}`, `codex-dap stack-trace --session ${this.name} --json`), { cause: error });
            if (args.frameId === undefined)
                throw error;
            throw Object.assign(new CommandError(errorDetails(error).code, `${method} failed for frame ${args.frameId}. Last reported state: ${this.state}. Refresh frames with codex-dap stack-trace --session ${this.name} while stopped, then retry with a returned frame ID. Adapter: ${error instanceof Error ? error.message : String(error)}`, `codex-dap stack-trace --session ${this.name} --json`), { cause: error });
        }
        validateBreakpointResponse(method, body);
        if (method === "setDataBreakpoints")
            for (const [id, watch] of this.dataWatches) {
                const index = args.breakpoints.findIndex((bp) => watchKey(bp) === watchKey(watch));
                if (index < 0)
                    this.dataWatches.delete(id);
                else
                    Object.assign(watch, {
                        nativeId: body.breakpoints[index]?.id,
                        verified: body.breakpoints[index]?.verified === true,
                        message: body.breakpoints[index]?.message,
                    });
            }
        if (method === "stackTrace" && Array.isArray(body.stackFrames))
            for (const frame of body.stackFrames)
                if (Number.isSafeInteger(frame?.id))
                    this.frameEpochs.set(frame.id, epoch);
        if (resumeMethods.has(method) && this.referenceEpoch === epoch)
            this.referenceEpoch++;
        const values = method === "scopes"
            ? body.scopes
            : method === "variables"
                ? body.variables
                : method === "evaluate"
                    ? [body]
                    : [];
        if (Array.isArray(values))
            for (const value of values)
                if (Number.isSafeInteger(value?.variablesReference) &&
                    value.variablesReference > 0)
                    this.variableEpochs.set(value.variablesReference, epoch);
        if (lastLine !== undefined)
            body.breakpoints = body.breakpoints.filter((bp) => bp.line <= lastLine);
        if (breakpointMethods.has(method))
            this.breakpoints.set(method +
                (method === "setBreakpoints"
                    ? JSON.stringify(args.source?.path ?? args.source)
                    : ""), [method, args]);
        if (portableBreakpoints.has(method)) {
            this.breakpointRevision++;
            for (const child of this.children) {
                if (!child.published ||
                    child.cancelled ||
                    ["exited", "terminated"].includes(child.state))
                    continue;
                try {
                    await child.exclusive(() => child.send(method, args, timeout));
                }
                catch (error) {
                    throw new CommandError("BREAKPOINT_SYNC_FAILED", `Breakpoints updated in ${this.name}; child ${child.name} failed: ${error instanceof Error ? error.message : String(error)}`, `codex-dap sessions --json`);
                }
            }
        }
        return body;
    }
    exclusive(operation) {
        const task = this.queue.then(operation);
        this.queue = task.catch(() => { });
        return task;
    }
    request(method, args, timeout) {
        return this.exclusive(() => this.control(method, args, timeout));
    }
    async snapshot(args, timeout) {
        if (this.state !== "stopped")
            throw new CommandError("NOT_STOPPED", `Session ${this.name} is ${this.state}. Wait for a stopped event before taking a snapshot.`, `codex-dap events --session ${this.name} --after ${this.cursor} --event stopped exited terminated --wait 10 --json`);
        const revision = this.stateRevision, deadline = Date.now() + timeout;
        const check = () => {
            this.throwIfCancelled();
            if (this.state !== "stopped" || this.stateRevision !== revision)
                throw new CommandError("SNAPSHOT_CHANGED", "The target changed state during inspection. Discard this snapshot and inspect the current stop.", `codex-dap snapshot --session ${this.name} --json`);
        };
        const read = async (method, parameters) => {
            check();
            const remaining = deadline - Date.now();
            if (remaining <= 0)
                throw new CommandError("DAP_REQUEST_TIMEOUT", "Snapshot inspection deadline expired", `codex-dap snapshot --session ${this.name} --json`);
            const result = await this.control(method, parameters, remaining);
            check();
            const field = {
                stackTrace: "stackFrames",
                scopes: "scopes",
                variables: "variables",
            }[method];
            if (field && !Array.isArray(result.body?.[field]))
                throw new CommandError("DAP_REQUEST_FAILED", `${method} returned an invalid ${field} list`, `codex-dap snapshot --session ${this.name} --json`);
            return result;
        };
        const levels = args.levels ?? 5, limit = args.limit ?? 20;
        if (!Number.isSafeInteger(levels) ||
            levels < 1 ||
            levels > 50 ||
            !Number.isSafeInteger(limit) ||
            limit < 0)
            throw new CommandError("INVALID_ARGUMENT", "Snapshot levels must be 1–50; limit must be a non-negative integer");
        const stop = this.latestStateEvent?.body;
        const stack = await read("stackTrace", {
            ...(args.threadId === undefined ? {} : { threadId: args.threadId }),
            startFrame: 0,
            levels,
        });
        const frame = stack.body.stackFrames?.[0];
        const scopes = Number.isSafeInteger(frame?.id)
            ? (await read("scopes", { frameId: frame.id })).body.scopes || []
            : [];
        const local = localScope(scopes);
        let locals = null;
        if (local) {
            const all = (await read("variables", {
                variablesReference: local.variablesReference,
            })).body.variables || [];
            const page = all
                .slice(0, limit || undefined)
                .map((value) => previewValue(value, "value", args.raw));
            locals = {
                ...local,
                variables: page,
                ...(page.length < all.length ||
                    page.some((v, i) => v !== all[i])
                    ? {
                        preview: {
                            start: 0,
                            shown: page.length,
                            total: all.length,
                            truncated: true,
                        },
                    }
                    : {}),
            };
        }
        check();
        return {
            method: "snapshot",
            body: {
                session: this.name,
                stopId: revision,
                threadId: stack.threadId,
                stop,
                ...stack.body,
                ...(frame ? { frameId: frame.id } : {}),
                scopes,
                locals,
            },
        };
    }
    async resumeToStop(args, timeout) {
        const deadline = Date.now() + timeout, remaining = () => Math.max(1, deadline - Date.now()), configuring = !this.configured;
        let after = this.cursor;
        if (this.state !== "running")
            after = (await this.control("continue", {}, remaining())).afterCursor;
        const waitDeadline = Math.min(deadline, Date.now() + (args.wait ?? 10) * 1000);
        let entryConsumed = false;
        while (true) {
            this.throwIfCancelled();
            const events = await this.recent(after, [
                "stopped",
                "exited",
                "terminated",
                ...(this.followChildren ? ["childStopped"] : []),
            ], Math.max(0, waitDeadline - Date.now()) / 1000);
            this.throwIfCancelled();
            const event = events[0];
            if (!event)
                return {
                    outcome: this.alive() ? "timeout" : "disconnected",
                    state: this.summary().state,
                    afterCursor: after,
                };
            after = event.codexDapCursor;
            if (event.event === "childStopped") {
                const child = this.broker.sessions.get(event.body?.childSession);
                return {
                    outcome: "childStopped",
                    childSession: child?.name ?? event.body?.childSession,
                    ...(child?.state === "stopped"
                        ? {
                            snapshot: (await child.exclusive(() => child.snapshot(args, remaining()))).body,
                        }
                        : {}),
                    afterCursor: after,
                };
            }
            if (event.event !== "stopped")
                return {
                    outcome: event.event,
                    exitCode: this.exitCode,
                    afterCursor: after,
                };
            if (configuring && !entryConsumed && event.body?.reason === "entry") {
                entryConsumed = true;
                after = (await this.control("continue", {}, remaining())).afterCursor;
                continue;
            }
            return {
                outcome: "stopped",
                snapshot: (await this.snapshot(args, remaining())).body,
                afterCursor: after,
            };
        }
    }
    async watch(args, timeout) {
        const caps = (this.child || this.client).capabilities;
        if (!caps?.supportsDataBreakpoints)
            throw new CommandError("CAPABILITY_UNAVAILABLE", `Adapter ${this.adapter.name} does not advertise data breakpoints`, "codex-dap sessions --raw --json");
        if (this.state !== "stopped")
            throw new CommandError("NOT_STOPPED", "Pause at an initialized variable before adding a watch", `codex-dap snapshot --session ${this.name} --json`);
        if (typeof args.name !== "string" ||
            !args.name.trim() ||
            (args.variablesReference !== undefined &&
                (!Number.isSafeInteger(args.variablesReference) ||
                    args.variablesReference < 1)) ||
            (args.variablesReference !== undefined && args.frameId !== undefined) ||
            (args.memoryReference !== undefined &&
                (typeof args.memoryReference !== "string" ||
                    !/^0x[0-9a-f]+$/i.test(args.memoryReference) ||
                    ![1, 2, 4, 8].includes(args.bytes) ||
                    args.variablesReference !== undefined ||
                    args.frameId !== undefined)) ||
            (args.wait !== undefined &&
                (typeof args.wait !== "number" ||
                    !Number.isFinite(args.wait) ||
                    args.wait < 0 ||
                    args.wait > 60)))
            throw new CommandError("INVALID_ARGUMENT", "watch needs a name, a positive scope reference and a wait between 0 and 60");
        const accessType = args.accessType || "write";
        if (!["write", "read", "readWrite"].includes(accessType))
            throw new CommandError("INVALID_ARGUMENT", "Watch access must be write, read or readWrite");
        for (const [key, cap] of [
            ["condition", "supportsConditionalBreakpoints"],
            ["hitCondition", "supportsHitConditionalBreakpoints"],
        ])
            if (args[key] !== undefined &&
                (typeof args[key] !== "string" || !caps[cap]))
                throw new CommandError("CAPABILITY_UNAVAILABLE", `Adapter does not advertise ${cap}`, "codex-dap sessions --raw --json");
        const revision = this.stateRevision, deadline = Date.now() + timeout, remaining = () => Math.max(1, deadline - Date.now());
        const check = () => {
            this.throwIfCancelled();
            if (this.state !== "stopped" || this.stateRevision !== revision)
                throw new CommandError("SNAPSHOT_CHANGED", "The target changed while resolving the watched variable", `codex-dap snapshot --session ${this.name} --json`);
        };
        let reference = args.variablesReference;
        let sourcePath;
        let frameName;
        if (reference === undefined && args.memoryReference === undefined) {
            const frame = args.frameId === undefined
                ? (await this.control("stackTrace", { startFrame: 0, levels: 1 }, remaining())).body.stackFrames?.[0]
                : undefined;
            sourcePath = frame?.source?.path;
            frameName = frame?.name;
            if ((args.sourcePath && sourcePath !== args.sourcePath) ||
                (args.frameName && frameName !== args.frameName))
                throw new CommandError("DATA_BREAKPOINT_UNAVAILABLE", "Waiting for the saved watch's source frame");
            const frameId = args.frameId ?? frame?.id;
            check();
            if (!Number.isSafeInteger(frameId))
                throw new CommandError("DATA_BREAKPOINT_UNAVAILABLE", "No frame is available for this watch");
            const scopes = (await this.control("scopes", { frameId }, remaining()))
                .body.scopes;
            check();
            reference = Array.isArray(scopes)
                ? localScope(scopes)?.variablesReference
                : undefined;
            if (reference === undefined)
                throw new CommandError("DATA_BREAKPOINT_UNAVAILABLE", "No local scope is available; supply --variables-reference from the parent object");
        }
        const info = (await this.control("dataBreakpointInfo", {
            name: args.name,
            variablesReference: reference,
            ...(args.memoryReference
                ? { memoryReference: args.memoryReference, bytes: args.bytes }
                : {}),
        }, remaining())).body;
        check();
        if (typeof info.dataId !== "string" || !info.dataId)
            throw new CommandError("DATA_BREAKPOINT_UNAVAILABLE", info.description || "The adapter cannot watch this variable", "codex-dap watch --help");
        if (!Array.isArray(info.accessTypes ?? ["write"]) ||
            !(info.accessTypes ?? ["write"]).includes(accessType))
            throw new CommandError("DATA_BREAKPOINT_UNAVAILABLE", `Supported watch access: ${(info.accessTypes || ["write"]).join(", ")}`, "codex-dap watch --help");
        const spec = {
            dataId: info.dataId,
            accessType,
            ...(args.condition === undefined ? {} : { condition: args.condition }),
            ...(args.hitCondition === undefined
                ? {}
                : { hitCondition: args.hitCondition }),
        };
        let watch = [...this.dataWatches.values()].find((w) => watchKey(w) === watchKey(spec));
        if (!watch || !watch.verified) {
            const existing = this.breakpoints.get("setDataBreakpoints")?.[1].breakpoints || [];
            const existingIndex = existing.findIndex((bp) => watchKey(bp) === watchKey(spec));
            const reply = await this.control("setDataBreakpoints", { breakpoints: existingIndex < 0 ? [...existing, spec] : existing }, remaining());
            const bp = reply.body.breakpoints[existingIndex < 0 ? existing.length : existingIndex];
            watch = {
                id: watch?.id || `w${++this.nextWatch}`,
                name: args.name,
                ...spec,
                nativeId: bp?.id,
                verified: bp?.verified === true,
                description: info.description,
                canPersist: !!info.canPersist,
                replay: args.memoryReference === undefined &&
                    args.frameId === undefined &&
                    args.variablesReference === undefined
                    ? {
                        name: args.name,
                        sourcePath,
                        frameName,
                        accessType: args.accessType,
                        condition: args.condition,
                        hitCondition: args.hitCondition,
                    }
                    : undefined,
                message: bp?.message,
            };
            this.dataWatches.set(watch.id, watch);
        }
        if (!watch.verified)
            throw new CommandError("DATA_BREAKPOINT_REJECTED", watch.message || "The adapter did not arm this watch", `codex-dap unwatch ${watch.id} --session ${this.name} --apply --json`, { watch });
        check();
        if (args.wait !== undefined) {
            const { afterCursor, ...result } = await this.resumeToStop(args, remaining());
            return { method: "watch", body: { watch, ...result }, afterCursor };
        }
        return { method: "watch", body: { watch } };
    }
    async unwatch(args, timeout) {
        if ((args.id === undefined) === !args.all)
            throw new CommandError("INVALID_ARGUMENT", "Choose a watch ID or --all");
        const watch = this.dataWatches.get(args.id);
        if (!args.all && !watch)
            throw new CommandError("WATCH_NOT_FOUND", `Unknown watch ${args.id}`, `codex-dap watches --session ${this.name} --json`);
        const original = this.breakpoints.get("setDataBreakpoints")?.[1].breakpoints || [];
        const breakpoints = args.all
            ? []
            : original.filter((bp) => watchKey(bp) !== watchKey(watch));
        await this.control("setDataBreakpoints", { breakpoints }, timeout);
        return {
            removed: args.all ? "all" : args.id,
            remaining: this.dataWatches.size,
        };
    }
    async runTo(args, timeout) {
        const source = args.source, line = args.line, column = args.column;
        if (!source ||
            typeof source.path !== "string" ||
            !source.path ||
            !Number.isSafeInteger(line) ||
            line < 1 ||
            (column !== undefined && (!Number.isSafeInteger(column) || column < 1)))
            throw new CommandError("INVALID_ARGUMENT", "run-to requires a source path and positive line/column");
        const wait = args.wait ?? 10;
        if ((args.levels !== undefined &&
            (!Number.isSafeInteger(args.levels) ||
                args.levels < 1 ||
                args.levels > 50)) ||
            (args.limit !== undefined &&
                (!Number.isSafeInteger(args.limit) || args.limit < 0)))
            throw new CommandError("INVALID_ARGUMENT", "run-to levels must be 1–50; limit must be non-negative");
        if (typeof wait !== "number" ||
            !Number.isFinite(wait) ||
            wait < 0 ||
            wait > 60)
            throw new CommandError("INVALID_ARGUMENT", "run-to wait must be between 0 and 60 seconds");
        if (["exited", "terminated"].includes(this.state))
            throw new CommandError("SESSION_ENDED", `Session ${this.name} is ${this.state}`, `codex-dap output --session ${this.name} --json`);
        const previous = [...this.breakpoints.entries()].find(([, [method, parameters]]) => method === "setBreakpoints" && parameters.source?.path === source.path);
        const original = previous?.[1][1] || { source, breakpoints: [] };
        const temporary = { line, ...(column === undefined ? {} : { column }) };
        const parameters = {
            ...original,
            breakpoints: [...(original.breakpoints || []), temporary],
        };
        const key = "setBreakpoints" + JSON.stringify(parameters.source.path), deadline = Date.now() + timeout;
        const remaining = () => Math.max(1, deadline - Date.now());
        let after = this.cursor, target = temporary, result;
        try {
            const installed = await this.control("setBreakpoints", parameters, remaining());
            target = installed.body.breakpoints?.at(-1) || temporary;
            const waited = await this.resumeToStop(args, remaining());
            after = waited.afterCursor;
            const { afterCursor, ...scene } = waited;
            result = scene;
            if (scene.snapshot) {
                const frame = scene.snapshot.stackFrames?.[0], stop = scene.snapshot.stop;
                const matched = stop?.reason === "breakpoint" &&
                    ((target.id !== undefined &&
                        stop.hitBreakpointIds?.includes(target.id)) ||
                        (frame?.source?.path === source.path &&
                            frame.line === (target.line || line) &&
                            (column === undefined ||
                                frame.column === (target.column || column))));
                if (matched)
                    result.outcome = "target";
            }
            return {
                method: "run-to",
                body: { ...result, target: { source, ...target } },
                afterCursor: after,
            };
        }
        finally {
            if (!this.cancelled && this.alive()) {
                try {
                    await this.control("setBreakpoints", original, 2000);
                }
                catch (error) {
                    if (this.alive())
                        throw new CommandError("BREAKPOINT_RESTORE_FAILED", `Could not restore breakpoints for ${source.path}: ${errorDetails(error).message}`, `codex-dap set-breakpoints --session ${this.name} --file ${quote(source.path)} --breakpoints-json ${quote(JSON.stringify(original.breakpoints || []))} --apply --json`, { original, result });
                }
            }
            if (previous)
                this.breakpoints.set(previous[0], previous[1]);
            else
                this.breakpoints.delete(key);
        }
    }
    async control(method, args, timeout) {
        if (["exited", "terminated"].includes(this.state) &&
            ["stackTrace", "scopes", "variables"].includes(method))
            throw new CommandError("SESSION_ENDED", `Session ${this.name} is ${this.state}. Read codex-dap output --session ${this.name}; remove the session with codex-dap terminate --session ${this.name} --apply.`, `codex-dap output --session ${this.name} --json`);
        if (!this.alive())
            throw new CommandError("ADAPTER_EXITED", `Adapter for session ${this.name} has exited. Read events/output, then remove the session with terminate --apply.`, `codex-dap output --session ${this.name} --json`);
        if (resumeMethods.has(method) && !this.configured) {
            const stateRevision = this.stateRevision;
            const stopped = this.state === "stopped"
                ? this.events.findLast((event) => event.event === "stopped")
                : undefined;
            const before = stopped ? stopped.codexDapCursor - 1 : this.cursor;
            if (this.client.capabilities?.supportsConfigurationDoneRequest)
                await this.client.sendRequest("configurationDone", {}, undefined, timeout);
            await this.finishStart?.();
            await this.childStarting;
            this.configured = true;
            if (this.client.capabilities?.supportsConfigurationDoneRequest) {
                let entry = false;
                if (this.entryRequested) {
                    if (!this.events.some((event) => event.event === "stopped"))
                        await this.recent(0, ["stopped", "exited", "terminated"], 5);
                    const stop = this.events.findLast((event) => event.event === "stopped");
                    if (!stop)
                        throw new CommandError("DAP_STARTUP_FAILED", `Adapter did not report its requested entry stop. Last reported state: ${this.state}. Inspect events/output before retrying.`, `codex-dap events --session ${this.name} --after ${before} --event stopped exited terminated --wait 10 --json`);
                    entry = stop.body?.reason === "entry";
                    if (!entry &&
                        this.mode === "launch" &&
                        this.adapter.name === "lldb-dap" &&
                        stop.body?.reason === "exception" &&
                        stop.body.description === "signal SIGSTOP" &&
                        stop.body.threadId !== undefined &&
                        !stop.body.hitBreakpointIds?.length) {
                        // System loaders can report the requested entry as a SIGSTOP exception.
                        const revision = this.stateRevision;
                        const { stackFrames } = await this.send("stackTrace", { threadId: stop.body.threadId, startFrame: 0, levels: 1 }, timeout);
                        entry =
                            revision === this.stateRevision &&
                                stackFrames?.[0]?.name === "_dyld_start" &&
                                stackFrames[0].source?.path === "/usr/lib/dyld`_dyld_start";
                        if (!entry &&
                            revision === this.stateRevision &&
                            stackFrames?.[0]?.line === 0 &&
                            !stackFrames[0].source?.path) {
                            try {
                                const { modules } = await this.send("modules", {}, timeout);
                                entry =
                                    revision === this.stateRevision &&
                                        Array.isArray(modules) &&
                                        elfLoaderEntry(stackFrames[0], modules);
                            }
                            catch {
                                /* Preserve unrecognized or unsupported initial signals. */
                            }
                        }
                    }
                }
                if (!entry) {
                    if (!stopped &&
                        this.stateRevision === stateRevision &&
                        this.state === "starting")
                        this.state = "running";
                    return {
                        method,
                        body: {},
                        afterCursor: before,
                        configurationDone: true,
                        requestSent: false,
                        ...(this.followChildren ? { followChildren: true } : {}),
                    };
                }
            }
        }
        const control = resumeMethods.has(method) || method === "pause";
        if ((control || method === "stackTrace") && args.threadId === undefined) {
            const stop = this.events.findLast((event) => event.event === "stopped");
            args = { ...args, threadId: stop?.body?.threadId };
            if (args.threadId === undefined &&
                method === "pause" &&
                ["lldb-dap", "gdb"].includes(this.adapter.name))
                args.threadId = 0;
            if (args.threadId === undefined)
                args.threadId = (await this.send("threads", {}, timeout)).threads?.[0]?.id;
            if (args.threadId === undefined)
                throw new Error("No thread is available for this request");
        }
        const before = this.cursor, stateRevision = this.stateRevision;
        const body = await this.send(method, args, timeout);
        if (resumeMethods.has(method) &&
            this.stateRevision === stateRevision &&
            ["starting", "stopped"].includes(this.state))
            this.state = "running";
        return {
            method,
            body,
            ...(method === "stackTrace" ? { threadId: args.threadId } : {}),
            ...(control ? { afterCursor: before } : {}),
            ...(control && this.followChildren ? { followChildren: true } : {}),
        };
    }
    throwIfCancelled() {
        if (this.cancelled)
            throw new Error(`Session ${this.name} startup was cancelled`);
    }
    close(terminateTarget = true) {
        this.cancelled = true;
        return (this.closing ??= (async () => {
            for (const child of [...this.children])
                await this.broker.call("terminate", { session: child.name });
            try {
                await this.send(terminateTarget ? "terminate" : "disconnect", terminateTarget ? {} : { terminateDebuggee: false }, 2000);
            }
            catch {
                try {
                    await this.send("disconnect", { terminateDebuggee: terminateTarget }, 2000);
                }
                catch { }
            }
            try {
                // Keep LLDB alive until it has reaped its attached terminal target.
                await Promise.all([...this.terminals.values()].map((terminal) => terminal.close()));
                await this.startingChild?.dispose();
                await this.child?.dispose();
                await this.client?.dispose();
                await this.childStarting?.catch(() => { });
            }
            finally {
                try {
                    await Promise.all([...this.terminals.values()].map((terminal) => terminal.close()));
                }
                finally {
                    try {
                        this.job?.kill();
                        await this.job?.exited;
                    }
                    finally {
                        if (this.launcher)
                            rmSync(this.launcher.directory, { recursive: true, force: true });
                        await this.tunnel?.close();
                    }
                }
            }
        })());
    }
}
export class Broker {
    root;
    sessions = new Map();
    starting = new Map();
    closing;
    nextChild = 0;
    workflows;
    constructor(root) {
        this.root = root;
        this.workflows = new Workflows(this);
    }
    async openChild(parent, args, source) {
        if (this.closing || parent.cancelled)
            throw new Error("Parent session is closing");
        let name;
        do {
            const suffix = `.${++this.nextChild}`;
            name = parent.name.slice(0, 64 - suffix.length) + suffix;
        } while (this.sessions.has(name) || this.starting.has(name));
        const config = { ...args.configuration };
        const child = new Session(name, parent.adapter, args.request, typeof config.cwd === "string"
            ? resolve(parent.cwd, config.cwd)
            : parent.cwd, config.program || null, this);
        child.parent = parent;
        child.followChildren = true;
        child.terminalMode = parent.terminalMode;
        child.dimensions = parent.dimensions;
        parent.children.add(child);
        this.starting.set(name, child);
        try {
            const endpoint = parent.adapter.name === "debugpy"
                ? config.connect
                : parent.adapter.name === "frida" && config.__fridaPort !== undefined
                    ? { host: "127.0.0.1", port: config.__fridaPort }
                    : undefined;
            if (endpoint &&
                (!Number.isInteger(endpoint.port) ||
                    endpoint.port < 1 ||
                    endpoint.port > 65535 ||
                    (endpoint.host !== undefined && typeof endpoint.host !== "string")))
                throw new CommandError("INVALID_ARGUMENT", "Child debugger connect requires a valid host and port");
            child.client =
                endpoint || source.port
                    ? await DapClient.connect({
                        adapter: child.adapter,
                        cwd: child.cwd,
                        host: endpoint?.host || "127.0.0.1",
                        port: endpoint?.port || source.port,
                    })
                    : await DapClient.spawn({ adapter: child.adapter, cwd: child.cwd });
            child.throwIfCancelled();
            child.wire(child.client);
            await child.initialize(child.client);
            child.throwIfCancelled();
            const started = await child.begin(child.client, args.request, config);
            let revision = -1;
            const inherit = async () => {
                do {
                    revision = parent.breakpointRevision;
                    for (const [method, parameters] of parent.breakpoints.values())
                        if (portableBreakpoints.has(method))
                            await child.send(method, parameters, 30000);
                    child.throwIfCancelled();
                } while (revision !== parent.breakpointRevision);
            };
            await inherit();
            if (child.client.capabilities?.supportsConfigurationDoneRequest)
                await child.client.sendRequest("configurationDone", {});
            await started.complete();
            await child.childStarting;
            if (revision !== parent.breakpointRevision)
                await inherit();
            child.throwIfCancelled();
            child.configured = true;
            this.sessions.set(name, child);
            child.published = true;
            child.notifyParents("childStarted", {
                name: config.name,
                state: child.state,
            });
            if (["stopped", "exited", "terminated"].includes(child.state))
                child.notifyParents(`child${child.state[0].toUpperCase()}${child.state.slice(1)}`, child.latestStateEvent?.body);
            return {};
        }
        catch (error) {
            await child.close();
            parent.children.delete(child);
            child.notifyParents("childError", {
                message: error instanceof Error ? error.message : String(error),
            });
            throw error;
        }
        finally {
            this.starting.delete(name);
            child.startupDone.resolve();
        }
    }
    get(name) {
        if (!/^[a-zA-Z0-9._-]{1,64}$/.test(name))
            throw new Error("Session names use letters, numbers, dot, underscore or dash (1–64 characters)");
        const session = this.sessions.get(name);
        if (session?.cancelled)
            throw new Error(`Session ${name} is closing`);
        if (!session)
            throw new CommandError("SESSION_NOT_FOUND", `No session ${name}. Available: ${[...this.sessions.keys()].join(", ") || "none"}. Launch or attach first.`, "codex-dap doctor --json");
        return session;
    }
    async start(mode, args) {
        if (this.closing)
            throw new Error("Broker is shutting down");
        const timeout = milliseconds(args.timeout);
        if (args.terminal !== undefined && !["pipe", "pty"].includes(args.terminal))
            throw new CommandError("INVALID_ARGUMENT", "--terminal must be pipe or pty");
        if (args.followChildren !== undefined &&
            typeof args.followChildren !== "boolean")
            throw new CommandError("INVALID_ARGUMENT", "followChildren must be a boolean");
        for (const key of ["columns", "rows"])
            if (args[key] !== undefined &&
                (!args.terminal ||
                    !Number.isSafeInteger(args[key]) ||
                    args[key] < 1 ||
                    args[key] > 1000))
                throw new CommandError("INVALID_ARGUMENT", "Terminal dimensions need --terminal and integer values between 1 and 1000");
        if (args.terminal === "pty" && !terminalModule())
            throw new CommandError("PTY_UNAVAILABLE", "The optional PTY backend is missing", "codex-dap setup terminal --json");
        if (mode === "launch" && !args.test) {
            if ((args.program === undefined) === (args.module === undefined))
                throw new CommandError("INVALID_ARGUMENT", "Choose exactly one launch program or module");
            const value = args.module ?? args.program;
            if (typeof value !== "string" || !value.trim())
                throw new CommandError("INVALID_ARGUMENT", "Launch program or module must be a non-empty string");
        }
        if (args.programArgs !== undefined &&
            (!Array.isArray(args.programArgs) ||
                args.programArgs.some((value) => typeof value !== "string")))
            throw new Error("Program arguments must be strings");
        for (const field of ["launchArguments", "attachArguments"])
            if (args[field] !== undefined &&
                (!args[field] ||
                    typeof args[field] !== "object" ||
                    Array.isArray(args[field])))
                throw new Error(`${field} must be an object`);
        const name = args.session || "default";
        if (typeof name !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(name))
            throw new Error("Invalid session name");
        if (this.sessions.has(name) || this.starting.has(name))
            throw new CommandError("SESSION_EXISTS", `Session ${name} already exists. Remove it with codex-dap terminate --session ${name} --apply.`, `codex-dap terminate --session ${name} --apply --json`);
        const port = args.port;
        if (port !== undefined &&
            (!Number.isInteger(port) || port < 1 || port > 65535))
            throw new Error("--port must be an integer between 1 and 65535");
        let cwd = resolve(expand(args.cwd || this.root));
        const configs = loadConfig(this.root);
        let adapterName = args.adapter;
        if (!adapterName && args.test)
            adapterName = {
                pytest: "debugpy",
                cargo: "lldb-dap",
                vitest: "js-debug",
            }[args.test.runner];
        if (!adapterName && mode === "launch" && args.module)
            adapterName = "debugpy";
        if (!adapterName && mode === "attach" && port !== undefined)
            adapterName = "debugpy";
        if (!adapterName) {
            const choices = Object.entries(configs)
                .filter(([, config]) => mode === "attach" ||
                config.fileTypes?.includes(extname(args.program).toLowerCase()))
                .map(([name, config]) => resolveAdapter(name, config, this.root))
                .filter(Boolean);
            if (mode === "attach" && choices.length !== 1)
                throw new CommandError("ADAPTER_REQUIRED", "Select an installed adapter with --adapter (see codex-dap doctor)", "codex-dap doctor --json");
            adapterName = choices[0]?.name;
        }
        if (!adapterName || !configs[adapterName])
            throw new CommandError("ADAPTER_REQUIRED", "No matching adapter. Pass --adapter with a name from codex-dap doctor; native executable paths do not identify a source language.", "codex-dap doctor --json");
        const direct = mode === "attach" &&
            (adapterName === "debugpy" || args.directDap === true) &&
            port !== undefined;
        const adapter = direct
            ? { ...configs[adapterName], name: adapterName, resolvedCommand: "" }
            : resolveAdapter(adapterName, configs[adapterName], this.root);
        if (!adapter)
            throw new Error(`Adapter ${adapterName} is unavailable. Run codex-dap setup <language> for installation guidance.`);
        let program = mode === "launch" && args.program !== undefined
            ? resolve(cwd, expand(args.program))
            : null;
        if (program &&
            (!existsSync(program) ||
                (statSync(program).isDirectory() && !adapter.acceptsDirectoryProgram)))
            throw new Error(`Invalid launch target: ${program}`);
        const parameters = {
            ...(mode === "launch" ? adapter.launchDefaults : adapter.attachDefaults),
            ...(mode === "launch" || args.test
                ? args.launchArguments
                : args.attachArguments),
            request: mode,
        };
        if (program) {
            parameters.program = program;
            delete parameters.module;
        }
        if (mode === "launch") {
            if (args.module !== undefined) {
                parameters.module = args.module;
                delete parameters.program;
            }
            parameters.cwd ??= cwd;
            if (args.programArgs !== undefined)
                parameters.args = args.programArgs;
        }
        const nodeAttach = mode === "attach" && adapter.name === "js-debug" && !direct;
        if (args.pid !== undefined && !nodeAttach)
            parameters[["lldb-dap", "gdb"].includes(adapter.name) ? "pid" : "processId"] = args.pid;
        if (port !== undefined) {
            if (nodeAttach) {
                parameters.port = port;
                parameters.address = args.host || "127.0.0.1";
            }
            else
                parameters.connect ??= { host: args.host || "127.0.0.1", port };
        }
        const session = new Session(name, adapter, mode, cwd, program, this);
        session.launchSpec = {
            operation: args.test ? "test" : mode,
            args: structuredClone(args),
        };
        session.followChildren =
            !!args.followChildren ||
                parameters.subProcess === true ||
                parameters.autoAttachChildProcesses === true;
        session.terminalMode =
            args.terminal ??
                (appleLldb(adapter.resolvedCommand) ? "pipe" : undefined);
        session.dimensions = { columns: args.columns, rows: args.rows };
        if (adapter.name === "debugpy")
            parameters.subProcess = session.followChildren;
        if (adapter.name === "js-debug")
            parameters.autoAttachChildProcesses = session.followChildren;
        if (adapter.name === "frida")
            parameters.followChildren = session.followChildren;
        if (session.terminalMode) {
            if (["debugpy", "js-debug"].includes(adapter.name))
                parameters.console = "integratedTerminal";
            if (adapter.name === "lldb-dap")
                parameters.runInTerminal = true;
        }
        session.module = args.module;
        this.starting.set(name, session);
        try {
            if (args.test) {
                const target = await prepareTest(args.test, cwd, adapter, timeout, {
                    check: () => session.throwIfCancelled(),
                    process: (job, kind) => {
                        session.job = job;
                        if (kind === "vitest") {
                            session.testRunner = job;
                            job.exited.then((code) => {
                                if (!session.cancelled) {
                                    session.exitCode = typeof code === "number" ? code : null;
                                    session.record({
                                        seq: 0,
                                        type: "event",
                                        event: "testRunnerExited",
                                        body: { exitCode: session.exitCode },
                                    });
                                }
                            });
                        }
                    },
                    output: (category, output) => session.record({
                        seq: 0,
                        type: "event",
                        event: "output",
                        body: { category, output, source: "test-runner" },
                    }),
                }, args.launchArguments);
                session.throwIfCancelled();
                cwd = target.cwd || cwd;
                session.cwd = cwd;
                program = target.program || null;
                session.program = program;
                session.module = target.module;
                session.test = target.test;
                if (program) {
                    parameters.program = program;
                    delete parameters.module;
                }
                if (target.module) {
                    parameters.module = target.module;
                    delete parameters.program;
                }
                if (mode === "launch") {
                    parameters.cwd = args.launchArguments?.cwd || cwd;
                    parameters.args = target.programArgs;
                }
                if (target.attachArguments)
                    Object.assign(parameters, target.attachArguments);
                if (program && (!existsSync(program) || !statSync(program).isFile()))
                    throw new CommandError("INVALID_ARGUMENT", `Invalid test executable: ${program}`);
            }
            if (nodeAttach &&
                !((Number.isInteger(parameters.port) &&
                    parameters.port >= 1 &&
                    parameters.port <= 65535) ||
                    (typeof parameters.websocketAddress === "string" &&
                        parameters.websocketAddress.trim())))
                throw new CommandError("INSPECTOR_ENDPOINT_REQUIRED", "js-debug needs the Node inspector port or WebSocket URL. Use --port PORT from the target's Debugger listening URL, or --attach-json with websocketAddress. PID-only discovery requires the VS Code extension.", "codex-dap attach --help");
            session.client = direct
                ? await DapClient.connect({
                    adapter,
                    cwd,
                    host: args.host || "127.0.0.1",
                    port,
                })
                : await DapClient.spawn({ adapter, cwd });
            session.throwIfCancelled();
            session.wire(session.client);
            await session.initialize(session.client);
            session.throwIfCancelled();
            session.entryRequested =
                parameters.stopOnEntry === true ||
                    parameters.stopAtBeginningOfMainSubprogram === true;
            const started = await session.begin(session.client, mode, parameters, timeout);
            session.throwIfCancelled();
            session.finishStart = started.complete;
            this.sessions.set(name, session);
            session.published = true;
            this.workflows.stopped(session);
            return session.summary();
        }
        catch (error) {
            await session.close(mode === "launch" || !!args.test);
            throw error;
        }
        finally {
            this.starting.delete(name);
            session.startupDone.resolve();
        }
    }
    async call(operation, args = {}) {
        if (operation === "ping")
            return { ok: true, version };
        if (workflowOperations.has(operation))
            return this.workflows.call(operation, args);
        if (operation === "test") {
            if (!args.test ||
                !["pytest", "cargo", "vitest"].includes(args.test.runner))
                throw new CommandError("INVALID_ARGUMENT", "Choose a test runner: pytest, cargo, vitest");
            return this.start(args.test.runner === "vitest" ? "attach" : "launch", args);
        }
        if (operation === "launch" || operation === "attach")
            return this.start(operation, args);
        if (operation === "sessions")
            return [...this.sessions.values()].map((session) => session.summary());
        if (operation === "shutdown") {
            return (this.closing ??= (async () => {
                for (const name of new Set([
                    ...this.sessions.keys(),
                    ...this.starting.keys(),
                ]))
                    await this.call("terminate", { session: name });
                this.workflows.close();
                return { ok: true };
            })());
        }
        if (operation === "terminate") {
            const name = args.session || "default", session = this.sessions.get(name) || this.starting.get(name);
            if (!session)
                return { terminated: false, session: name };
            if (session.cancelled) {
                await session.closing;
                await session.startupDone.promise;
                return { terminated: false, session: name };
            }
            session.cancelled = true;
            try {
                await session.close(args.terminateDebuggee !== false);
                await session.startupDone.promise;
            }
            finally {
                this.sessions.delete(name);
                session.parent?.children.delete(session);
            }
            return { terminated: true, session: name };
        }
        const session = this.get(args.session || "default");
        if (operation === "terminal") {
            let owner = session;
            while (!owner.terminals.size && owner.parent)
                owner = owner.parent;
            return [...owner.terminals.values()].map((terminal) => ({
                ...terminal.summary(),
                session: owner.name,
            }));
        }
        if (operation === "input") {
            if (typeof args.newline !== "boolean" ||
                typeof args.eof !== "boolean" ||
                (args.text === undefined && !args.eof))
                throw new CommandError("INVALID_ARGUMENT", "Input requires text or EOF and boolean newline/eof flags");
            return session
                .terminal(args.terminalId)
                .input(args.text, args.newline, args.eof);
        }
        if (operation === "resize")
            return session.terminal(args.terminalId).resize(args.columns, args.rows);
        if (operation === "watches")
            return [...session.dataWatches.values()];
        if (operation === "watch" || operation === "unwatch")
            return session.exclusive(() => operation === "watch"
                ? session.watch(args, milliseconds(args.timeout))
                : session.unwatch(args, milliseconds(args.timeout)));
        if (operation === "snapshot" || operation === "run-to")
            return session.exclusive(() => operation === "snapshot"
                ? session.snapshot(args, milliseconds(args.timeout))
                : session.runTo(args, milliseconds(args.timeout)));
        if (operation === "events")
            return session.recent(args.after, args.event, args.wait);
        if (operation === "output")
            return session.events
                .filter((event) => event.event === "output" && event.body?.category !== "telemetry")
                .slice(-Math.max(1, Math.min(300, args.limit || 100)))
                .map((event) => event.body);
        if (operation === "request") {
            if (typeof args.method !== "string" || !args.method.trim())
                throw new Error("DAP method must be a non-empty string");
            if (!args.arguments ||
                typeof args.arguments !== "object" ||
                Array.isArray(args.arguments))
                throw new Error("DAP arguments must be an object");
            return session.request(args.method, args.arguments, milliseconds(args.timeout));
        }
        throw new Error(`Unknown operation ${operation}`);
    }
}
