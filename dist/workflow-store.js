import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, renameSync, linkSync, readdirSync, unlinkSync, openSync, closeSync, statSync, } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { stateHome, version } from "./config.js";
import { CommandError } from "./errors.js";
export function safeName(value) {
    if (typeof value !== "string" || !/^[a-zA-Z0-9][\w.-]{0,63}$/.test(value))
        throw new CommandError("INVALID_ARGUMENT", "Name must start with a letter or digit and contain 1–64 letters, digits, dots, dashes or underscores");
    return value;
}
export function readJson(path, jsonc = false) {
    if (statSync(path).size > 8 * 1024 * 1024)
        throw new Error("JSON input exceeds 8 MiB");
    let source = readFileSync(path, "utf8");
    if (jsonc) {
        // Keep string contents intact while removing JSONC comments and trailing commas.
        source = source.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (part) => (part.startsWith('"') ? part : part.replace(/[^\r\n]/g, " ")));
        source = source.replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (part, tail) => tail || part);
    }
    return JSON.parse(source);
}
export class WorkflowStore {
    directory;
    constructor(root) {
        this.directory = join(stateHome(), "workflows", createHash("sha256").update(resolve(root)).digest("hex").slice(0, 24));
    }
    path(kind, name, suffix = ".json") {
        const dir = join(this.directory, kind);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        return join(dir, safeName(name) + suffix);
    }
    save(kind, name, value, replace = false) {
        const file = this.path(kind, name), temp = file + `.${randomUUID()}.tmp`, json = JSON.stringify(value);
        if (Buffer.byteLength(json) > 8 * 1024 * 1024)
            throw new CommandError("INPUT_TOO_LARGE", "Stored workflow data exceeds 8 MiB; reduce snapshot --nodes/--depth/--limit");
        try {
            writeFileSync(temp, json, { flag: "wx", mode: 0o600 });
            if (replace)
                renameSync(temp, file);
            else
                linkSync(temp, file);
        }
        finally {
            try {
                unlinkSync(temp);
            }
            catch { }
        }
    }
    load(kind, name) {
        return readJson(this.path(kind, name));
    }
    list(kind) {
        const dir = dirname(this.path(kind, "list"));
        return readdirSync(dir)
            .filter((f) => f.endsWith(".json"))
            .map((f) => f.slice(0, -5))
            .sort();
    }
    remove(kind, name) {
        unlinkSync(this.path(kind, name));
        return { removed: name };
    }
}
export function redact(value, key = "") {
    if (/^(env|environment|authorization|cookie|set-cookie|.*(?:password|secret|api.?key|token))$/i.test(key))
        return "[REDACTED]";
    if (Array.isArray(value))
        return value.map((v) => redact(v));
    if (value && typeof value === "object") {
        const sensitive = /(?:password|secret|api.?key|token|authorization|cookie)/i.test(String(value.name || value.path || ""));
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [
            k,
            sensitive && ["value", "result"].includes(k)
                ? "[REDACTED]"
                : redact(v, k),
        ]));
    }
    if (typeof value === "string")
        return value
            .replace(/(Bearer\s+)[\w.~-]+/gi, "$1[REDACTED]")
            .replace(/((?:APIKEY|API_KEY|TOKEN|PASSWORD|SECRET)\s*[=:]\s*)[^\s,;]+/gi, "$1[REDACTED]");
    return value;
}
export class Recording {
    owner;
    file;
    fd;
    bytes = 0;
    count = 0;
    reason;
    maxBytes;
    constructor(file, maxBytes, metadata) {
        this.file = file;
        this.maxBytes = maxBytes;
        this.owner = metadata.owner;
        this.fd = openSync(file, "wx", 0o600);
        this.add("header", { version, ...metadata });
    }
    add(kind, data) {
        if (this.fd === undefined)
            return;
        try {
            let body = redact(data), encoded = JSON.stringify(body);
            if (Buffer.byteLength(encoded) > 1024 * 1024)
                body = { truncated: true, originalBytes: Buffer.byteLength(encoded) };
            const line = JSON.stringify({
                seq: this.count + 1,
                time: new Date().toISOString(),
                kind,
                data: body,
            }) + "\n";
            if (this.bytes + Buffer.byteLength(line) > this.maxBytes - 512) {
                this.stop("byte-limit");
                return;
            }
            writeFileSync(this.fd, line);
            this.bytes += Buffer.byteLength(line);
            this.count++;
        }
        catch (error) {
            this.stop(`write-failed: ${String(error)}`);
        }
    }
    stop(reason = "stopped") {
        if (this.fd !== undefined) {
            const fd = this.fd;
            this.fd = undefined;
            this.reason = reason;
            try {
                const line = JSON.stringify({ seq: ++this.count, kind: "end", data: { reason } }) +
                    "\n";
                writeFileSync(fd, line);
                this.bytes += Buffer.byteLength(line);
            }
            catch {
                this.reason = "write-failed";
            }
            finally {
                closeSync(fd);
            }
        }
        return this.status();
    }
    status() {
        return {
            file: this.file,
            active: this.fd !== undefined,
            bytes: this.bytes,
            entries: this.count,
            reason: this.reason,
        };
    }
}
export function queryRecording(file, args = {}) {
    // Read one bounded recording; the recorder itself enforces this maximum.
    if (statSync(file).size > 64 * 1024 * 1024)
        throw new Error("Recording exceeds 64 MiB");
    const limit = args.limit ?? 100, after = args.after ?? 0;
    if (!Number.isInteger(limit) ||
        limit < 1 ||
        limit > 5000 ||
        !Number.isSafeInteger(after) ||
        after < 0)
        throw new Error("Invalid recording query limit/after");
    const invalid = (message) => new CommandError("INVALID_RECORDING", message, "codex-dap record --help");
    const text = readFileSync(file, "utf8");
    if (!text.trim())
        throw invalid("Recording is empty");
    let document;
    try {
        document = JSON.parse(text);
    }
    catch { }
    let entries;
    if (document &&
        typeof document === "object" &&
        Object.hasOwn(document, "format")) {
        if (document.format !== "codex-dap-recording" ||
            !Array.isArray(document.entries))
            throw invalid("Unsupported recording format; use a codex-dap JSONL journal or exported recording bundle");
        entries = document.entries;
    }
    else {
        entries = text
            .split(/\r?\n/)
            .filter((line) => line.trim())
            .map((line, index) => {
            try {
                return JSON.parse(line);
            }
            catch {
                throw invalid(`Invalid recording JSON at entry ${index + 1}`);
            }
        });
    }
    const rows = [];
    let previous = 0;
    for (const row of entries) {
        if (!row ||
            !Number.isSafeInteger(row.seq) ||
            row.seq <= previous ||
            typeof row.kind !== "string" ||
            !row.kind)
            throw invalid("Recording entries require increasing positive seq numbers and a kind");
        previous = row.seq;
        if (row.seq > after &&
            (!args.kind || args.kind === row.kind) &&
            (!args.event || args.event === row.data?.event))
            rows.push(row);
        if (rows.length === limit)
            break;
    }
    return { entries: rows, next: rows.at(-1)?.seq ?? after, limit };
}
