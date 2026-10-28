import { bounded } from "./inspection.js";
const session = ["session", "timeout"];
const inspect = [...session, "thread-id", "depth", "limit", "nodes"];
const remote = [
    ...session,
    "ssh",
    "vm",
    "container",
    "port",
    "remote-host",
    "remote-shell",
    "adapter",
    "protocol",
    "local-root",
    "remote-root",
    "local-file",
    "remote-file",
    "node",
    "attach-json",
    "apply",
];
export const workflowCommandOptions = {
    session: ["stdio"],
    batch: ["input", "apply", "continue-on-error", "timeout", "keep-sessions"],
    recipe: ["apply", "timeout", "keep-sessions"],
    "snapshot-save": [...inspect, "replace"],
    "snapshot-diff": [...inspect, "against", "ignore"],
    "snapshot-list": [],
    "snapshot-forget": ["apply"],
    "exception-filters": session,
    catch: [...session, "filters-json", "options-json", "auto", "apply"],
    exception: session,
    "threads-snapshot": [...session, "levels", "limit"],
    profile: [
        ...session,
        "file",
        "source-file",
        "replace",
        "pid",
        "port",
        "apply",
    ],
    restart: [...session, "apply"],
    reconnect: [...session, "pid", "port", "apply"],
    record: [
        ...session,
        "name",
        "file",
        "output",
        "kind",
        "event",
        "after",
        "limit",
        "max-bytes",
        "apply",
    ],
    "remote-attach": remote,
    "remote-check": remote.filter((key) => key !== "apply"),
};
export const workflowCommandUsage = {
    session: "session --stdio (JSONL: {id,argv,expect?}; one response per line; each mutating request needs --apply)",
    recipe: "recipe FILE [--apply] [--keep-sessions] (preview by default; {steps:[{id,argv,expect?}]}; cleans new sessions on success/failure)",
    batch: "batch --input FILE [--apply] [--continue-on-error] [--keep-sessions] (JSONL requests; cleans new sessions by default)",
    "snapshot-save": "snapshot-save NAME [--depth 2 --limit 20 --nodes 200 --replace] (private, materialized values)",
    "snapshot-diff": "snapshot-diff NAME [--against NAME] [--ignore /Locals/cache,/Locals/time] (compare to a saved or live snapshot)",
    "snapshot-list": "snapshot-list",
    "snapshot-forget": "snapshot-forget NAME --apply",
    "exception-filters": "exception-filters (discover adapter filter IDs)",
    catch: "catch --filters-json ARRAY [--options-json OBJECT] [--auto] --apply",
    exception: "exception (exceptionInfo with cause details and bounded user stack/locals; automatic capture available through catch --auto)",
    "threads-snapshot": "threads-snapshot [--limit 20 --levels 5] (stopped target; folds identical stacks and reports per-thread errors)",
    profile: "profile save|show|list|remove|run|import [NAME] [--file launch.json --source-file FILE --replace] [--apply] (private per-workspace profiles; import previews by default)",
    restart: "restart --apply (relaunch saved target; restores source/function/exception breakpoints and resolves named watches at the next stop)",
    reconnect: "reconnect [--pid PID --port PORT] --apply (detach and attach again, rebuilding an owned remote tunnel)",
    record: "record start|stop|status|query|export [--name NAME --file FILE --output FILE --kind KIND --event EVENT --after SEQ --limit 100 --max-bytes N] [--apply]",
    "remote-attach": "remote-attach --ssh HOST|--vm VM|--container NAME --port PORT [--protocol dap|inspector --adapter NAME --local-root DIR --remote-root DIR --local-file FILE --remote-file FILE --node PATH --attach-json OBJECT] --apply",
    "remote-check": "remote-check --ssh HOST|--vm VM|--container NAME --port PORT --local-file FILE --remote-file FILE [--node PATH --remote-shell posix|powershell] (compare SHA-256 using remote Node; VM must already be Running)",
};
export function workflowParameters(command, args, positionals) {
    const result = {
        session: args.session || "default",
        timeout: bounded(args.timeout, 30, 1, 300),
    };
    const aliases = {
        "thread-id": "threadId",
        "max-bytes": "maxBytes",
        "remote-host": "remoteHost",
        "remote-shell": "remoteShell",
        "local-root": "localRoot",
        "remote-root": "remoteRoot",
        "local-file": "localFile",
        "remote-file": "remoteFile",
        "source-file": "sourceFile",
        "attach-json": "attachArguments",
        "filters-json": "filters",
        "options-json": "options",
    };
    const numeric = new Set([
        "thread-id",
        "max-bytes",
        "limit",
        "nodes",
        "levels",
        "depth",
        "after",
        "port",
        "pid",
    ]);
    for (const key of workflowCommandOptions[command]) {
        if (args[key] === undefined)
            continue;
        let value = args[key];
        if (key.endsWith("-json")) {
            value = JSON.parse(value);
            if (!value || typeof value !== "object")
                throw new Error(`--${key} requires JSON`);
        }
        if (numeric.has(key))
            value = bounded(value, 0, key === "depth" || key === "after" ? 0 : 1, key === "port" ? 65535 : Number.MAX_SAFE_INTEGER);
        result[aliases[key] || key] = value;
    }
    result.raw = !!args.raw;
    if (command === "profile" || command === "record") {
        if (positionals.length > (command === "profile" ? 2 : 1))
            throw new Error("Unexpected positional argument");
        result.action = positionals[0];
        if (positionals[1])
            result.name = positionals[1];
    }
    else if (["snapshot-save", "snapshot-diff", "snapshot-forget"].includes(command)) {
        if (positionals.length !== 1)
            throw new Error(`${command} needs one snapshot name`);
        result.name = positionals[0];
    }
    else if (positionals.length)
        throw new Error(`Unexpected positional argument for ${command}`);
    if (command === "record" && Array.isArray(args.event)) {
        if (args.event.length !== 1)
            throw new Error("record --event needs one event");
        result.event = args.event[0];
    }
    if (args.ignore !== undefined)
        result.ignore = args.ignore.split(",").filter(Boolean);
    return result;
}
export function workflowMutates(command, action) {
    return ([
        "snapshot-forget",
        "catch",
        "restart",
        "reconnect",
        "remote-attach",
    ].includes(command) ||
        (command === "profile" && ["run", "remove"].includes(action || "")) ||
        (command === "record" && ["start", "stop", "export"].includes(action || "")));
}
