import { writeFileSync, readFileSync, statSync, realpathSync } from "node:fs";
import { resolve, relative, isAbsolute } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { WorkflowStore, readJson, redact, Recording, queryRecording, safeName, } from "./workflow-store.js";
import { bounded, capture, diffSnapshots, threadStacks, exceptionReport, } from "./inspection.js";
import { remoteTransport, sourceMapping, verifyRemote } from "./remote.js";
import { CommandError, errorDetails } from "./errors.js";
export const workflowOperations = new Set([
    "snapshot-save",
    "snapshot-diff",
    "snapshot-list",
    "snapshot-forget",
    "exception-filters",
    "catch",
    "exception",
    "threads-snapshot",
    "profile",
    "restart",
    "reconnect",
    "record",
    "remote-attach",
    "remote-check",
    "workflow-cleanup",
]);
const portable = new Set([
    "setBreakpoints",
    "setFunctionBreakpoints",
    "setExceptionBreakpoints",
]);
function sourceEvidence(root, files) {
    const hashes = [];
    for (const file of [...new Set(files)].slice(0, 20)) {
        try {
            const path = realpathSync(file), fromRoot = relative(realpathSync(root), path);
            if (fromRoot.startsWith("..") ||
                isAbsolute(fromRoot) ||
                statSync(path).size > 16 * 1024 * 1024)
                continue;
            hashes.push({
                path: fromRoot,
                sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
            });
        }
        catch { }
    }
    let revision;
    try {
        revision = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
            encoding: "utf8",
            timeout: 1000,
            stdio: ["ignore", "pipe", "ignore"],
        }).trim();
    }
    catch { }
    return { revision, hashes };
}
export class Workflows {
    host;
    store;
    recordings = new Map();
    constructor(host) {
        this.host = host;
        this.store = new WorkflowStore(host.root);
    }
    log(session, kind, data) {
        this.recordings.get(session)?.add(kind, data);
    }
    close() {
        for (const recording of this.recordings.values())
            recording.stop("broker-shutdown");
    }
    stopped(session) {
        if (!session.published || session.state !== "stopped" || session.cancelled)
            return;
        const revision = session.stateRevision;
        if (!session.pendingWatches?.length &&
            !(session.autoException &&
                session.latestStateEvent?.body?.reason === "exception"))
            return;
        void session.exclusive(async () => {
            if (session.cancelled ||
                session.state !== "stopped" ||
                session.stateRevision !== revision)
                return;
            const entry = session.latestStateEvent?.body?.reason === "entry";
            const pending = entry ? [] : session.pendingWatches || [];
            if (!entry)
                session.pendingWatches = [];
            for (const watch of pending) {
                try {
                    await session.watch(watch, 5000);
                    session.watchRestoreErrors = session.watchRestoreErrors.filter((item) => item.name !== watch.name);
                }
                catch (error) {
                    const detail = errorDetails(error), attempts = (watch.restoreAttempts || 0) + 1;
                    if ([
                        "DATA_BREAKPOINT_UNAVAILABLE",
                        "SNAPSHOT_CHANGED",
                        "NOT_STOPPED",
                    ].includes(detail.code) &&
                        attempts < 5)
                        session.pendingWatches.push({
                            ...watch,
                            restoreAttempts: attempts,
                        });
                    session.watchRestoreErrors = session.watchRestoreErrors.filter((item) => item.name !== watch.name);
                    session.watchRestoreErrors.push({
                        name: watch.name,
                        attempts,
                        pending: attempts < 5 &&
                            session.pendingWatches.some((item) => item.name === watch.name),
                        error: detail,
                    });
                }
            }
            if (session.autoException &&
                session.latestStateEvent?.body?.reason === "exception") {
                try {
                    const report = await exceptionReport(session, 10000);
                    session.lastException = { revision, ...report };
                    this.log(session.name, "exception", session.lastException);
                }
                catch (error) {
                    session.lastException = { revision, error: errorDetails(error) };
                }
            }
        });
    }
    savedSession(session) {
        if (!session.launchSpec)
            throw new Error("Session has no reusable launch specification");
        const spec = structuredClone(session.launchSpec);
        delete spec.args.owner;
        return {
            ...spec,
            breakpoints: [...session.breakpoints.values()].filter(([method]) => portable.has(method)),
            watches: [...session.dataWatches.values()]
                .filter((watch) => watch.replay)
                .map((watch) => watch.replay),
            skippedWatches: [...session.dataWatches.values()]
                .filter((watch) => !watch.replay)
                .map((watch) => ({
                id: watch.id,
                reason: "Process-local address or frame reference needs a new watch",
            })),
            autoException: !!session.autoException,
        };
    }
    async launchSaved(profile, args) {
        if (!["launch", "attach", "test", "remote-attach"].includes(profile.operation) ||
            !profile.args ||
            typeof profile.args !== "object")
            throw new Error("Invalid saved profile");
        const sessionName = args.session || "default";
        const spec = {
            ...profile.args,
            owner: args.owner,
            session: sessionName,
            timeout: args.timeout ?? profile.args.timeout,
        };
        for (const key of ["pid", "port"])
            if (args[key] !== undefined)
                spec[key] = args[key];
        let owned;
        try {
            await this.host.call(profile.operation, spec);
            const session = (owned = this.host.get(sessionName));
            for (const [method, parameters] of profile.breakpoints || []) {
                if (!portable.has(method))
                    continue;
                await session.request(method, parameters, 10000);
            }
            session.autoException = !!profile.autoException;
            session.pendingWatches = structuredClone(profile.watches || []);
            this.stopped(session);
            return {
                ...session.summary(),
                restoredBreakpoints: profile.breakpoints?.length || 0,
                pendingWatches: session.pendingWatches.length,
                skippedWatches: profile.skippedWatches || [],
            };
        }
        catch (error) {
            if (owned && this.host.sessions.get(sessionName) === owned)
                await this.host.call("terminate", {
                    session: sessionName,
                    terminateDebuggee: profile.operation === "launch" || profile.operation === "test",
                });
            if (!owned && errorDetails(error).code === "SESSION_EXISTS")
                throw new CommandError("SESSION_EXISTS", `Session ${sessionName} already exists. Choose an unused --session name for the new run.`, "codex-dap sessions --fields name,state");
            throw error;
        }
    }
    async call(operation, args) {
        const name = args.session || "default", timeout = bounded(args.timeout, 30, 1, 300) * 1000;
        if (operation === "workflow-cleanup") {
            if (typeof args.owner !== "string" || !args.owner)
                throw new Error("Cleanup requires an owner ID");
            const cleaned = [];
            for (const [name, session] of this.host.sessions)
                if (session.launchSpec?.args.owner === args.owner) {
                    await this.host.call("terminate", {
                        session: name,
                        terminateDebuggee: session.mode === "launch",
                    });
                    cleaned.push(name);
                }
            for (const recording of this.recordings.values())
                if (recording.owner === args.owner)
                    recording.stop("workflow-cleanup");
            return { cleaned };
        }
        if (operation === "snapshot-list")
            return this.store.list("snapshots");
        if (operation === "snapshot-forget")
            return this.store.remove("snapshots", args.name);
        if (operation === "snapshot-diff" && args.against)
            return diffSnapshots(this.store.load("snapshots", args.name), this.store.load("snapshots", args.against), args.ignore);
        if (operation === "record") {
            if (args.action === "query" || args.action === "export") {
                const file = resolve(args.file || this.store.path("recordings", args.name, ".jsonl"));
                if (args.action === "query")
                    return queryRecording(file, args);
                if (!args.output)
                    throw new Error("record export needs --output");
                const all = [];
                let after = 0;
                while (true) {
                    const page = queryRecording(file, { after, limit: 5000 });
                    all.push(...page.entries);
                    if (page.entries.length < 5000)
                        break;
                    after = page.next;
                }
                writeFileSync(resolve(args.output), JSON.stringify({ format: "codex-dap-recording", entries: all }), { flag: "wx", mode: 0o600 });
                return { file: resolve(args.output), entries: all.length };
            }
            if (args.action === "status")
                return this.recordings.get(name)?.status() || { active: false };
            if (args.action === "stop")
                return this.recordings.get(name)?.stop() || { active: false };
            if (args.action !== "start")
                throw new Error("record: choose start, stop, status, query or export");
            if (this.recordings.get(name)?.fd !== undefined)
                throw new Error("Session is already being recorded");
            const session = this.host.get(name), file = this.store.path("recordings", args.name || `${Date.now()}-${name}`, ".jsonl");
            const recording = new Recording(file, bounded(args.maxBytes, 16 * 1024 * 1024, 4096, 64 * 1024 * 1024), {
                workspace: this.host.root,
                owner: args.owner,
                session: session.summary(),
                source: sourceEvidence(this.host.root, [session.program].filter(Boolean)),
            });
            this.recordings.set(name, recording);
            for (const event of session.events)
                recording.add("event", event);
            return recording.status();
        }
        if (operation === "profile") {
            if (args.action === "list")
                return this.store.list("profiles");
            if (args.action === "show")
                return args.raw
                    ? this.store.load("profiles", args.name)
                    : redact(this.store.load("profiles", args.name));
            if (args.action === "remove")
                return this.store.remove("profiles", args.name);
            if (args.action === "save") {
                this.store.save("profiles", args.name, this.savedSession(this.host.get(name)), !!args.replace);
                return { saved: args.name };
            }
            if (args.action === "run")
                return this.launchSaved(this.store.load("profiles", args.name), args);
            if (args.action === "import")
                return this.importProfiles(args);
            throw new Error("profile: choose save, show, list, remove, run or import");
        }
        if (operation === "remote-attach" || operation === "remote-check") {
            if (!["dap", "inspector"].includes(args.protocol || "dap"))
                throw new Error("Remote protocol must be dap or inspector");
            const transport = await remoteTransport(args, timeout);
            let owned = false;
            try {
                const verification = args.localFile || args.remoteFile
                    ? await verifyRemote(transport, args)
                    : undefined;
                if (operation === "remote-check") {
                    if (!verification)
                        throw new Error("remote-check requires --local-file and --remote-file");
                    return verification;
                }
                if (verification && !verification.matches)
                    throw new CommandError("SOURCE_MISMATCH", "Local and remote source SHA-256 digests differ", undefined, verification);
                const adapter = args.adapter ||
                    ((args.protocol || "dap") === "dap" ? "debugpy" : "js-debug");
                const result = await this.host.call("attach", {
                    ...args,
                    adapter,
                    host: transport.host,
                    port: transport.port,
                    directDap: (args.protocol || "dap") === "dap",
                    attachArguments: {
                        ...sourceMapping(adapter, args),
                        ...args.attachArguments,
                    },
                });
                const session = this.host.get(name);
                session.remote = {
                    target: transport.target,
                    protocol: args.protocol || "dap",
                    verification,
                };
                session.tunnel = transport;
                session.launchSpec = {
                    operation: "remote-attach",
                    args: structuredClone(args),
                };
                owned = true;
                return { ...result, remote: session.remote };
            }
            finally {
                if (!owned)
                    await transport.close();
            }
        }
        const session = this.host.get(name);
        if (operation === "restart" || operation === "reconnect") {
            if (operation === "reconnect" && session.mode !== "attach")
                throw new Error("reconnect requires an attach session; use restart for launch sessions");
            const profile = this.savedSession(session);
            await this.host.call("terminate", {
                session: name,
                terminateDebuggee: session.mode === "launch",
            });
            return this.launchSaved(profile, args);
        }
        if (operation === "exception-filters")
            return {
                filters: session.client.capabilities.exceptionBreakpointFilters || [],
                supportsExceptionInfo: !!session.client.capabilities.supportsExceptionInfoRequest,
            };
        if (operation === "catch") {
            const filters = args.filters;
            if (!Array.isArray(filters) ||
                filters.some((filter) => typeof filter !== "string"))
                throw new Error("catch requires a JSON array of filter IDs");
            const known = session.client.capabilities.exceptionBreakpointFilters || [];
            if (filters.some((filter) => !known.some((entry) => entry.filter === filter)))
                throw new Error("Unknown exception filter; inspect exception-filters first");
            const result = await session.request("setExceptionBreakpoints", { ...args.options, filters }, timeout);
            session.autoException = !!args.auto;
            return { ...result, auto: session.autoException };
        }
        if (operation === "exception") {
            const report = session.state === "stopped" &&
                session.latestStateEvent?.body?.reason === "exception" &&
                session.lastException?.revision === session.stateRevision
                ? session.lastException
                : await session.exclusive(() => exceptionReport(session, timeout));
            this.log(name, "exception", report);
            return report;
        }
        if (operation === "threads-snapshot")
            return session.exclusive(() => threadStacks(session, args, timeout));
        if (operation === "snapshot-save" || operation === "snapshot-diff") {
            const snapshot = await session.exclusive(() => capture(session, args, timeout));
            snapshot.source = sourceEvidence(this.host.root, snapshot.frames
                .map((frame) => frame.source?.path)
                .filter(Boolean));
            this.log(name, "snapshot", snapshot);
            if (operation === "snapshot-diff")
                return diffSnapshots(this.store.load("snapshots", args.name), snapshot, args.ignore);
            this.store.save("snapshots", args.name, snapshot, !!args.replace);
            return { saved: args.name, ...snapshot };
        }
        throw new Error(`Unknown workflow operation: ${operation}`);
    }
    importProfiles(args) {
        const input = readJson(resolve(args.file || resolve(this.host.root, ".vscode/launch.json")), true);
        if (!Array.isArray(input.configurations))
            throw new Error("launch.json needs configurations");
        const imports = [], errors = [];
        for (const config of input.configurations) {
            try {
                const adapter = {
                    python: "debugpy",
                    debugpy: "debugpy",
                    node: "js-debug",
                    "pwa-node": "js-debug",
                    lldb: "lldb-dap",
                    "lldb-dap": "lldb-dap",
                    frida: "frida",
                }[config.type];
                if (!adapter || !["launch", "attach"].includes(config.request))
                    throw new Error(`Unsupported launch type/request: ${config.type}/${config.request}`);
                const substitute = (value) => {
                    if (typeof value === "string")
                        return value.replace(/\$\{([^}]+)\}/g, (_, key) => {
                            if (key === "workspaceFolder")
                                return this.host.root;
                            if (key === "file" && args.sourceFile)
                                return resolve(args.sourceFile);
                            if (key.startsWith("env:") &&
                                process.env[key.slice(4)] !== undefined)
                                return process.env[key.slice(4)];
                            throw new Error(`Unresolved VS Code substitution: ${key}`);
                        });
                    if (Array.isArray(value))
                        return value.map(substitute);
                    if (value && typeof value === "object")
                        return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, substitute(v)]));
                    return value;
                };
                const { type, request, name, preLaunchTask, postDebugTask, ...parameters } = substitute(config);
                if (preLaunchTask || postDebugTask)
                    throw new Error("VS Code tasks must be run separately before importing this configuration");
                const savedName = safeName(args.name ||
                    String(name)
                        .replace(/[^\w.-]/g, "-")
                        .replace(/^[^a-zA-Z0-9]+/, "")
                        .slice(0, 64));
                const spec = {
                    adapter,
                    cwd: parameters.cwd || this.host.root,
                    ...(request === "launch"
                        ? {
                            program: parameters.program,
                            module: parameters.module,
                            programArgs: parameters.args,
                            launchArguments: parameters,
                        }
                        : {
                            port: parameters.port,
                            pid: parameters.processId,
                            host: parameters.host,
                            attachArguments: parameters,
                        }),
                };
                if (parameters.program && parameters.module)
                    throw new Error("Choose program or module");
                imports.push({
                    name: savedName,
                    profile: {
                        operation: request,
                        args: spec,
                        breakpoints: [],
                        watches: [],
                    },
                });
            }
            catch (error) {
                errors.push({ name: config.name, error: errorDetails(error) });
            }
        }
        const seen = new Set();
        for (const item of imports) {
            if (seen.has(item.name) ||
                (!args.replace && this.store.list("profiles").includes(item.name)))
                errors.push({
                    name: item.name,
                    error: {
                        code: "PROFILE_EXISTS",
                        message: "Profile name is duplicated or already exists; choose a distinct name or --replace",
                    },
                });
            seen.add(item.name);
        }
        if (args.apply && errors.length)
            throw new CommandError("PROFILE_IMPORT_FAILED", "Profile import failed validation", undefined, {
                profiles: imports.map((item) => ({
                    name: item.name,
                    profile: redact(item.profile),
                })),
                errors,
            });
        if (args.apply)
            for (const item of imports)
                this.store.save("profiles", item.name, item.profile, !!args.replace);
        return {
            applied: !!args.apply,
            profiles: imports.map((item) => ({
                name: item.name,
                profile: redact(item.profile),
            })),
            errors,
        };
    }
}
