import { openSync, closeSync, writeSync } from "node:fs";
import { isAbsolute } from "node:path";
function integer(value, fallback, min, max) {
    const n = value === undefined ? fallback : value;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < min || n > max)
        throw new Error(`Expected an integer between ${min} and ${max}`);
    return n;
}
function name(value) {
    if (typeof value !== "string" || !/^[\w.-]{1,64}$/.test(value))
        throw new Error("Name must use 1..64 letters, digits, dot, dash or underscore");
    return value;
}
export class FridaTools {
    session;
    agent;
    output;
    traces = new Map();
    scripts = new Map();
    snapshots = new Map();
    nextTrace = 0;
    closed = false;
    constructor(session, agent, output) {
        this.session = session;
        this.agent = agent;
        this.output = output;
    }
    traceMessage(payload) {
        const trace = this.traces.get(payload.id);
        if (!trace)
            return;
        if (payload.summary &&
            typeof payload.summary === "object" &&
            !Array.isArray(payload.summary))
            trace.summary = payload.summary;
        trace.active = payload.active === true;
        if (payload.record && typeof payload.record === "object") {
            trace.received++;
            trace.records.push(payload.record);
            if (trace.records.length > trace.limit)
                trace.records.shift();
            if (trace.fd !== undefined) {
                try {
                    const data = Buffer.from(JSON.stringify({
                        traceId: trace.id,
                        function: trace.name,
                        ...payload.record,
                    }) + "\n");
                    let offset = 0;
                    while (offset < data.length) {
                        const written = writeSync(trace.fd, data, offset, data.length - offset);
                        if (!written)
                            throw new Error("JSONL write made no progress");
                        offset += written;
                    }
                    trace.written++;
                }
                catch (error) {
                    trace.fileError = String(error);
                    this.closeTraceFile(trace);
                    this.output({
                        category: "stderr",
                        output: `Trace ${trace.id}: ${error}\n`,
                    });
                }
            }
        }
        if (!trace.active)
            this.closeTraceFile(trace);
    }
    closeTraceFile(trace) {
        if (trace.fd !== undefined) {
            const fd = trace.fd;
            delete trace.fd;
            try {
                closeSync(fd);
            }
            catch (error) {
                trace.fileError = String(error);
            }
        }
    }
    traceSummary(trace) {
        const { fd, records, ...summary } = trace;
        return {
            ...summary,
            retained: records.length,
            dropped: trace.received - records.length,
        };
    }
    wireScript(script, scriptName) {
        script.logHandler = (level, text) => this.output({
            category: ["error", "warning", "warn"].includes(level)
                ? "stderr"
                : "console",
            source: { name: "frida" },
            scriptName,
            level,
            output: text + "\n",
        });
        script.message.connect((message, data) => this.output({
            category: message.type === "error" ? "stderr" : "console",
            source: { name: "frida" },
            scriptName,
            output: (message.type === "error"
                ? String(message.stack || message.description)
                : typeof message.payload === "string"
                    ? message.payload
                    : JSON.stringify(message.payload)) + "\n",
            ...(message.type === "send" ? { data: message.payload } : {}),
            ...(data
                ? {
                    binary: {
                        encoding: "base64",
                        bytes: data.length,
                        data: data.toString("base64"),
                    },
                }
                : {}),
        }));
    }
    async close(dead = false) {
        this.closed = true;
        for (const trace of this.traces.values()) {
            trace.active = false;
            this.closeTraceFile(trace);
        }
        const errors = [];
        for (const [id, script] of this.scripts) {
            try {
                if (!dead)
                    await script.unload();
            }
            catch (error) {
                errors.push(error);
            }
            this.scripts.delete(id);
        }
        if (errors.length)
            throw new Error(errors.map(String).join("; "));
    }
    async read(reference, offset, count) {
        if (typeof reference !== "string" || !/^0x[0-9a-f]+$/i.test(reference))
            throw new Error("Memory address must be hexadecimal");
        const result = await this.agent.exports.readMemory(reference, integer(offset, 0, -0x7fffffff, 0x7fffffff), integer(count, 64, 0, 65536));
        if (!Array.isArray(result.bytes) ||
            result.bytes.some((n) => !Number.isInteger(n) || Number(n) < 0 || Number(n) > 255))
            throw new Error("Invalid memory bytes from Frida");
        return { address: result.address, bytes: Buffer.from(result.bytes) };
    }
    async dispatch(method, args) {
        if (method === "fridaTraces")
            return {
                traces: Array.from(this.traces.values(), (t) => this.traceSummary(t)),
            };
        if (method === "fridaTraceResults") {
            const trace = this.traces.get(args.id);
            if (!trace)
                throw new Error(`Unknown trace ${args.id}`);
            const limit = integer(args.limit, 20, 0, 1000);
            return {
                ...this.traceSummary(trace),
                records: limit ? trace.records.slice(-limit) : trace.records,
            };
        }
        if (![
            "fridaTrace",
            "fridaUntrace",
            "fridaScriptLoad",
            "fridaScripts",
            "fridaScriptUnload",
            "modules",
            "fridaSymbols",
            "readMemory",
            "writeMemory",
            "fridaMemorySearch",
            "fridaMemorySnapshot",
            "fridaMemoryDiff",
            "fridaMemoryForget",
            "dataBreakpointInfo",
            "setDataBreakpoints",
        ].includes(method))
            return undefined;
        if (this.closed &&
            !["fridaUntrace", "fridaScripts", "fridaMemoryForget"].includes(method))
            throw new Error("Frida target has exited; retained trace results remain available");
        if (method === "fridaTrace") {
            if (typeof args.name !== "string" || !args.name.trim())
                throw new Error("Trace requires a function name/address");
            const types = ["pointer", "i32", "u32", "utf8", "void"];
            if (args.capture !== undefined &&
                (!Array.isArray(args.capture) ||
                    args.capture.length > 16 ||
                    args.capture.some((t) => !types.includes(String(t)) || t === "void")))
                throw new Error("Capture types: pointer,i32,u32,utf8 (up to 16)");
            if (args.returnType !== undefined && !types.includes(args.returnType))
                throw new Error("Invalid returnType");
            if (args.condition !== undefined && typeof args.condition !== "string")
                throw new Error("Trace condition must be a string");
            const options = {
                ...args,
                id: `tr${++this.nextTrace}`,
                sample: integer(args.sample, 1, 1, 1000000),
                limit: integer(args.limit, 100, 1, 1000),
                durationMs: integer(args.durationMs, 0, 0, 3600000),
            };
            while (this.traces.size >= 32) {
                const old = Array.from(this.traces.values()).find((t) => !t.active);
                if (!old)
                    throw new Error("At most 32 active traces are allowed");
                this.traces.delete(old.id);
            }
            if (args.output !== undefined &&
                (typeof args.output !== "string" || !isAbsolute(args.output)))
                throw new Error("Trace output must be an absolute file path");
            const trace = {
                ...options,
                active: true,
                summary: { calls: 0, matched: 0 },
                received: 0,
                written: 0,
                records: [],
            };
            if (args.output)
                trace.fd = openSync(args.output, "wx", 0o600);
            this.traces.set(options.id, trace);
            try {
                await this.agent.exports.traceStart(options);
            }
            catch (error) {
                this.closeTraceFile(trace);
                this.traces.delete(options.id);
                throw error;
            }
            return this.traceSummary(trace);
        }
        if (method === "fridaUntrace") {
            const ids = args.all ? Array.from(this.traces.keys()) : [args.id];
            for (const id of ids) {
                const trace = this.traces.get(id);
                if (!trace)
                    throw new Error(`Unknown trace ${id}`);
                if (trace.active)
                    await this.agent.exports.traceStop(id);
                trace.active = false;
                this.closeTraceFile(trace);
            }
            return { stopped: ids };
        }
        if (method === "fridaScriptLoad") {
            const id = name(args.name);
            if (typeof args.source !== "string" ||
                Buffer.byteLength(args.source) > 1048576)
                throw new Error("Script source must be at most 1 MiB");
            if (this.scripts.has(id)) {
                if (args.replace !== true)
                    throw new Error(`Script ${id} is already loaded; use --replace`);
                await this.scripts.get(id).unload();
                this.scripts.delete(id);
            }
            if (this.scripts.size >= 16)
                throw new Error("At most 16 scripts are allowed");
            const script = await this.session.createScript(args.source, { name: id });
            this.wireScript(script, id);
            try {
                await script.load();
            }
            catch (error) {
                await script.unload().catch(() => { });
                throw error;
            }
            this.scripts.set(id, script);
            return { name: id, loaded: true, bytes: Buffer.byteLength(args.source) };
        }
        if (method === "fridaScripts")
            return { scripts: Array.from(this.scripts.keys(), (name) => ({ name })) };
        if (method === "fridaScriptUnload") {
            const id = name(args.name), script = this.scripts.get(id);
            if (!script)
                throw new Error(`Unknown script ${id}`);
            await script.unload();
            this.scripts.delete(id);
            return { name: id, unloaded: true };
        }
        if (method === "modules")
            return this.agent.exports.modules(integer(args.startModule, 0, 0, 1000000), integer(args.moduleCount, 100, 0, 1000));
        if (method === "fridaSymbols") {
            if (typeof args.module !== "string" || !args.module)
                throw new Error("A module name is required");
            if (args.query !== undefined && typeof args.query !== "string")
                throw new Error("Symbol query must be text");
            return this.agent.exports.symbols(args.module, args.query || "", integer(args.limit, 50, 1, 1000));
        }
        if (method === "readMemory") {
            const r = await this.read(args.memoryReference, args.offset, args.count);
            return {
                address: r.address,
                data: r.bytes.toString("base64"),
                unreadableBytes: 0,
            };
        }
        if (method === "writeMemory") {
            if (typeof args.data !== "string" ||
                !/^([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(args.data) ||
                Buffer.byteLength(args.data) > 87384)
                throw new Error("writeMemory data must be base64, at most 65536 decoded bytes");
            if (typeof args.memoryReference !== "string" ||
                !/^0x[0-9a-f]+$/i.test(args.memoryReference))
                throw new Error("Memory address must be hexadecimal");
            return this.agent.exports.writeMemory(args.memoryReference, integer(args.offset, 0, -0x7fffffff, 0x7fffffff), Array.from(Buffer.from(args.data, "base64")));
        }
        if (method === "fridaMemorySearch") {
            if (typeof args.address !== "string" ||
                !/^0x[0-9a-f]+$/i.test(args.address) ||
                typeof args.pattern !== "string")
                throw new Error("Search requires an address and byte pattern");
            return this.agent.exports.scanMemory(args.address, integer(args.count, 4096, 1, 65536), args.pattern, integer(args.limit, 20, 1, 1000));
        }
        if (method === "fridaMemorySnapshot") {
            const id = name(args.name);
            if (this.snapshots.size >= 16 && !this.snapshots.has(id))
                throw new Error("At most 16 memory snapshots are allowed");
            const r = await this.read(args.address, args.offset, args.count);
            this.snapshots.set(id, {
                reference: args.address,
                offset: args.offset || 0,
                bytes: r.bytes,
            });
            return { name: id, address: r.address, bytes: r.bytes.length };
        }
        if (method === "fridaMemoryForget") {
            const id = name(args.name);
            if (!this.snapshots.delete(id))
                throw new Error(`Unknown snapshot ${id}`);
            return { name: id, removed: true };
        }
        if (method === "fridaMemoryDiff") {
            const id = name(args.name), before = this.snapshots.get(id);
            if (!before)
                throw new Error(`Unknown snapshot ${id}`);
            const r = await this.read(before.reference, before.offset, before.bytes.length), ranges = [];
            let changedBytes = 0, rangeCount = 0;
            const limit = integer(args.limit, 20, 1, 1000);
            for (let i = 0; i < r.bytes.length;) {
                if (r.bytes[i] === before.bytes[i]) {
                    i++;
                    continue;
                }
                const start = i;
                while (i < r.bytes.length && r.bytes[i] !== before.bytes[i]) {
                    changedBytes++;
                    i++;
                }
                rangeCount++;
                if (ranges.length < limit)
                    ranges.push({
                        offset: start,
                        length: i - start,
                        before: before.bytes
                            .subarray(start, Math.min(i, start + 32))
                            .toString("hex"),
                        after: r.bytes
                            .subarray(start, Math.min(i, start + 32))
                            .toString("hex"),
                        truncated: i - start > 32,
                    });
            }
            return {
                name: id,
                address: r.address,
                bytesCompared: r.bytes.length,
                changedBytes,
                rangeCount,
                ranges,
                truncated: rangeCount > limit,
            };
        }
        if (method === "dataBreakpointInfo")
            return this.agent.exports.dataBreakpointInfo(args.name);
        if (!Array.isArray(args.breakpoints) ||
            args.breakpoints.some((bp) => !bp || typeof bp !== "object" || Array.isArray(bp)))
            throw new Error("breakpoints must be objects");
        return this.agent.exports.setDataBreakpoints(args.breakpoints);
    }
}
