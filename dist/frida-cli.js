import { readFileSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { CommandError } from "./errors.js";
const session = ["session", "timeout"];
export const fridaCommandOptions = {
    "set-function-breakpoints": [...session, "breakpoints-json", "apply"],
    trace: [
        ...session,
        "capture",
        "return-type",
        "condition",
        "sample",
        "max-events",
        "duration",
        "output",
        "backtrace",
        "apply",
    ],
    traces: session,
    "trace-results": [...session, "limit"],
    untrace: [...session, "all", "apply"],
    "script-load": [...session, "name", "replace", "apply"],
    scripts: session,
    "script-unload": [...session, "apply"],
    modules: [...session, "start", "limit"],
    symbols: [...session, "module", "query", "limit"],
    "memory-read": [...session, "count", "offset", "format"],
    "memory-write": [...session, "data", "offset", "apply"],
    "memory-search": [...session, "count", "pattern", "limit"],
    "memory-snapshot": [...session, "name", "count", "offset"],
    "memory-diff": [...session, "limit"],
    "memory-forget": [...session, "apply"],
};
export const fridaCommandUsage = {
    "set-function-breakpoints": "set-function-breakpoints --breakpoints-json ARRAY --apply (replaces the function breakpoint list; Frida supports condition, hitCondition and when:entry|return)",
    trace: "trace FUNCTION [--capture i32,utf8,pointer] [--return-type i32] [--condition EXPR] [--sample N] [--max-events N] [--duration SECONDS] [--output FILE.jsonl] [--backtrace] --apply",
    traces: "traces (active/recent traces and aggregate statistics)",
    "trace-results": "trace-results ID [--limit N] (latest records; 0 shows all retained records)",
    untrace: "untrace ID | --all --apply (stop hooks; retain results)",
    "script-load": "script-load FILE.js [--name NAME] [--replace] --apply (replace unloads the previous script before loading)",
    scripts: "scripts (list loaded Frida scripts)",
    "script-unload": "script-unload NAME --apply",
    modules: "modules [--start N] [--limit N]",
    symbols: "symbols --module NAME [--query TEXT] [--limit N] (Frida exports and debug symbols)",
    "memory-read": "memory-read ADDRESS [--count N] [--offset N] [--format hex|utf8|base64] (default: 64 bytes, hex)",
    "memory-write": "memory-write ADDRESS --data HEX [--offset N] --apply",
    "memory-search": "memory-search ADDRESS --pattern '01 ?? ff' [--count N] [--limit N] (Frida, up to 65536 bytes)",
    "memory-snapshot": "memory-snapshot ADDRESS --name NAME [--count N] [--offset N] (save bytes in this Frida session)",
    "memory-diff": "memory-diff NAME [--limit N] (compare live bytes with the saved snapshot)",
    "memory-forget": "memory-forget NAME --apply",
};
export const fridaReadOnly = [
    "fridaTraces",
    "fridaTraceResults",
    "fridaScripts",
    "fridaSymbols",
    "fridaMemorySearch",
    "fridaMemorySnapshot",
    "fridaMemoryDiff",
];
export function fridaParameters(command, args, positionals) {
    const fail = (message) => {
        throw new CommandError("INVALID_ARGUMENT", message);
    };
    const text = (key, fallback) => {
        const value = args[key] ?? fallback;
        return typeof value === "string" && value.trim()
            ? value
            : fail(`--${key} needs non-empty text`);
    };
    const n = (key, fallback, min = 0, max = 65536) => {
        const value = args[key] === undefined ? fallback : Number(args[key]);
        return Number.isSafeInteger(value) && value >= min && value <= max
            ? value
            : fail(`--${key} needs an integer between ${min} and ${max}`);
    };
    const one = () => positionals.length === 1 && positionals[0].trim()
        ? positionals[0]
        : fail(`${command} takes one argument. Usage: ${fridaCommandUsage[command]}`);
    const none = () => {
        if (positionals.length)
            fail(`${command} takes no positional arguments`);
    };
    const address = () => {
        const value = one();
        return /^0x[0-9a-f]+$/i.test(value)
            ? value
            : fail("Address must be hexadecimal (0x...)");
    };
    const result = (method, parameters = {}) => ({
        method,
        parameters,
    });
    if (command === "set-function-breakpoints") {
        none();
        let breakpoints;
        try {
            breakpoints = JSON.parse(text("breakpoints-json"));
        }
        catch {
            fail("--breakpoints-json must be an array of objects");
        }
        if (!Array.isArray(breakpoints) ||
            breakpoints.some((bp) => !bp ||
                typeof bp !== "object" ||
                Array.isArray(bp) ||
                typeof bp.name !== "string" ||
                !bp.name.trim()))
            fail("Each function breakpoint requires a name");
        return result("setFunctionBreakpoints", { breakpoints });
    }
    if (command === "trace") {
        const name = one(), capture = args.capture === undefined
            ? []
            : text("capture")
                .split(",")
                .map((s) => s.trim());
        if (capture.length > 16 ||
            capture.some((type) => !["pointer", "i32", "u32", "utf8"].includes(type)))
            fail("--capture types: pointer,i32,u32,utf8 (up to 16)");
        const returnType = text("return-type", "pointer");
        if (!["pointer", "i32", "u32", "utf8", "void"].includes(returnType))
            fail("Invalid --return-type");
        const duration = args.duration === undefined ? 0 : Number(args.duration);
        if (!Number.isFinite(duration) || duration < 0 || duration > 3600)
            fail("--duration needs 0..3600 seconds");
        return result("fridaTrace", {
            name,
            capture,
            returnType,
            condition: args.condition,
            sample: n("sample", 1, 1, 1000000),
            limit: n("max-events", 100, 1, 1000),
            durationMs: Math.round(duration * 1000),
            output: args.output ? resolve(text("output")) : undefined,
            backtrace: !!args.backtrace,
        });
    }
    if (command === "traces") {
        none();
        return result("fridaTraces");
    }
    if (command === "trace-results")
        return result("fridaTraceResults", {
            id: one(),
            limit: n("limit", 20, 0, 1000),
        });
    if (command === "untrace") {
        if (args.all) {
            none();
            return result("fridaUntrace", { all: true });
        }
        return result("fridaUntrace", { id: one() });
    }
    if (command === "script-load") {
        const file = resolve(one());
        if (statSync(file).size > 1048576)
            fail("Script must be at most 1 MiB");
        const name = text("name", basename(file).replace(/\.[^.]+$/, ""));
        if (!/^[\w.-]{1,64}$/.test(name))
            fail("Script name must use 1..64 letters, digits, dot, dash or underscore");
        return result("fridaScriptLoad", {
            name,
            source: readFileSync(file, "utf8"),
            replace: !!args.replace,
        });
    }
    if (command === "scripts") {
        none();
        return result("fridaScripts");
    }
    if (command === "script-unload")
        return result("fridaScriptUnload", { name: one() });
    if (command === "modules") {
        none();
        return result("modules", {
            startModule: n("start", 0, 0, 1000000),
            moduleCount: n("limit", 100, 0, 1000),
        });
    }
    if (command === "symbols") {
        none();
        return result("fridaSymbols", {
            module: text("module"),
            query: args.query || "",
            limit: n("limit", 50, 1, 1000),
        });
    }
    if (command === "memory-read") {
        if (args.format && !["hex", "utf8", "base64"].includes(args.format))
            fail("--format needs hex, utf8 or base64");
        return result("readMemory", {
            memoryReference: address(),
            offset: n("offset", 0, -0x7fffffff, 0x7fffffff),
            count: n("count", 64),
        });
    }
    if (command === "memory-write") {
        const data = text("data").replace(/\s/g, "");
        if (!/^(?:[0-9a-f]{2})+$/i.test(data) || data.length > 131072)
            fail("--data needs 1..65536 hexadecimal bytes");
        return result("writeMemory", {
            memoryReference: address(),
            offset: n("offset", 0, -0x7fffffff, 0x7fffffff),
            data: Buffer.from(data, "hex").toString("base64"),
        });
    }
    if (command === "memory-search") {
        const pattern = text("pattern");
        if (!/^[0-9a-f?]{2}(?:\s+[0-9a-f?]{2})*$/i.test(pattern))
            fail("--pattern needs hex/wildcard bytes, e.g. '01 ?? ff'");
        return result("fridaMemorySearch", {
            address: address(),
            pattern,
            count: n("count", 4096, 1),
            limit: n("limit", 20, 1, 1000),
        });
    }
    if (command === "memory-snapshot")
        return result("fridaMemorySnapshot", {
            address: address(),
            name: text("name"),
            count: n("count", 64, 1),
            offset: n("offset", 0, -0x7fffffff, 0x7fffffff),
        });
    if (command === "memory-diff")
        return result("fridaMemoryDiff", {
            name: one(),
            limit: n("limit", 20, 1, 1000),
        });
    if (command === "memory-forget")
        return result("fridaMemoryForget", { name: one() });
    throw new Error(`Unhandled command ${command}`);
}
