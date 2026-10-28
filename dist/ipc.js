import { createConnection, createServer } from "node:net";
import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile, rename, unlink, rm, chmod, } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Broker } from "./broker.js";
import { CommandError, errorDetails } from "./errors.js";
import { packageRoot, stateHome, version } from "./config.js";
const limit = 16 * 1024 * 1024;
export function stateFile(root) {
    return join(stateHome(), createHash("sha256").update(root).digest("hex").slice(0, 20), "broker.json");
}
async function readState(path) {
    try {
        const state = JSON.parse(await readFile(path, "utf8"));
        if (!state ||
            typeof state !== "object" ||
            Array.isArray(state) ||
            !Number.isInteger(state.port) ||
            state.port < 1 ||
            state.port > 65535 ||
            typeof state.token !== "string" ||
            !state.token)
            return;
        return state;
    }
    catch {
        return;
    }
}
async function send(state, operation, args = {}) {
    return new Promise((resolve, reject) => {
        const socket = createConnection({ host: "127.0.0.1", port: state.port });
        let data = Buffer.alloc(0);
        socket.setTimeout(Math.max(15000, Number(args.timeout || 30) *
            (["test", "restart", "reconnect", "remote-attach"].includes(operation) ||
                (operation === "profile" && args.action === "run")
                ? 3
                : 1) *
            1000 +
            15000, Number(args.wait || 0) * 1000 + 10000));
        socket.once("connect", () => socket.write(JSON.stringify({ token: state.token, operation, arguments: args }) +
            "\n"));
        socket.on("error", reject);
        socket.once("timeout", () => socket.destroy(new Error("Local DAP broker request timed out")));
        socket.once("end", () => {
            if (!data.includes(10))
                reject(new Error("Local DAP broker closed before its response"));
        });
        socket.on("data", (chunk) => {
            data = Buffer.concat([data, chunk]);
            if (data.length > limit)
                return socket.destroy(new Error("Local broker response exceeds 16 MiB"));
            const end = data.indexOf(10);
            if (end < 0)
                return;
            socket.destroy();
            try {
                const response = JSON.parse(data.subarray(0, end).toString());
                if (!response ||
                    typeof response !== "object" ||
                    Array.isArray(response) ||
                    typeof response.ok !== "boolean")
                    throw new CommandError("IPC_INVALID_RESPONSE", "Invalid local broker response envelope", "codex-dap shutdown --apply --json");
                if (!response.ok) {
                    const detail = response.error;
                    const valid = detail &&
                        typeof detail.code === "string" &&
                        typeof detail.message === "string" &&
                        (detail.nextCommand === null ||
                            typeof detail.nextCommand === "string");
                    const error = valid
                        ? new CommandError(detail.code, detail.message, detail.nextCommand, detail.data)
                        : new CommandError("IPC_INVALID_RESPONSE", "Invalid local broker error response. Finish old sessions and shut down the workspace broker before using this CLI version.", "codex-dap shutdown --apply --json");
                    error.name = "BrokerError";
                    reject(error);
                }
                else
                    resolve(response.result);
            }
            catch (error) {
                reject(error);
            }
        });
    });
}
export async function call(root, operation, args = {}, start = true) {
    const path = stateFile(root), state = await readState(path);
    if (state) {
        try {
            return await send(state, operation, args);
        }
        catch (error) {
            if (error?.name === "BrokerError" ||
                !["ECONNREFUSED", "ENOENT"].includes(error.code || ""))
                throw error;
        }
    }
    if (!start)
        return;
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const lock = path + ".lock";
    const deadline = Date.now() + 15000;
    while (true) {
        try {
            await mkdir(lock);
            break;
        }
        catch (error) {
            if (error.code !== "EEXIST")
                throw error;
            if (Date.now() >= deadline)
                throw new Error(`Broker startup lock is busy: ${lock}. Check for an interrupted startup.`);
            await sleep(50);
        }
    }
    try {
        const current = await readState(path);
        if (current) {
            try {
                await send(current, "ping");
                return await send(current, operation, args);
            }
            catch (error) {
                if (!["ECONNREFUSED", "ENOENT"].includes(error.code || ""))
                    throw error;
            }
        }
        const child = spawn(process.execPath, [
            join(packageRoot, "dist/cli.js"),
            "--broker",
            "--root",
            root,
            "--state-file",
            path,
        ], { detached: true, stdio: "ignore", windowsHide: true });
        let startupError;
        child.once("error", (error) => {
            startupError = error;
        });
        child.once("exit", (code, signal) => {
            startupError ??= new Error(`codex-dap broker exited during startup (${signal || code})`);
        });
        child.unref();
        for (const started = Date.now(); Date.now() - started < 10000 && !startupError; await sleep(50)) {
            const current = await readState(path);
            if (!current)
                continue;
            try {
                await send(current, "ping");
                return await send(current, operation, args);
            }
            catch (error) {
                if (error.name === "BrokerError")
                    throw error;
            }
        }
        if (startupError)
            throw startupError;
        child.kill();
        throw new Error("codex-dap broker did not start within 10 seconds");
    }
    finally {
        await rm(lock, { recursive: true, force: true });
    }
}
export async function serve(root, path) {
    const token = randomBytes(32).toString("hex"), broker = new Broker(root);
    const sockets = new Set();
    const received = new Set();
    const server = createServer((socket) => {
        sockets.add(socket);
        socket.once("close", () => {
            sockets.delete(socket);
            received.delete(socket);
        });
        let data = Buffer.alloc(0), handled = false;
        socket.setTimeout(300000, () => socket.destroy());
        socket.on("error", () => { });
        socket.on("data", async (chunk) => {
            if (handled)
                return;
            data = Buffer.concat([data, chunk]);
            if (data.length > limit) {
                handled = true;
                socket.end(JSON.stringify({
                    ok: false,
                    error: errorDetails(new Error("Local request exceeds 16 MiB")),
                }) + "\n");
                return;
            }
            const end = data.indexOf(10);
            if (end < 0)
                return;
            handled = true;
            received.add(socket);
            let shutdown = false;
            try {
                const request = JSON.parse(data.subarray(0, end).toString());
                const supplied = Buffer.from(typeof request.token === "string" ? request.token : "");
                if (supplied.length !== token.length ||
                    !timingSafeEqual(supplied, Buffer.from(token)))
                    throw new Error("Invalid local broker token");
                if (!request.arguments ||
                    typeof request.arguments !== "object" ||
                    Array.isArray(request.arguments))
                    throw new Error("Local arguments must be an object");
                const result = await broker.call(request.operation, request.arguments);
                const response = JSON.stringify({ ok: true, result });
                if (Buffer.byteLength(response) > limit)
                    throw new Error("Local response exceeds 16 MiB");
                socket.end(response + "\n");
                shutdown = request.operation === "shutdown";
            }
            catch (error) {
                socket.end(JSON.stringify({ ok: false, error: errorDetails(error) }) + "\n");
            }
            if (shutdown) {
                server.close();
                for (const other of sockets)
                    if (!received.has(other))
                        other.destroy();
            }
        });
    });
    const temporary = path + `.${process.pid}.tmp`;
    const close = () => {
        void broker.call("shutdown").finally(() => {
            server.close();
            for (const socket of sockets)
                socket.destroy();
        });
    };
    try {
        await new Promise((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
        });
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        if (process.platform !== "win32")
            await chmod(dirname(path), 0o700);
        await writeFile(temporary, JSON.stringify({
            pid: process.pid,
            host: "127.0.0.1",
            port: server.address().port,
            token,
            version,
        }), { mode: 0o600 });
        await rename(temporary, path);
        process.once("SIGTERM", close);
        process.once("SIGINT", close);
        await new Promise((resolve) => server.once("close", resolve));
    }
    finally {
        process.off("SIGTERM", close);
        process.off("SIGINT", close);
        for (const socket of sockets)
            socket.destroy();
        if (server.listening)
            await new Promise((resolve) => server.close(() => resolve()));
        await rm(temporary, { force: true }).catch((error) => {
            if (error.code !== "ENOTDIR")
                throw error;
        });
        if ((await readState(path))?.pid === process.pid)
            await unlink(path).catch(() => { });
    }
}
