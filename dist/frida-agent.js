function agentMain() {
    const listeners = new Map();
    const knownThreads = new Map();
    const traces = new Map();
    let nextStop = 0;
    let watch;
    function printable(value) {
        if (value === undefined)
            return "undefined";
        if (value === null)
            return "null";
        try {
            const text = value.toString();
            if (Array.isArray(value) || text === "[object Object]") {
                try {
                    return JSON.stringify(value);
                }
                catch { }
            }
            return text;
        }
        catch {
            return String(value);
        }
    }
    function registers(context) {
        return Object.keys(JSON.parse(JSON.stringify(context))).map((key) => [
            key,
            context[key] instanceof ArrayBuffer
                ? Array.from(new Uint8Array(context[key]), (byte) => byte.toString(16).padStart(2, "0")).join("")
                : printable(context[key]),
        ]);
    }
    function resolve(name) {
        if (/^0x[0-9a-f]+$/i.test(name))
            return ptr(name);
        const separator = name.indexOf("!");
        if (separator > 0) {
            const module = Process.findModuleByName(name.slice(0, separator));
            return module === null
                ? null
                : module.findSymbolByName(name.slice(separator + 1)) ||
                    module.findExportByName(name.slice(separator + 1));
        }
        return (DebugSymbol.findFunctionsNamed(name)[0] ||
            Module.findGlobalExportByName(name));
    }
    function frames(context, functionName) {
        let addresses;
        try {
            addresses = Thread.backtrace(context, Backtracer.ACCURATE);
        }
        catch {
            addresses = [context.pc];
        }
        if (String(addresses[0]) !== String(context.pc))
            addresses.unshift(context.pc);
        return addresses.map((address, index) => {
            const symbol = DebugSymbol.fromAddress(address), module = Process.findModuleByAddress(address);
            const frame = {
                id: index + 1,
                name: symbol.name ||
                    (index === 0 && functionName && !/^0x/i.test(functionName)
                        ? functionName
                        : module
                            ? `${module.name}+${address.sub(module.base)}`
                            : address.toString()),
                line: symbol.lineNumber || 0,
                column: symbol.lineNumber ? 1 : 0,
                instructionPointerReference: address.toString(),
            };
            if (symbol.fileName)
                frame.source = {
                    name: symbol.fileName.split(/[\\/]/).pop(),
                    path: symbol.fileName,
                };
            return frame;
        });
    }
    function threads() {
        return Array.from(knownThreads.values(), (thread) => ({
            id: thread.id,
            name: thread.name || `Thread ${thread.id}`,
        }));
    }
    function expression(text, validate = false) {
        if (text && validate)
            Function(`return (${text});`);
        return text
            ? Function("args", "context", "threadId", "retval", "hitCount", `return eval(${JSON.stringify(text)});`)
            : undefined;
    }
    function hitTest(text) {
        if (!text)
            return (_count) => true;
        const match = /^(?:(>=|<=|==|>|<|%)\s*)?([1-9]\d*)$/.exec(text.trim());
        if (!match || !Number.isSafeInteger(Number(match[2])))
            throw new Error("hitCondition needs N, >=N, <=N, >N, <N, ==N or %N");
        const n = Number(match[2]);
        return (count) => ({
            ">=": count >= n,
            "<=": count <= n,
            ">": count > n,
            "<": count < n,
            "%": count % n === 0,
            "==": count === n,
        })[match[1] || "=="];
    }
    function pause(invocation, args, info, retval) {
        const context = invocation.context, threadId = invocation.threadId, stopId = ++nextStop;
        const notify = () => send({
            type: "codex-dap-stopped",
            stopId,
            ...info,
            threadId,
            frames: frames(context, info.functionName),
            registers: registers(context),
            threads: threads(),
        });
        if (info.reason === "data breakpoint") {
            // Linux cannot change the trapping thread's debug registers from its signal handler.
            setImmediate(() => {
                disarmWatch();
                notify();
            });
        }
        else
            notify();
        while (true) {
            let message;
            recv(`dap-command-${stopId}`, (value) => {
                message = value;
            }).wait();
            const command = message.payload;
            if (command.op === "continue")
                break;
            try {
                const result = command.op === "registers"
                    ? JSON.stringify(registers(context))
                    : printable(expression(command.expression)(args, context, threadId, retval, info.hitCount));
                send({ type: "codex-dap-evaluate-result", id: command.id, result });
            }
            catch (error) {
                send({
                    type: "codex-dap-evaluate-result",
                    id: command.id,
                    error: String(error),
                });
            }
        }
    }
    function conditionMatches(rule, invocation, args, retval, hitCount = rule.hits) {
        try {
            return (!rule.conditionFn ||
                !!rule.conditionFn(args, invocation.context, invocation.threadId, retval, hitCount));
        }
        catch (error) {
            rule.conditionErrors = (rule.conditionErrors || 0) + 1;
            if (rule.summary)
                rule.summary.errors++;
            if (rule.conditionErrors === 1)
                send({
                    type: "codex-dap-diagnostic",
                    message: `Condition for ${rule.name} failed: ${error}`,
                });
            return false;
        }
    }
    function bind(rule, notify = false) {
        if (rule.listener)
            return;
        try {
            const address = resolve(rule.name);
            if (address === null)
                return;
            rule.module = Process.findModuleByAddress(address)?.name;
            rule.listener = Interceptor.attach(address, {
                onEnter(args) {
                    this.dapArgs =
                        rule.when === "return"
                            ? Array.from({ length: 8 }, (_, i) => args[i])
                            : args;
                    this.dapHit = ++rule.hits;
                    if (rule.when !== "return" &&
                        rule.hitFn(this.dapHit) &&
                        conditionMatches(rule, this, args))
                        pause(this, args, {
                            breakpointId: rule.id,
                            functionName: rule.name,
                            hitCount: this.dapHit,
                        });
                },
                onLeave(retval) {
                    if (rule.when === "return" &&
                        rule.hitFn(this.dapHit) &&
                        conditionMatches(rule, this, this.dapArgs, retval, this.dapHit))
                        pause(this, this.dapArgs, {
                            breakpointId: rule.id,
                            functionName: rule.name,
                            when: "return",
                            hitCount: this.dapHit,
                        }, retval);
                },
            });
            if (notify)
                send({
                    type: "codex-dap-breakpoint",
                    breakpoint: {
                        id: rule.id,
                        verified: true,
                        instructionReference: String(address),
                    },
                });
        }
        catch (error) {
            rule.error = String(error);
        }
    }
    function disarmWatch() {
        if (!watch)
            return;
        for (const thread of knownThreads.values()) {
            try {
                thread.unsetHardwareWatchpoint(0);
            }
            catch { }
        }
        watch.armed = false;
    }
    const threadObserver = Process.attachThreadObserver({
        onAdded(thread) {
            knownThreads.set(thread.id, thread);
            if (watch?.armed) {
                try {
                    thread.setHardwareWatchpoint(0, ptr(watch.address), watch.size, watch.access);
                }
                catch (error) {
                    disarmWatch();
                    send({
                        type: "codex-dap-breakpoint",
                        breakpoint: {
                            id: watch.id,
                            verified: false,
                            message: String(error),
                        },
                    });
                }
            }
        },
        onRemoved(thread) {
            knownThreads.delete(thread.id);
        },
        onRenamed(thread) {
            knownThreads.set(thread.id, thread);
        },
    });
    const moduleObserver = Process.attachModuleObserver?.({
        onAdded() {
            for (const rule of listeners.values())
                bind(rule, true);
        },
        onRemoved(module) {
            for (const rule of listeners.values())
                if (rule.module === module.name) {
                    try {
                        rule.listener?.detach();
                    }
                    catch { }
                    rule.listener = undefined;
                    send({
                        type: "codex-dap-breakpoint",
                        breakpoint: {
                            id: rule.id,
                            verified: false,
                            message: "Module unloaded; waiting for reload",
                        },
                    });
                }
        },
    });
    // Observer handles live as long as this injected script.
    void threadObserver;
    void moduleObserver;
    function decode(value, type) {
        if (type === "void")
            return null;
        if (type === "i32")
            return value.toInt32();
        if (type === "u32")
            return value.toUInt32();
        if (type === "utf8") {
            try {
                if (value.isNull())
                    return null;
                let length = 0;
                while (length < 256 && value.add(length).readU8() !== 0)
                    length++;
                if (length < 256)
                    return value.readUtf8String(length);
                for (let end = length; end >= length - 3; end--) {
                    try {
                        return {
                            value: value.readUtf8String(end),
                            truncated: true,
                            bytes: 256,
                        };
                    }
                    catch (error) {
                        if (end === length - 3)
                            throw error;
                    }
                }
            }
            catch (error) {
                return { error: String(error), address: String(value) };
            }
        }
        return String(value);
    }
    function traceStop(id) {
        const trace = traces.get(id);
        if (!trace)
            throw new Error(`Unknown trace ${id}`);
        trace.active = false;
        trace.listener?.detach();
        if (trace.timer)
            clearTimeout(trace.timer);
        send({
            type: "codex-dap-trace",
            id,
            summary: trace.summary,
            active: false,
        });
        traces.delete(id);
        return { id, stopped: true };
    }
    function traceStart(options) {
        if (traces.size >= 32)
            throw new Error("At most 32 active traces are allowed");
        const address = resolve(options.name);
        if (address === null)
            throw new Error(`Function not found: ${options.name}`);
        const summary = {
            calls: 0,
            matched: 0,
            errors: 0,
            totalMs: 0,
            minMs: 0,
            maxMs: 0,
            returns: Object.create(null),
        };
        const trace = {
            ...options,
            summary,
            active: true,
            conditionFn: expression(options.condition, true),
        };
        const types = options.capture || [];
        trace.listener = Interceptor.attach(address, {
            onEnter(args) {
                this.traceArgs = Array.from({ length: Math.max(types.length, 8) }, (_, i) => args[i]);
                this.traceValues = types.map((type, i) => decode(args[i], type));
                this.traceStarted = Date.now();
                this.traceCall = ++summary.calls;
            },
            onLeave(retval) {
                if (!trace.active)
                    return;
                const durationMs = Math.max(0, Date.now() - this.traceStarted);
                if (trace.conditionFn &&
                    !conditionMatches(trace, this, this.traceArgs, retval, this.traceCall)) {
                    send({
                        type: "codex-dap-trace",
                        id: options.id,
                        active: true,
                        summary,
                    });
                    return;
                }
                summary.matched++;
                summary.totalMs += durationMs;
                summary.minMs =
                    summary.matched === 1
                        ? durationMs
                        : Math.min(summary.minMs, durationMs);
                summary.maxMs = Math.max(summary.maxMs, durationMs);
                let result;
                try {
                    result = decode(retval, options.returnType || "pointer");
                }
                catch (error) {
                    result = { error: String(error) };
                }
                if (result?.error || this.traceValues.some((v) => v?.error))
                    summary.errors++;
                const key = printable(result).slice(0, 128);
                const bucket = Object.hasOwn(summary.returns, key)
                    ? key
                    : Object.keys(summary.returns).length < 16
                        ? key
                        : "<other>";
                summary.returns[bucket] = (summary.returns[bucket] || 0) + 1;
                send({
                    type: "codex-dap-trace",
                    id: options.id,
                    active: true,
                    summary,
                    ...(summary.matched % options.sample === 0
                        ? {
                            record: {
                                callId: this.traceCall,
                                threadId: this.threadId,
                                timestamp: Date.now(),
                                args: this.traceValues,
                                retval: result,
                                durationMs,
                                ...(options.backtrace
                                    ? { stack: frames(this.context, options.name) }
                                    : {}),
                            },
                        }
                        : {}),
                });
            },
        });
        traces.set(options.id, trace);
        if (options.durationMs)
            trace.timer = setTimeout(() => traceStop(options.id), options.durationMs);
        return { id: options.id, address: String(address) };
    }
    function pointerRange(reference, offset, count) {
        if (!/^0x[0-9a-f]+$/i.test(reference) ||
            !Number.isSafeInteger(offset) ||
            !Number.isSafeInteger(count) ||
            count < 0 ||
            count > 65536)
            throw new Error("Memory needs a hexadecimal address, integer offset and 0..65536 bytes");
        return ptr(reference).add(offset);
    }
    rpc.exports = {
        threads,
        evaluate(text) {
            return printable(eval(text));
        },
        setFunctionBreakpoints(breakpoints) {
            for (const rule of listeners.values())
                rule.listener?.detach();
            listeners.clear();
            return breakpoints.map((breakpoint, index) => {
                const id = breakpoint.id || index + 1, name = String(breakpoint.name || "").trim();
                if (!name)
                    return {
                        id,
                        verified: false,
                        message: "A function name or address is required.",
                    };
                try {
                    if (breakpoint.when !== undefined &&
                        !["entry", "return"].includes(breakpoint.when))
                        throw new Error("when must be entry or return");
                    const rule = {
                        ...breakpoint,
                        id,
                        name,
                        hits: 0,
                        hitFn: hitTest(breakpoint.hitCondition),
                        conditionFn: expression(breakpoint.condition, true),
                    };
                    listeners.set(id, rule);
                    bind(rule);
                    return {
                        id,
                        verified: !!rule.listener,
                        ...(!rule.listener
                            ? {
                                pending: !rule.error,
                                message: rule.error || `Waiting for function/module: ${name}`,
                            }
                            : {}),
                    };
                }
                catch (error) {
                    return { id, verified: false, message: String(error) };
                }
            });
        },
        modules(start, count) {
            const modules = Process.enumerateModules();
            return {
                modules: modules
                    .slice(start, count ? start + count : undefined)
                    .map((m) => ({
                    id: m.path || m.name,
                    name: m.name,
                    path: m.path,
                    addressRange: `${m.base}-${m.base.add(m.size)}`,
                    size: m.size,
                })),
                totalModules: modules.length,
            };
        },
        symbols(moduleName, query, limit) {
            const module = Process.getModuleByName(moduleName), found = new Map();
            let symbols = module.enumerateExports();
            try {
                symbols = symbols.concat(module.enumerateSymbols());
            }
            catch { }
            for (const symbol of symbols)
                if (symbol.name.includes(query))
                    found.set(`${symbol.address}:${symbol.name}`, {
                        name: symbol.name,
                        type: symbol.type,
                        address: String(symbol.address),
                    });
            return {
                symbols: Array.from(found.values()).slice(0, limit),
                total: found.size,
            };
        },
        traceStart,
        traceStop,
        readMemory(reference, offset, count) {
            const address = pointerRange(reference, offset, count);
            return {
                address: String(address),
                bytes: count
                    ? Array.from(new Uint8Array(address.readByteArray(count)))
                    : [],
            };
        },
        writeMemory(reference, offset, bytes) {
            const address = pointerRange(reference, offset, bytes.length);
            address.writeByteArray(bytes);
            return { bytesWritten: bytes.length, offset };
        },
        scanMemory(reference, count, pattern, limit) {
            const address = pointerRange(reference, 0, count);
            if (!/^(?:[0-9a-f?]{2})(?:\s+[0-9a-f?]{2})*$/i.test(pattern) ||
                !Number.isSafeInteger(limit) ||
                limit < 1 ||
                limit > 1000)
                throw new Error("Search needs a byte/wildcard pattern and limit 1..1000");
            return new Promise((resolve, reject) => {
                const matches = [];
                let truncated = false;
                Memory.scan(address, count, pattern, {
                    onMatch(address, size) {
                        if (matches.length === limit) {
                            truncated = true;
                            return "stop";
                        }
                        matches.push({ address: String(address), size });
                    },
                    onError(message) {
                        reject(new Error(message));
                    },
                    onComplete() {
                        resolve({ matches, truncated });
                    },
                });
            });
        },
        dataBreakpointInfo(name) {
            const match = /^(0x[0-9a-f]+):([1248])$/i.exec(name);
            const supported = knownThreads.size > 0 &&
                Array.from(knownThreads.values()).every((thread) => typeof thread.setHardwareWatchpoint === "function");
            return match && supported
                ? {
                    dataId: name,
                    description: `One-shot hardware watch ${name}; repeat watch to re-arm`,
                    accessTypes: ["read", "write", "readWrite"],
                    canPersist: false,
                }
                : {
                    dataId: null,
                    description: "Use watch --address 0xADDR --size 1|2|4|8; hardware watchpoints must be supported by this platform",
                };
        },
        setDataBreakpoints(breakpoints) {
            if (breakpoints.length > 1)
                throw new Error("Frida supports one hardware memory region at a time; unwatch the current region first");
            const bp = breakpoints[0];
            if (!bp) {
                disarmWatch();
                watch = undefined;
                return { breakpoints: [] };
            }
            const match = /^(0x[0-9a-f]+):([1248])$/i.exec(bp.dataId || "");
            if (!match ||
                bp.condition ||
                bp.hitCondition ||
                !["read", "write", "readWrite", undefined].includes(bp.accessType))
                throw new Error("Invalid Frida hardware watchpoint; conditions apply to function breakpoints");
            const old = watch ? { ...watch } : undefined;
            disarmWatch();
            watch = {
                id: 1000001,
                address: match[1],
                size: Number(match[2]),
                access: { read: "r", write: "w", readWrite: "rw" }[bp.accessType || "write"],
                armed: true,
            };
            try {
                Process.setExceptionHandler((details) => {
                    if (!watch?.armed ||
                        !["breakpoint", "single-step"].includes(details.type))
                        return false;
                    const hit = { ...watch };
                    watch.armed = false;
                    send({
                        type: "codex-dap-breakpoint",
                        breakpoint: {
                            id: hit.id,
                            verified: false,
                            message: "One-shot watch hit; repeat watch to re-arm",
                        },
                    });
                    pause({
                        context: details.context,
                        threadId: Process.getCurrentThreadId(),
                    }, [], {
                        breakpointId: hit.id,
                        functionName: `memory ${hit.address}`,
                        reason: "data breakpoint",
                    });
                    return true;
                });
                for (const thread of knownThreads.values())
                    thread.setHardwareWatchpoint(0, ptr(watch.address), watch.size, watch.access);
            }
            catch (error) {
                disarmWatch();
                watch = old;
                if (old?.armed)
                    for (const thread of knownThreads.values())
                        thread.setHardwareWatchpoint(0, ptr(old.address), old.size, old.access);
                throw error;
            }
            return {
                breakpoints: [
                    {
                        id: watch.id,
                        verified: true,
                        message: "One-shot hardware watchpoint",
                    },
                ],
            };
        },
    };
}
export const agentSource = `(${agentMain.toString()})();`;
