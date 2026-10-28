#!/usr/bin/env node
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { realpathSync as realpath } from "node:fs";
import { fileURLToPath } from "node:url";
import { call, serve } from "./ipc.js";
import { CommandError, displayError } from "./errors.js";
import { findRoot, loadConfig, resolveAdapter, setup, version, languageAdapters, quote, expand, } from "./config.js";
import { previewValue } from "./preview.js";
import { fridaCommandOptions, fridaCommandUsage, fridaParameters, fridaReadOnly, } from "./frida-cli.js";
import { workflowCommandOptions, workflowCommandUsage, workflowParameters, workflowMutates, } from "./workflow-cli.js";
import { loadFlow, runFlow, serveJsonl } from "./flow.js";
const readOnly = new Set([
    ...fridaReadOnly,
    "threads",
    "stackTrace",
    "scopes",
    "variables",
    "readMemory",
    "disassemble",
    "modules",
    "loadedSources",
    "source",
    "exceptionInfo",
    "dataBreakpointInfo",
    "breakpointLocations",
    "gotoTargets",
    "completions",
]);
const booleanOptions = new Set([
    "apply",
    "json",
    "raw",
    "project",
    "help",
    "lib",
    "all",
    "no-newline",
    "eof",
    "follow-children",
    "backtrace",
    "replace",
    "stdio",
    "auto",
    "continue-on-error",
    "keep-sessions",
]);
const listOptions = new Set(["lines", "event"]);
const sessionOptions = ["session", "timeout"];
const controlOptions = [...sessionOptions, "thread-id", "apply"];
const targetOptions = ["follow-children", "terminal", "columns", "rows"];
const commandOptions = {
    ...fridaCommandOptions,
    ...workflowCommandOptions,
    setup: ["project", "python", "js-debug", "apply"],
    doctor: [],
    status: [],
    launch: [
        ...sessionOptions,
        ...targetOptions,
        "program",
        "module",
        "adapter",
        "cwd",
        "args-json",
        "launch-json",
        "apply",
    ],
    attach: [
        ...sessionOptions,
        ...targetOptions,
        "pid",
        "port",
        "host",
        "adapter",
        "cwd",
        "attach-json",
        "apply",
    ],
    test: [
        ...sessionOptions,
        ...targetOptions,
        "adapter",
        "cwd",
        "args-json",
        "launch-json",
        "package",
        "lib",
        "test-target",
        "name",
        "apply",
    ],
    sessions: [],
    request: [...sessionOptions, "arguments", "apply"],
    "set-breakpoints": [
        ...sessionOptions,
        "file",
        "lines",
        "breakpoints-json",
        "apply",
    ],
    "breakpoint-locations": [...sessionOptions, "file", "line", "end-line"],
    continue: controlOptions,
    pause: controlOptions,
    threads: sessionOptions,
    "stack-trace": [...sessionOptions, "thread-id", "start-frame", "levels"],
    snapshot: [...sessionOptions, "thread-id", "levels", "limit"],
    "run-to": [
        ...sessionOptions,
        "file",
        "line",
        "column",
        "wait",
        "levels",
        "limit",
        "apply",
    ],
    scopes: [...sessionOptions, "frame-id"],
    variables: [...sessionOptions, "variables-reference", "start", "limit"],
    evaluate: [...sessionOptions, "frame-id", "context", "apply"],
    next: controlOptions,
    "step-over": controlOptions,
    "step-in": controlOptions,
    "step-out": controlOptions,
    events: ["session", "after", "event", "wait"],
    output: ["session", "limit"],
    terminate: ["session", "apply"],
    shutdown: ["apply"],
    "--broker": ["root", "state-file"],
    watch: [
        ...sessionOptions,
        "address",
        "size",
        "frame-id",
        "variables-reference",
        "access",
        "condition",
        "hit-condition",
        "wait",
        "levels",
        "limit",
        "apply",
    ],
    watches: sessionOptions,
    unwatch: [...sessionOptions, "all", "apply"],
    terminal: sessionOptions,
    input: [...sessionOptions, "terminal-id", "no-newline", "eof", "apply"],
    resize: [...sessionOptions, "terminal-id", "columns", "rows", "apply"],
};
const commands = Object.keys(commandOptions).filter((command) => command !== "--broker");
function parseFields(raw) {
    if (raw === undefined)
        return;
    const fields = [...new Set(raw.split(",").map((field) => field.trim()))];
    if (fields.some((field) => !/^[$A-Za-z_][\w$-]*(?:\.[$A-Za-z_][\w$-]*)*$/.test(field)))
        throw new CommandError("INVALID_ARGUMENT", "--fields expects comma-separated paths, e.g. body.variables.name,body.variables.value. Arrays are projected item by item; indices and wildcards are unsupported.");
    return fields;
}
function selectFields(value, fields) {
    const select = (value, paths) => {
        if (paths.some((path) => path.length === 0))
            return value;
        if (Array.isArray(value))
            return value.map((item) => select(item, paths) ?? null);
        if (value === null || typeof value !== "object")
            return;
        return Object.fromEntries([...new Set(paths.map((path) => path[0]))]
            .filter((key) => Object.hasOwn(value, key))
            .map((key) => [
            key,
            select(value[key], paths
                .filter((path) => path[0] === key)
                .map((path) => path.slice(1))),
        ])
            .filter(([, value]) => value !== undefined));
    };
    return (select(value, fields.map((field) => field.split("."))) ?? null);
}
function parse(argv) {
    const [command, ...tokens] = argv, args = {}, positionals = [];
    if (!Object.hasOwn(commandOptions, command))
        throw new CommandError("UNKNOWN_COMMAND", `Unknown command ${command}. Run codex-dap --help.`);
    const allowed = new Set([
        ...commandOptions[command],
        "json",
        "fields",
        "raw",
        "help",
        "timeout",
    ]);
    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];
        if (token === "--") {
            positionals.push(...tokens.slice(index + 1));
            break;
        }
        if (token === "-h") {
            args.help = true;
            continue;
        }
        if (!token.startsWith("--")) {
            positionals.push(token);
            continue;
        }
        const separator = token.indexOf("="), key = token.slice(2, separator < 0 ? undefined : separator);
        const inline = separator < 0 ? undefined : token.slice(separator + 1);
        if (!allowed.has(key))
            throw new CommandError("INVALID_ARGUMENT", `Unknown option --${key} for ${command}. Usage: codex-dap ${commandUsage(command)}. Allowed: ${[...allowed].map((option) => `--${option}`).join(" ")}.`);
        if (booleanOptions.has(key)) {
            if (inline !== undefined)
                throw new CommandError("INVALID_ARGUMENT", `--${key} takes no value`);
            args[key] = true;
            continue;
        }
        if (listOptions.has(key)) {
            const values = inline === undefined ? [] : [inline];
            while (index + 1 < tokens.length &&
                !tokens[index + 1].startsWith("--") &&
                tokens[index + 1] !== "-h")
                values.push(tokens[++index]);
            const items = values
                .flatMap((value) => value.split(/[\s,，]+/))
                .filter(Boolean);
            if (values.length && !items.length)
                throw new CommandError("INVALID_ARGUMENT", `--${key} needs list values. Pass the flag with no values for an explicit empty list.`);
            args[key] = [...(args[key] || []), ...items];
            continue;
        }
        const value = inline ?? tokens[++index];
        if (value === undefined || value.startsWith("--"))
            throw new CommandError("INVALID_ARGUMENT", `--${key} needs a value`);
        args[key] = value;
    }
    const fields = parseFields(args.fields);
    if (fields) {
        if (command === "--broker")
            throw new CommandError("INVALID_ARGUMENT", "--fields is unavailable for the internal broker protocol");
        args.fields = fields;
        args.json = true;
    }
    return { command, args, positionals };
}
function object(raw, flag) {
    const value = raw === undefined ? {} : JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value))
        throw new CommandError("INVALID_ARGUMENT", `${flag} must be a JSON object`);
    return value;
}
function array(raw, flag) {
    const value = JSON.parse(raw);
    if (!Array.isArray(value))
        throw new CommandError("INVALID_ARGUMENT", `${flag} must be a JSON array`);
    return value;
}
function number(args, key, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
    if (args[key] === undefined)
        return fallback;
    if (typeof args[key] === "string" && !args[key].trim())
        throw new CommandError("INVALID_ARGUMENT", `--${key} needs a numeric value`);
    const value = Number(args[key]);
    if (!Number.isFinite(value) || value < min || value > max)
        throw new CommandError("INVALID_ARGUMENT", `--${key} must be between ${min} and ${max}`);
    return value;
}
function integer(args, key, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
    const value = number(args, key, fallback, min, max);
    if (value !== undefined && !Number.isInteger(value))
        throw new CommandError("INVALID_ARGUMENT", `--${key} must be an integer`);
    return value;
}
function required(args, key) {
    if (!args[key])
        throw new CommandError("INVALID_ARGUMENT", `--${key} is required`);
    return args[key];
}
function apply(args, argv) {
    if (args.apply)
        return;
    const retry = [argv[0], "--apply", ...argv.slice(1)]
        .map((value) => (/^[\w./:-]+$/.test(value) ? value : quote(value)))
        .join(" ");
    throw new CommandError("APPLY_REQUIRED", "This command changes debugger state or can execute code. Add --apply for the user's authorized debugging task.", `codex-dap ${retry}`);
}
function writeError(error, argv, io = {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
}) {
    const flags = argv.slice(0, argv.includes("--") ? argv.indexOf("--") : undefined);
    const command = argv[0] === "--json" ? argv[1] : argv[0];
    const fieldIndex = flags.findLastIndex((flag) => flag === "--fields" || flag.startsWith("--fields="));
    let fields;
    if (fieldIndex >= 0) {
        try {
            fields = parseFields(flags[fieldIndex] === "--fields"
                ? flags[fieldIndex + 1]
                : flags[fieldIndex].slice("--fields=".length));
        }
        catch {
            // Invalid selectors must still expose the original command error.
        }
    }
    const next = commands.includes(command)
        ? `codex-dap ${command} --help`
        : "codex-dap --help";
    const { data, ...reported } = displayError(error, flags.includes("--raw"), next);
    if (flags.includes("--json") || fieldIndex >= 0) {
        const payload = {
            error: reported,
            ...(data === undefined ? {} : { data }),
        };
        const selected = fields ? selectFields(payload, fields) : payload;
        if (fields &&
            !fields.some((field) => field === "error" || field.startsWith("error.")))
            selected.error = reported;
        io.out(JSON.stringify(selected));
    }
    else {
        io.err(`codex-dap: ${reported.message}`);
        if ("messageLength" in reported)
            io.err(`Error shortened from ${reported.messageLength} characters. Rerun with --raw for the complete error.`);
        if (reported.code === "APPLY_REQUIRED")
            io.err(`Retry: ${reported.nextCommand}`);
    }
}
function commandUsage(command) {
    if (fridaCommandUsage[command])
        return fridaCommandUsage[command];
    if (workflowCommandUsage[command])
        return workflowCommandUsage[command];
    const usage = {
        setup: "setup <languages...> [--project] [--python PATH] [--js-debug PATH] [--apply] (registers immediately; --apply is optional)",
        launch: "launch (--program FILE | --module NAME) [--adapter NAME] [--cwd DIR] [--args-json ARRAY] [--launch-json OBJECT] --apply (--module defaults to debugpy; select Python with setup python --python PATH)",
        snapshot: "snapshot [--thread-id ID] [--levels N] [--limit N] (one stopped revision; defaults: 5 frames, 20 locals, 512 value characters)",
        test: "test <pytest|cargo|vitest> SELECTOR [--cwd DIR] [--args-json ARRAY] [--launch-json OBJECT] [--session NAME] --apply (cargo: --package PKG --lib | --test-target NAME; vitest: one test file, optional --name REGEX)",
        "run-to": "run-to --file FILE --line N [--column N] [--wait SECONDS] [--levels N] [--limit N] --apply (restores existing breakpoints; wait: 0–60, default 10)",
        watch: "watch (VARIABLE [--variables-reference ID | --frame-id ID] | --address ADDRESS --size 1|2|4|8) [--access write|read|readWrite] [--condition EXPR] [--hit-condition N] [--wait SECONDS] --apply (Frida memory watches disarm on hit; repeat to re-arm)",
        watches: "watches [--session NAME] (registered data breakpoints; --raw includes adapter data IDs)",
        unwatch: "unwatch (WATCH_ID | --all) --apply",
        terminal: "terminal [--session NAME] (terminal IDs, owner, PID, input state and PTY size)",
        input: "input [TEXT] [--no-newline] [--eof] [--terminal-id ID] --apply (literal text; default adds a newline; EOF alone is valid)",
        resize: "resize --columns N --rows N [--terminal-id ID] --apply (PTY only; dimensions: 1–1000)",
        attach: "attach (--pid PID | --port PORT) [--host HOST] [--adapter NAME] [--attach-json OBJECT] --apply (js-debug: --port is the Node inspector port; PID-only discovery requires the VS Code extension)",
        request: "request METHOD [--arguments OBJECT] [--apply]",
        "set-breakpoints": "set-breakpoints --file FILE (--lines LINE... | --breakpoints-json ARRAY) --apply (an empty --lines clears the file)",
        "breakpoint-locations": "breakpoint-locations --file FILE --line N [--end-line N]",
        events: "events [--after CURSOR] [--event NAME...] [--wait SECONDS] [--raw] (wait: 0–60)",
        evaluate: "evaluate EXPRESSION [--frame-id ID] [--context watch|repl] --apply (default context: watch)",
        "stack-trace": "stack-trace [--thread-id ID] [--start-frame N] [--levels N] (default: 5 frames)",
        scopes: "scopes --frame-id ID",
        variables: "variables --variables-reference ID [--start N] [--limit N] [--raw] (default: 20 children, 512 value characters; limit 0: all)",
        output: "output [--limit N]",
        doctor: "doctor [--json]",
        status: "status [--json]",
        sessions: "sessions [--json]",
        threads: "threads",
        terminate: "terminate [--session NAME] --apply",
        shutdown: "shutdown --apply (all sessions in this workspace)",
    };
    return usage[command] || `${command} [--thread-id ID] --apply`;
}
function help(command, out = (line) => console.log(line)) {
    out(`codex-dap ${version} — TypeScript DAP CLI\nUsage: codex-dap <command> [options]\nCommands: ${commands.join(", ")}\nRun codex-dap <command> --help for its options. Add --json for JSON results; --fields A,B selects dot paths and implies --json; --raw preserves complete errors and adapter values.`);
    if (command) {
        out(commandUsage(command));
        out(`Options: ${[...commandOptions[command], "json", "fields", "raw", "help"].map((option) => `--${option}`).join(" ")}`);
    }
}
export async function run(argv = process.argv.slice(2), io = {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
}) {
    if (argv[0] === "--json" && argv.length > 1)
        argv = [argv[1], "--json", ...argv.slice(2)];
    if (argv[0] === "--version") {
        io.out(`codex-dap ${version}`);
        return 0;
    }
    if (!argv.length || ["--help", "-h"].includes(argv[0])) {
        help(undefined, io.out);
        return 0;
    }
    const { command, args, positionals } = parse(argv);
    if (args.help) {
        help(command, io.out);
        return 0;
    }
    if (command === "--broker") {
        await serve(required(args, "root"), required(args, "state-file"));
        return 0;
    }
    if (![
        "setup",
        "request",
        "evaluate",
        "test",
        "watch",
        "unwatch",
        "input",
    ].includes(command) &&
        positionals.length &&
        !Object.hasOwn(fridaCommandOptions, command) &&
        !Object.hasOwn(workflowCommandOptions, command))
        throw new CommandError("INVALID_ARGUMENT", `Unexpected positional argument for ${command}: ${positionals[0]}. Select a session with --session NAME; program arguments use --args-json ARRAY.`);
    if (command === "request" && positionals.length > 1)
        throw new CommandError("INVALID_ARGUMENT", "request takes one DAP method. Pass its arguments with --arguments JSON.");
    const root = findRoot(), session = args.session ?? "default", suffix = (session === "default" ? "" : ` --session ${session}`) +
        (args.json ? " --json" : "");
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(session))
        throw new CommandError("INVALID_ARGUMENT", "Invalid session name: use letters, numbers, dot, underscore or dash (1–64 characters)");
    const timeout = number(args, "timeout", 30, 1, 300);
    const startsSession = [
        "launch",
        "attach",
        "test",
        "restart",
        "reconnect",
        "remote-attach",
    ].includes(command) ||
        (command === "profile" && positionals[0] === "run");
    const guide = args.json ? io.err : io.out;
    const print = (value) => {
        if (!args.raw) {
            if (command === "snapshot-save" && !args.fields) {
                const { nodes, frames, stop, ...metadata } = value;
                value = {
                    ...metadata,
                    nodeCount: nodes.length,
                    gapCount: metadata.gaps.length,
                    gaps: metadata.gaps.slice(0, 20),
                    ...(metadata.gaps.length > 20 ? { gapsTruncated: true } : {}),
                };
            }
            const summary = ({ capabilities, ...session }) => session;
            if (startsSession)
                value = summary(value);
            if (command === "sessions")
                value = value.map(summary);
            if (["doctor", "status"].includes(command))
                value = { ...value, sessions: value.sessions.map(summary) };
            if (command === "events")
                value = value.map((event) => {
                    if (event.event !== "terminated")
                        return event;
                    const { statistics, ...result } = event;
                    if (event.body &&
                        typeof event.body === "object" &&
                        !Array.isArray(event.body)) {
                        const { statistics, $__lldb_statistics, ...body } = event.body;
                        result.body = body;
                    }
                    return result;
                });
        }
        if (args.fields) {
            const failure = value?.error;
            value = selectFields(value, args.fields);
            if (failure &&
                !args.fields.some((field) => field === "error" || field.startsWith("error.")))
                value.error = failure;
        }
        io.out(typeof value === "string"
            ? value
            : JSON.stringify(value, null, args.json ? undefined : 2));
    };
    const active = async (operation, parameters = {}) => {
        const result = await call(root, operation, { session, ...parameters }, false);
        if (result === undefined)
            throw new CommandError("SESSION_NOT_FOUND", `No session ${session}. Launch or attach first.`, "codex-dap doctor --json");
        return result;
    };
    const request = async (method, parameters = {}) => {
        if (!readOnly.has(method))
            apply(args, argv);
        return active("request", {
            method,
            arguments: parameters,
            timeout,
        });
    };
    if (command === "session") {
        if (!args.stdio || positionals.length)
            throw new Error("Use session --stdio");
        await serveJsonl(process.stdin, (line) => new Promise((done, fail) => process.stdout.write(line + "\n", (error) => error ? fail(error) : done())), run);
        return 0;
    }
    if (command === "recipe" || command === "batch") {
        if (positionals.length !== (command === "recipe" ? 1 : 0))
            throw new Error("recipe needs one file; batch uses --input FILE");
        const steps = loadFlow(command === "recipe" ? positionals[0] : required(args, "input"), command === "batch");
        if (!args.apply) {
            print({ preview: true, steps, cleanup: !args["keep-sessions"] });
            return 0;
        }
        const owner = randomUUID();
        let result;
        try {
            result = await runFlow(steps, (argv, output) => run(argv, { ...output, owner }), {
                apply: true,
                continueOnError: !!args["continue-on-error"],
                raw: !!args.raw,
                timeout,
            }, (cmd) => commandOptions[cmd]?.includes("apply"));
        }
        finally {
            if (!args["keep-sessions"])
                await call(root, "workflow-cleanup", { owner }, false);
        }
        print(result);
        return result.success ? 0 : 1;
    }
    if (Object.hasOwn(workflowCommandOptions, command)) {
        const parameters = workflowParameters(command, args, positionals);
        if (io.owner)
            parameters.owner = io.owner;
        if (workflowMutates(command, parameters.action))
            apply(args, argv);
        print(await call(root, command, parameters));
        if (startsSession)
            guide(`Use codex-dap continue${suffix} --apply to complete configuration, then follow its event-wait command.`);
        return 0;
    }
    if (Object.hasOwn(fridaCommandOptions, command)) {
        const spec = fridaParameters(command, args, positionals);
        const result = await request(spec.method, spec.parameters);
        if (command === "memory-read" &&
            !args.raw &&
            typeof result.body?.data === "string") {
            const bytes = Buffer.from(result.body.data, "base64"), format = args.format || "hex";
            result.body = {
                address: result.body.address,
                unreadableBytes: result.body.unreadableBytes,
                bytesRead: bytes.length,
                format,
                value: bytes.toString(format === "hex" ? "hex" : format === "utf8" ? "utf8" : "base64"),
            };
        }
        print(result);
        return 0;
    }
    if (command === "snapshot" || command === "run-to") {
        if (command === "run-to")
            apply(args, argv);
        const parameters = {
            timeout,
            levels: integer(args, "levels", 5, 1, 50),
            limit: integer(args, "limit", args.raw ? 0 : 20, 0),
            raw: !!args.raw,
        };
        if (command === "snapshot" && args["thread-id"] !== undefined)
            parameters.threadId = integer(args, "thread-id");
        if (command === "run-to") {
            parameters.source = { path: resolve(required(args, "file")) };
            parameters.line =
                integer(args, "line", undefined, 1) ?? Number(required(args, "line"));
            parameters.column = integer(args, "column", undefined, 1);
            parameters.wait = number(args, "wait", 10, 0, 60);
        }
        print(await active(command, parameters));
        return 0;
    }
    if (["watch", "watches", "unwatch"].includes(command)) {
        if (command !== "watches")
            apply(args, argv);
        const parameters = { timeout };
        if (command === "watch") {
            if (args.address !== undefined
                ? positionals.length !== 0
                : positionals.length !== 1 || !positionals[0].trim())
                throw new CommandError("INVALID_ARGUMENT", "watch takes one variable name; use --variables-reference for its parent scope/object");
            if (args.address !== undefined) {
                if (!/^0x[0-9a-f]+$/i.test(args.address) ||
                    args["variables-reference"] !== undefined ||
                    args["frame-id"] !== undefined)
                    throw new CommandError("INVALID_ARGUMENT", "--address needs a hexadecimal address; omit frame/scope options");
                const size = integer(args, "size", 4, 1, 8);
                if (![1, 2, 4, 8].includes(size))
                    throw new CommandError("INVALID_ARGUMENT", "Watch size must be 1,2,4 or 8 bytes");
                parameters.memoryReference = args.address;
                parameters.bytes = size;
                parameters.name = `${args.address}:${size}`;
            }
            else {
                if (args.size !== undefined)
                    throw new CommandError("INVALID_ARGUMENT", "--size requires --address");
                parameters.name = positionals[0];
            }
            parameters.variablesReference = integer(args, "variables-reference", undefined, 1);
            parameters.frameId = integer(args, "frame-id");
            parameters.accessType = args.access || "write";
            parameters.condition = args.condition;
            parameters.hitCondition = args["hit-condition"];
            if (args.wait !== undefined)
                parameters.wait = number(args, "wait", 10, 0, 60);
            parameters.levels = integer(args, "levels", 5, 1, 50);
            parameters.limit = integer(args, "limit", args.raw ? 0 : 20, 0);
            parameters.raw = !!args.raw;
        }
        if (command === "unwatch") {
            if (positionals.length > 1)
                throw new CommandError("INVALID_ARGUMENT", "unwatch takes one watch ID or --all");
            parameters.id = positionals[0];
            parameters.all = !!args.all;
        }
        const result = await active(command, parameters);
        if (!args.raw) {
            const clean = ({ dataId, ...watch }) => watch;
            if (command === "watches")
                print(result.map(clean));
            else if (result.body?.watch)
                print({
                    ...result,
                    body: { ...result.body, watch: clean(result.body.watch) },
                });
            else
                print(result);
        }
        else
            print(result);
        return 0;
    }
    if (["terminal", "input", "resize"].includes(command)) {
        const parameters = { terminalId: args["terminal-id"] };
        if (command !== "terminal")
            apply(args, argv);
        if (command === "input") {
            if (positionals.length > 1 || (!positionals.length && !args.eof))
                throw new CommandError("INVALID_ARGUMENT", "input takes one text argument or --eof");
            Object.assign(parameters, {
                text: positionals[0],
                newline: !args["no-newline"],
                eof: !!args.eof,
            });
        }
        if (command === "resize") {
            parameters.columns = Number(required(args, "columns"));
            parameters.rows = Number(required(args, "rows"));
            for (const key of ["columns", "rows"])
                parameters[key] = integer(args, key, undefined, 1, 1000);
        }
        print(await active(command, parameters));
        return 0;
    }
    if (command === "setup") {
        const languages = positionals
            .flatMap((value) => value.split(/[,，]/))
            .map((value) => value.trim())
            .filter(Boolean);
        if (!languages.length)
            throw new CommandError("INVALID_ARGUMENT", `Specify languages: ${[...Object.keys(languageAdapters), "terminal"].join(", ")}`);
        let missing = false;
        const results = [];
        for (const language of languages) {
            const result = setup(language, root, args);
            results.push({ language, ...result });
            if (args.json) {
                missing ||= !result.available;
                continue;
            }
            if (result.available) {
                io.out(language.toLowerCase() === "terminal"
                    ? `terminal: PTY backend available at ${result.path}`
                    : `${language}: registered ${result.name} at ${result.command}\nConfig: ${result.path}`);
                if (language.toLowerCase() === "rust" && result.name === "lldb-dap")
                    io.out('Rust expressions depend on LLDB language support; test evaluate before using conditions. Inspect variables/field paths or use hitCondition when methods fail. For missing dependency locals inspect cargo build -vv; enable full debug info, e.g. cargo --config "profile.dev.package.parser.debug=2" build.');
            }
            else {
                missing = true;
                io.out(`${language}: ${result.name} is missing.\n${result.commands.map((value) => `  Install: ${value}`).join("\n")}\n  Official docs: ${result.docs}\n  Rerun codex-dap setup ${language} after installation.`);
            }
        }
        if (args.json) {
            if (missing)
                writeError(new CommandError("ADAPTER_UNAVAILABLE", `Missing adapters: ${results
                    .filter((result) => !result.available)
                    .map((result) => result.language)
                    .join(", ")}. Follow data[].commands and rerun setup.`, "codex-dap setup --help", results), argv, io);
            else
                print(results);
        }
        return missing ? 1 : 0;
    }
    if (["status", "doctor", "sessions"].includes(command)) {
        const sessions = (await call(root, "sessions", {}, false)) || [];
        if (command === "sessions") {
            print(sessions);
            return 0;
        }
        const adapters = Object.entries(loadConfig(root)).map(([name, config]) => {
            const adapter = resolveAdapter(name, config, root);
            return {
                name,
                command: config.command,
                resolved: adapter?.resolvedCommand || null,
                available: Boolean(adapter),
                languages: config.languages,
                transport: config.transport || "stdio",
            };
        });
        const status = {
            cli: {
                version,
                executable: resolve(process.argv[1]),
                runtime: process.execPath,
            },
            workspace: root,
            adapters,
            sessions,
        };
        const unavailable = command === "doctor" && !adapters.some((adapter) => adapter.available);
        if (args.json && unavailable) {
            if (!args.raw)
                status.sessions = sessions.map(({ capabilities, ...session }) => session);
            writeError(new CommandError("ADAPTER_UNAVAILABLE", "No configured adapters are available. Choose the required language with setup.", "codex-dap setup --help", status), argv, io);
        }
        else if (args.json || args.raw)
            print(status);
        else {
            io.out(`CLI: codex-dap ${version} (${status.cli.executable})\nWorkspace: ${root}\nAdapters:`);
            for (const adapter of adapters)
                io.out(`  ${adapter.name}: ${adapter.available ? "available" : "missing"}${adapter.resolved ? ` (${adapter.resolved})` : ""}`);
            io.out(`Sessions: ${sessions.length}`);
            for (const item of sessions)
                io.out(`  ${item.name}: ${item.adapter} (${item.mode}), ${item.state}; adapterAlive=${item.adapterAlive}`);
        }
        return unavailable ? 1 : 0;
    }
    if (command === "launch" || command === "attach" || command === "test") {
        apply(args, argv);
        const payload = {
            owner: io.owner,
            session,
            adapter: args.adapter,
            cwd: args.cwd ? resolve(args.cwd) : root,
            timeout,
            followChildren: !!args["follow-children"],
            terminal: args.terminal,
            columns: integer(args, "columns", undefined, 1, 1000),
            rows: integer(args, "rows", undefined, 1, 1000),
        };
        if (command === "launch" || command === "test") {
            if (command === "test") {
                const [runner, selector] = positionals;
                if (positionals.length !== 2 ||
                    !["pytest", "cargo", "vitest"].includes(runner) ||
                    !selector.trim())
                    throw new CommandError("INVALID_ARGUMENT", "Use test <pytest|cargo|vitest> SELECTOR");
                if ((runner !== "cargo" &&
                    (args.package !== undefined ||
                        args.lib ||
                        args["test-target"] !== undefined)) ||
                    (runner !== "vitest" && args.name !== undefined) ||
                    (args.lib && args["test-target"] !== undefined))
                    throw new CommandError("INVALID_ARGUMENT", "Cargo flags apply to cargo; --lib and --test-target are exclusive; --name applies to vitest");
                payload.test = {
                    runner,
                    selector,
                    package: args.package,
                    lib: !!args.lib,
                    target: args["test-target"],
                    name: args.name,
                };
            }
            else {
                if ((args.program === undefined) === (args.module === undefined))
                    throw new CommandError("INVALID_ARGUMENT", "Choose exactly one of --program FILE or --module NAME");
                if (args.module !== undefined)
                    payload.module = required(args, "module");
                else
                    payload.program = resolve(expand(required(args, "program")));
            }
            payload.launchArguments = object(args["launch-json"], "--launch-json");
            if (args["args-json"] !== undefined) {
                payload.programArgs = array(args["args-json"], "--args-json");
                if (payload.programArgs.some((value) => typeof value !== "string"))
                    throw new CommandError("INVALID_ARGUMENT", "--args-json must contain strings");
            }
            if (payload.test) {
                payload.test.args = payload.programArgs || [];
                delete payload.programArgs;
            }
        }
        else {
            if ((args.pid === undefined) === (args.port === undefined))
                throw new CommandError("INVALID_ARGUMENT", "Choose exactly one of --pid or --port");
            if (args.host !== undefined && args.port === undefined)
                throw new CommandError("INVALID_ARGUMENT", "--host requires --port; PID attach targets a local process");
            payload.pid = integer(args, "pid", undefined, 1);
            payload.port = integer(args, "port", undefined, 1, 65535);
            if (payload.pid !== undefined) {
                try {
                    process.kill(payload.pid, 0);
                }
                catch (error) {
                    const code = error.code;
                    if (code === "ESRCH")
                        throw new CommandError("INVALID_ARGUMENT", `Process ${payload.pid} does not exist. Start the target, then attach to its current PID.`);
                    if (code !== "EPERM")
                        throw error;
                }
            }
            payload.host = args.host || "127.0.0.1";
            payload.attachArguments = object(args["attach-json"], "--attach-json");
        }
        print(await call(root, command, payload));
        guide(`Set breakpoints, then use codex-dap continue${suffix} --apply to complete configuration. Follow its event-wait command.`);
        return 0;
    }
    if (command === "events") {
        print(await active("events", {
            after: integer(args, "after", 0),
            event: args.event || [],
            wait: number(args, "wait", 0, 0, 60),
        }));
        return 0;
    }
    if (command === "output") {
        print(await active("output", {
            limit: integer(args, "limit", 100, 1, 300),
        }));
        return 0;
    }
    if (command === "terminate" || command === "shutdown") {
        apply(args, argv);
        print((await call(root, command, { session }, false)) ||
            (command === "shutdown"
                ? { ok: true }
                : { terminated: false, session }));
        return 0;
    }
    if (command === "request") {
        if (!positionals[0])
            throw new CommandError("INVALID_ARGUMENT", "Specify a DAP method");
        print(await request(positionals[0], object(args.arguments, "--arguments")));
        return 0;
    }
    let method = {
        "stack-trace": "stackTrace",
        "step-over": "next",
        "step-in": "stepIn",
        "step-out": "stepOut",
        "set-breakpoints": "setBreakpoints",
        "breakpoint-locations": "breakpointLocations",
    }[command] || command;
    const parameters = {};
    if (args["thread-id"] !== undefined)
        parameters.threadId = integer(args, "thread-id");
    if (method === "stackTrace") {
        parameters.startFrame = integer(args, "start-frame", 0, 0);
        parameters.levels = integer(args, "levels", 5, 1);
    }
    if (command === "scopes")
        parameters.frameId =
            integer(args, "frame-id") ?? Number(required(args, "frame-id"));
    const variableStart = command === "variables" ? integer(args, "start", 0) : 0;
    const variableLimit = command === "variables" ? integer(args, "limit", args.raw ? 0 : 20) : 0;
    if (command === "variables")
        parameters.variablesReference =
            integer(args, "variables-reference") ??
                Number(required(args, "variables-reference"));
    if (command === "evaluate") {
        if (!positionals.length)
            throw new CommandError("INVALID_ARGUMENT", "Specify an expression");
        parameters.expression = positionals.join(" ");
        if (args["frame-id"] !== undefined)
            parameters.frameId = integer(args, "frame-id");
        parameters.context = args.context || "watch";
    }
    if (command === "set-breakpoints" || command === "breakpoint-locations") {
        parameters.source = { path: resolve(required(args, "file")) };
        if (command === "set-breakpoints") {
            if ((args.lines === undefined) ===
                (args["breakpoints-json"] === undefined))
                throw new CommandError("INVALID_ARGUMENT", "Choose exactly one of --lines LINE... or --breakpoints-json ARRAY. Pass an empty --lines list to clear this file's breakpoints.");
            parameters.breakpoints =
                args["breakpoints-json"] !== undefined
                    ? array(args["breakpoints-json"], "--breakpoints-json")
                    : (args.lines || []).map((line) => ({
                        line: integer({ line }, "line", undefined, 1),
                    }));
            if (parameters.breakpoints.some((bp) => !bp || typeof bp !== "object" || Array.isArray(bp)))
                throw new CommandError("INVALID_ARGUMENT", "Each breakpoint must be an object");
            for (const bp of parameters.breakpoints) {
                if (!Number.isSafeInteger(bp.line) || bp.line < 1)
                    throw new CommandError("INVALID_ARGUMENT", "Each breakpoint line must be a positive integer");
                if (bp.column !== undefined &&
                    (!Number.isSafeInteger(bp.column) || bp.column < 1))
                    throw new CommandError("INVALID_ARGUMENT", "Each breakpoint column must be a positive integer");
            }
        }
        else {
            parameters.line =
                integer(args, "line", undefined, 1) ?? Number(required(args, "line"));
            parameters.endLine = integer(args, "end-line", parameters.line, parameters.line);
        }
    }
    let result = await request(method, parameters);
    let shortened = false;
    const preview = (value, key) => {
        const result = previewValue(value, key, args.raw);
        shortened ||= result !== value;
        return result;
    };
    if (command === "variables" && Array.isArray(result.body?.variables)) {
        const variables = result.body.variables;
        // Page the complete reply so adapters that ignore DAP ranges still work.
        const page = variables
            .slice(variableStart, variableLimit ? variableStart + variableLimit : undefined)
            .map((value) => preview(value, "value"));
        result = { ...result, body: { ...result.body, variables: page } };
        if (variableStart || variables.length > page.length || shortened)
            result.preview = {
                start: variableStart,
                shown: page.length,
                total: variables.length,
                truncated: true,
            };
    }
    if (command === "evaluate" && result.body)
        result = { ...result, body: preview(result.body, "result") };
    if (!args.json)
        print(result);
    const frame = result.body?.stackFrames?.[0];
    if (command === "stack-trace" && Number.isSafeInteger(frame?.id))
        guide(`Inspect frame ${frame.id}: codex-dap scopes${suffix} --frame-id ${frame.id}`);
    if (command === "stack-trace" && result.body?.stackFrames?.length) {
        const next = parameters.startFrame + result.body.stackFrames.length;
        if (result.body.totalFrames > next)
            guide(`More frames: codex-dap stack-trace${suffix}${Number.isSafeInteger(result.threadId) ? ` --thread-id ${result.threadId}` : ""} --start-frame ${next} --levels ${parameters.levels}`);
    }
    if (command === "scopes" && Array.isArray(result.body?.scopes)) {
        const scopes = result.body.scopes.filter((scope) => Number.isSafeInteger(scope?.variablesReference) &&
            scope.variablesReference > 0);
        const scope = scopes.find((scope) => scope.presentationHint === "locals" || /local/i.test(scope.name)) || scopes[0];
        if (scope)
            guide(`Read ${scope.name}: codex-dap variables${suffix} --variables-reference ${scope.variablesReference}`);
    }
    if (command === "variables" && Array.isArray(result.body?.variables))
        for (const variable of result.body.variables
            .filter((value) => Number.isSafeInteger(value?.variablesReference) &&
            value.variablesReference > 0)
            .slice(0, 1))
            guide(`Expand ${String(variable.name).slice(0, 80)}: codex-dap variables${suffix} --variables-reference ${variable.variablesReference}`);
    if (command === "variables" && result.body?.variables?.length === 0)
        guide(result.preview?.total
            ? `No variables at offset ${variableStart} (${result.preview.total} total). Retry codex-dap variables${suffix} --variables-reference ${parameters.variablesReference} --start 0.`
            : "No child variables returned. Use a reference from the current stop's scopes, variables or evaluation result.");
    if (command === "variables" &&
        result.preview &&
        variableStart + result.preview.shown < result.preview.total)
        guide(`More variables: codex-dap variables${suffix} --variables-reference ${parameters.variablesReference} --start ${variableStart + result.preview.shown} --limit ${variableLimit}${args.raw ? " --raw" : ""}`);
    if (shortened)
        guide(command === "variables"
            ? `Full values: codex-dap variables${suffix} --variables-reference ${parameters.variablesReference} --start ${variableStart} --limit ${variableLimit} --raw`
            : `Full result: codex-dap evaluate${suffix}${parameters.frameId === undefined ? "" : ` --frame-id ${parameters.frameId}`} --context ${quote(parameters.context)} --apply --raw -- ${quote(parameters.expression)}`);
    if (command === "evaluate" &&
        Number.isSafeInteger(result.body?.variablesReference) &&
        result.body.variablesReference > 0)
        guide(`Expand result: codex-dap variables${suffix} --variables-reference ${result.body.variablesReference}`);
    if (command === "set-breakpoints") {
        const unverified = result.body?.breakpoints?.filter((bp) => bp.verified === false) ||
            [];
        if (unverified.length) {
            guide("Unverified breakpoints: inspect their messages and source/debug symbols; check later breakpoint events.");
            let actual;
            try {
                actual = realpath(parameters.source.path);
            }
            catch (error) {
                if (!["ENOENT", "ENOTDIR"].includes(error.code || ""))
                    throw error;
            }
            if (actual && actual !== parameters.source.path)
                guide(`Canonical-path retry: codex-dap set-breakpoints${suffix} --file ${quote(actual)} --breakpoints-json ${quote(JSON.stringify(parameters.breakpoints))} --apply`);
        }
    }
    if (result.afterCursor !== undefined) {
        if (result.requestSent === false)
            guide("Configuration completed; inspect the first stop or exit before another execution request. A requested step has not run: repeat it after the target stops.");
        guide(`Run codex-dap events${suffix} --after ${result.afterCursor} --event stopped exited terminated${result.followChildren ? " childStopped childError" : ""} --wait 10. After a stop refresh stack and scopes before reading variables.`);
        if (command === "continue")
            guide(`Use codex-dap output${suffix} to read program output.`);
    }
    if (args.json)
        print(result);
    return 0;
}
if (resolve(process.argv[1] || "") === fileURLToPath(import.meta.url) ||
    (() => {
        try {
            return realpath(process.argv[1]) === fileURLToPath(import.meta.url);
        }
        catch {
            return false;
        }
    })()) {
    run()
        .then((code) => {
        process.exitCode = code;
    })
        .catch((error) => {
        writeError(error, process.argv.slice(2));
        process.exitCode = 1;
    });
}
