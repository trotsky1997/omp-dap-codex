import { CommandError, errorDetails } from "./errors.js";
export function bounded(value, fallback, min, max) {
    const n = value === undefined ? fallback : Number(value);
    if (!Number.isSafeInteger(n) || n < min || n > max)
        throw new CommandError("INVALID_ARGUMENT", `Expected an integer in ${min}–${max}`);
    return n;
}
function reader(session, timeout) {
    const revision = session.stateRevision, deadline = Date.now() + timeout;
    return async (method, args) => {
        const check = () => {
            if (session.state !== "stopped")
                throw new CommandError("NOT_STOPPED", "Inspection requires a stopped target");
            if (session.stateRevision !== revision)
                throw new CommandError("SNAPSHOT_CHANGED", "Target changed during inspection; retry at the current stop");
        };
        check();
        if (Date.now() >= deadline)
            throw new CommandError("DAP_REQUEST_TIMEOUT", "Inspection deadline expired");
        const result = await session.control(method, args, deadline - Date.now());
        check();
        return result.body || {};
    };
}
const pointer = (name) => name.replace(/~/g, "~0").replace(/\//g, "~1");
export async function capture(session, args, timeout) {
    const depth = bounded(args.depth, 2, 0, 8), limit = bounded(args.limit, 20, 1, 1000), budget = bounded(args.nodes, 200, 1, 5000);
    const read = reader(session, timeout), nodes = [], gaps = [];
    const threadId = args.threadId ?? session.latestStateEvent?.body?.threadId;
    const stack = await read("stackTrace", {
        threadId,
        startFrame: 0,
        levels: 5,
    });
    if (!Array.isArray(stack.stackFrames))
        throw new Error("Invalid stackFrames response");
    const frames = stack.stackFrames.map(({ id, ...frame }) => frame);
    const frame = stack.stackFrames[0];
    const walk = async (reference, path, level, ancestors) => {
        if (level > depth || ancestors.has(reference) || nodes.length >= budget) {
            gaps.push(path);
            return;
        }
        const body = await read("variables", {
            variablesReference: reference,
            start: 0,
            count: limit + 1,
        });
        if (!Array.isArray(body.variables))
            throw new Error("Invalid variables response");
        const seen = new Set();
        for (const variable of body.variables.slice(0, limit)) {
            if (nodes.length >= budget) {
                gaps.push(path);
                break;
            }
            const key = `${path}/${pointer(String(variable.name))}`;
            if (seen.has(key)) {
                gaps.push(key);
                continue;
            }
            seen.add(key);
            const value = String(variable.value ?? ""), truncated = value.length > 512;
            nodes.push({
                path: key,
                value: value.slice(0, 512),
                type: variable.type,
                ...(truncated ? { truncated: true } : {}),
            });
            if (truncated)
                gaps.push(key);
            if (variable.variablesReference > 0)
                await walk(variable.variablesReference, key, level + 1, new Set([...ancestors, reference]));
        }
        if (body.variables.length > limit || body.variables.length === limit + 1)
            gaps.push(path);
    };
    if (frame) {
        const scopes = (await read("scopes", { frameId: frame.id })).scopes;
        if (!Array.isArray(scopes))
            throw new Error("Invalid scopes response");
        const locals = scopes.filter((scope) => scope.presentationHint === "locals" ||
            /^locals?(?::|$)/i.test(scope.name));
        const selected = locals.length
            ? locals
            : scopes.filter((scope) => !scope.expensive).slice(0, 1);
        for (const scope of selected.slice(0, 10))
            if (scope.variablesReference > 0)
                await walk(scope.variablesReference, `/${pointer(scope.name)}`, 0, new Set());
    }
    return {
        session: session.name,
        stopId: session.stateRevision,
        capturedAt: new Date().toISOString(),
        stop: session.latestStateEvent?.body,
        frames,
        nodes,
        gaps: [...new Set(gaps)].sort(),
        complete: gaps.length === 0,
    };
}
export function diffSnapshots(before, after, ignore = []) {
    const ignored = (path) => ignore.some((prefix) => path === prefix || path.startsWith(prefix + "/"));
    const left = new Map(before.nodes.map((n) => [n.path, n]));
    const right = new Map(after.nodes.map((n) => [n.path, n]));
    const gaps = [...(before.gaps || []), ...(after.gaps || [])];
    const uncertain = (path) => gaps.some((g) => !g || path === g || path.startsWith(g + "/"));
    const changes = [], unknown = [];
    for (const path of [...new Set([...left.keys(), ...right.keys()])].sort()) {
        if (ignored(path))
            continue;
        const a = left.get(path), b = right.get(path);
        if ((!a || !b) && uncertain(path)) {
            unknown.push(path);
            continue;
        }
        if (a?.value !== b?.value || a?.type !== b?.type)
            changes.push({
                path,
                kind: !a ? "added" : !b ? "removed" : "changed",
                before: a,
                after: b,
            });
        else if (a?.truncated || b?.truncated)
            unknown.push(path);
    }
    return {
        changes,
        unknown,
        complete: !gaps.some((g) => !ignored(g)),
        gaps: [...new Set(gaps)].filter((g) => !ignored(g)),
    };
}
export async function threadStacks(session, args, timeout) {
    const read = reader(session, timeout), limit = bounded(args.limit, 20, 1, 200), levels = bounded(args.levels, 5, 1, 100);
    const threads = (await read("threads", {})).threads;
    if (!Array.isArray(threads))
        throw new Error("Invalid threads response");
    const groups = new Map(), errors = [];
    for (const thread of threads.slice(0, limit)) {
        try {
            const body = await read("stackTrace", {
                threadId: thread.id,
                startFrame: 0,
                levels,
            });
            if (!Array.isArray(body.stackFrames))
                throw new Error("Invalid stackFrames response");
            const frames = body.stackFrames.map(({ id, ...frame }) => frame);
            const key = JSON.stringify(frames.map((f) => [
                f.name,
                f.source?.path,
                f.line,
                f.column,
                f.instructionPointerReference,
            ]));
            const group = groups.get(key) || {
                threads: [],
                frames,
                totalFrames: body.totalFrames,
            };
            group.threads.push(thread);
            groups.set(key, group);
        }
        catch (error) {
            if (["SNAPSHOT_CHANGED", "NOT_STOPPED", "DAP_REQUEST_TIMEOUT"].includes(errorDetails(error).code))
                throw error;
            errors.push({ thread, error: errorDetails(error) });
        }
    }
    return {
        groups: [...groups.values()],
        errors,
        totalThreads: threads.length,
        shown: Math.min(limit, threads.length),
        truncated: threads.length > limit,
    };
}
export async function exceptionReport(session, timeout) {
    if (session.state !== "stopped")
        throw new CommandError("NOT_STOPPED", "Exception inspection requires a stopped target", `codex-dap events --session ${session.name} --after ${session.cursor ?? 0} --event stopped exited terminated --wait 10 --json`);
    const reason = session.latestStateEvent?.body?.reason;
    if (reason !== "exception")
        throw new CommandError("NOT_EXCEPTION_STOP", `The current stop is ${reason || "unknown"}; exception inspection requires an exception stop. Use snapshot to inspect this stop.`, `codex-dap snapshot --session ${session.name} --json`, { reason, stopId: session.stateRevision });
    const read = reader(session, timeout), threadId = session.latestStateEvent?.body?.threadId;
    let info;
    try {
        info = await read("exceptionInfo", { threadId });
    }
    catch (error) {
        if (["SNAPSHOT_CHANGED", "NOT_STOPPED"].includes(errorDetails(error).code))
            throw error;
        info = { error: errorDetails(error) };
    }
    return {
        info,
        snapshot: await capture(session, { threadId, depth: 1, nodes: 60, limit: 10 }, timeout),
    };
}
