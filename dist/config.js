import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, rmSync, accessSync, constants, statSync, realpathSync, readdirSync, } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve, join, isAbsolute, delimiter, basename, } from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import defaults from "./defaults.json" with { type: "json" };
export const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const version = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).version;
export const codexHome = () => resolve(expand(process.env.CODEX_HOME || join(homedir(), ".codex")));
export function stateHome() {
    if (process.env.CODEX_DAP_STATE_DIR)
        return resolve(expand(process.env.CODEX_DAP_STATE_DIR));
    if (process.platform === "darwin")
        return join(homedir(), "Library/Application Support/Codex/dap-ts");
    if (process.platform === "win32")
        return join(process.env.LOCALAPPDATA || join(homedir(), "AppData/Local"), "Codex/dap-ts");
    return join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "codex-dap-ts");
}
export function findRoot(start = process.cwd()) {
    let current = realpathSync(start);
    while (true) {
        if (existsSync(join(current, ".git")))
            return current;
        const parent = dirname(current);
        if (parent === current)
            return realpathSync(start);
        current = parent;
    }
}
export function expand(value) {
    return value
        .replace(/^~(?=[/\\]|$)/, homedir())
        .replace(/\$\{(\w+)\}|\$(\w+)|%(\w+)%/g, (whole, a, b, c) => process.env[a || b || c] ?? whole);
}
export function executable(command, root = process.cwd()) {
    const expanded = expand(command);
    const candidates = isAbsolute(expanded) || /[/\\]/.test(expanded)
        ? [resolve(root, expanded)]
        : (process.env.PATH || "")
            .split(delimiter)
            .map((directory) => join(directory, expanded));
    for (const candidate of candidates) {
        for (const suffix of process.platform === "win32"
            ? ["", ...(process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";")]
            : [""]) {
            try {
                const path = candidate + suffix;
                if (!statSync(path).isFile())
                    continue;
                accessSync(path, process.platform === "win32" ? constants.F_OK : constants.X_OK);
                return path;
            }
            catch { }
        }
    }
}
export function readJson(path) {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error(`${path} must contain a JSON object`);
    return value;
}
export function loadConfig(root) {
    const result = Object.assign(Object.create(null), structuredClone(defaults));
    result["js-debug"].args[0] = join(codexHome(), "adapters/js-debug/src/dapDebugServer.js");
    for (const path of [
        join(codexHome(), "dap.json"),
        join(root, ".codex/dap.json"),
    ]) {
        if (!existsSync(path))
            continue;
        const value = readJson(path);
        if (value.adapters !== undefined &&
            (!value.adapters ||
                typeof value.adapters !== "object" ||
                Array.isArray(value.adapters)))
            throw new Error(`${path}: adapters must be an object`);
        for (const [name, override] of Object.entries(value.adapters || {})) {
            if (!override || typeof override !== "object" || Array.isArray(override))
                throw new Error(`Invalid adapter ${name}`);
            result[name] = { ...result[name], ...override };
        }
    }
    for (const [name, adapter] of Object.entries(result)) {
        if (typeof adapter.command !== "string" || !adapter.command.trim())
            throw new Error(`Adapter ${name} needs a command`);
        adapter.args ??= [];
        if (!Array.isArray(adapter.args) ||
            adapter.args.some((value) => typeof value !== "string"))
            throw new Error(`Adapter ${name}: args must be strings`);
        for (const field of ["launchDefaults", "attachDefaults"])
            if (adapter[field] !== undefined &&
                (!adapter[field] ||
                    typeof adapter[field] !== "object" ||
                    Array.isArray(adapter[field])))
                throw new Error(`Adapter ${name}: ${field} must be an object`);
        for (const field of ["languages", "fileTypes", "rootMarkers"])
            if (adapter[field] !== undefined &&
                (!Array.isArray(adapter[field]) ||
                    adapter[field].some((value) => typeof value !== "string")))
                throw new Error(`Adapter ${name}: ${field} must be strings`);
        if (adapter.transport &&
            !["stdio", "tcp-listen"].includes(adapter.transport))
            throw new Error(`Adapter ${name}: supported transports are stdio and tcp-listen`);
        if (adapter.transport === "tcp-listen" &&
            !adapter.args.some((arg) => arg.includes("${port}")))
            throw new Error(`Adapter ${name}: tcp-listen requires a \${port} argument`);
    }
    return result;
}
export function fridaModule() {
    try {
        return createRequire(join(codexHome(), "adapters/frida/package.json")).resolve("frida");
    }
    catch { }
    try {
        return createRequire(import.meta.url).resolve("frida");
    }
    catch { }
}
export function terminalModule() {
    for (const parent of [
        join(codexHome(), "adapters/terminal/package.json"),
        import.meta.url,
    ])
        try {
            return createRequire(parent).resolve("node-pty");
        }
        catch { }
}
export function resolveAdapter(name, adapter, root) {
    const config = structuredClone(adapter);
    let command;
    if (name === "debugpy") {
        const raw = expand(config.command);
        const candidates = isAbsolute(raw) || /[/\\]/.test(raw)
            ? [resolve(root, raw)]
            : [
                join(root, ".venv/bin/python"),
                join(root, ".venv/Scripts/python.exe"),
                raw,
                "python3",
                "python",
                "py",
            ];
        for (const candidate of new Set(candidates)) {
            const python = executable(candidate, root);
            if (!python)
                continue;
            try {
                execFileSync(python, ["-c", "import debugpy"], {
                    timeout: 5000,
                    stdio: "ignore",
                });
                command = python;
                break;
            }
            catch { }
        }
    }
    else if (name === "frida" &&
        /^codex-dap-frida(?:\.exe)?$/.test(basename(config.command))) {
        if (!fridaModule())
            return;
        command = process.execPath;
        config.args = [join(packageRoot, "dist/frida-adapter.js")];
    }
    else
        command = executable(config.command, root);
    if (!command &&
        name === "lldb-dap" &&
        config.command === "lldb-dap" &&
        process.platform === "linux") {
        for (const directory of (process.env.PATH || "").split(delimiter)) {
            let names;
            try {
                names = readdirSync(directory || ".").filter((name) => /^lldb-(?:dap|vscode)(?:-\d+)?$/.test(name));
            }
            catch {
                continue;
            }
            names.sort((left, right) => Number(right.match(/\d+$/)?.[0] || 0) -
                Number(left.match(/\d+$/)?.[0] || 0) || left.localeCompare(right));
            command = names
                .map((name) => executable(resolve(directory, name), root))
                .find(Boolean);
            if (command)
                break;
        }
    }
    if (!command &&
        name === "lldb-dap" &&
        config.command === "lldb-dap" &&
        process.platform === "darwin") {
        try {
            command = execFileSync("xcrun", ["--find", "lldb-dap"], {
                encoding: "utf8",
                timeout: 5000,
            }).trim();
        }
        catch { }
    }
    if (name === "js-debug") {
        let entry = resolve(root, expand(config.args[0] || ""));
        if (existsSync(entry) && statSync(entry).isDirectory())
            entry = join(entry, "src/dapDebugServer.js");
        if (!existsSync(entry) || !statSync(entry).isFile())
            return;
        config.args[0] = entry;
    }
    return command
        ? {
            ...config,
            name,
            resolvedCommand: command,
            connectMode: config.transport === "tcp-listen" ? "tcp" : undefined,
        }
        : undefined;
}
export const languageAdapters = {
    c: ["lldb-dap", "gdb"],
    cpp: ["lldb-dap", "gdb"],
    "c++": ["lldb-dap", "gdb"],
    rust: ["lldb-dap", "gdb"],
    swift: ["lldb-dap"],
    zig: ["lldb-dap"],
    python: ["debugpy"],
    javascript: ["js-debug"],
    typescript: ["js-debug"],
    js: ["js-debug"],
    ts: ["js-debug"],
    node: ["js-debug"],
    go: ["dlv"],
    frida: ["frida"],
};
const docs = {
    "lldb-dap": "https://lldb.llvm.org/use/lldb-dap.html",
    gdb: "https://sourceware.org/gdb/current/onlinedocs/gdb/",
    debugpy: "https://github.com/microsoft/debugpy/wiki/Command-Line-Reference",
    "js-debug": "https://github.com/microsoft/vscode-js-debug#readme",
    dlv: "https://github.com/go-delve/delve/blob/master/Documentation/installation/README.md",
    frida: "https://frida.re/docs/installation/",
};
export function quote(value) {
    return process.platform === "win32"
        ? `'${value.replaceAll("'", "''")}'`
        : `'${value.replaceAll("'", "'\\''")}'`;
}
export function setup(language, root, options) {
    const key = language.toLowerCase();
    if (key === "terminal") {
        const path = terminalModule();
        if (path) {
            try {
                if (typeof createRequire(import.meta.url)(path).spawn !== "function")
                    throw new Error("node-pty does not expose spawn");
                if (process.platform !== "win32") {
                    const root = dirname(dirname(path));
                    const helpers = [
                        join(root, "build/Release/spawn-helper"),
                        join(root, "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper"),
                    ].filter((file) => existsSync(file) && !(statSync(file).mode & 0o111));
                    if (helpers.length)
                        return {
                            available: false,
                            name: "terminal",
                            commands: helpers.map((file) => `chmod u+x ${quote(file)}`),
                            docs: "https://github.com/microsoft/node-pty#readme",
                        };
                }
                return {
                    available: true,
                    name: "terminal",
                    command: process.execPath,
                    path,
                };
            }
            catch (error) {
                return {
                    available: false,
                    name: "terminal",
                    commands: [
                        `npm --prefix ${quote(join(codexHome(), "adapters/terminal"))} install-scripts approve node-pty`,
                        `npm rebuild --prefix ${quote(join(codexHome(), "adapters/terminal"))} node-pty`,
                    ],
                    docs: "https://github.com/microsoft/node-pty#readme",
                    error: error instanceof Error ? error.message : String(error),
                };
            }
        }
        return {
            available: false,
            name: "terminal",
            commands: [
                `npm install --prefix ${quote(join(codexHome(), "adapters/terminal"))} node-pty@1.1.0`,
                `If npm blocks native scripts: npm --prefix ${quote(join(codexHome(), "adapters/terminal"))} install-scripts approve node-pty`,
            ],
            docs: "https://github.com/microsoft/node-pty#readme",
        };
    }
    const names = Object.hasOwn(languageAdapters, key)
        ? languageAdapters[key]
        : undefined;
    if (!names)
        throw new Error(`Unknown language ${language}. Supported: ${[...Object.keys(languageAdapters), "terminal"].join(", ")}`);
    const adapters = loadConfig(root);
    if (options.python && names.includes("debugpy"))
        adapters.debugpy.command =
            executable(options.python, root) || resolve(root, expand(options.python));
    if (options["js-debug"] && names.includes("js-debug")) {
        let entry = resolve(root, expand(options["js-debug"]));
        if (existsSync(entry) && statSync(entry).isDirectory())
            entry = join(entry, "src/dapDebugServer.js");
        if (!existsSync(entry) || !statSync(entry).isFile())
            throw new Error(`js-debug entry ${entry} not found. Correct --js-debug to an existing dapDebugServer.js file or release directory.`);
        adapters["js-debug"].args[0] = entry;
    }
    for (const name of names) {
        const adapter = resolveAdapter(name, adapters[name], root);
        if (!adapter)
            continue;
        const path = options.project
            ? join(root, ".codex/dap.json")
            : join(codexHome(), "dap.json");
        const value = existsSync(path) ? readJson(path) : { adapters: {} };
        const entry = {
            ...adapters[name],
            command: adapter.resolvedCommand,
            args: adapter.args,
        };
        if (key === "rust" &&
            name === "lldb-dap" &&
            Array.isArray(entry.launchDefaults?.initCommands)) {
            // Rust's Python formatters can block LLDB even when their imports succeed.
            entry.launchDefaults = {
                ...entry.launchDefaults,
                initCommands: entry.launchDefaults.initCommands.filter((command) => typeof command !== "string" ||
                    !/^command script import ".*[\\/]+lib[\\/]+rustlib[\\/]+etc[\\/]+lldb_lookup\.py"$/.test(command)),
            };
        }
        if (name === "debugpy") {
            entry.args = ["-m", "debugpy.adapter"];
            entry.launchDefaults = {
                ...entry.launchDefaults,
                python: adapter.resolvedCommand,
            };
        }
        if (name === "frida") {
            entry.command = "codex-dap-frida";
            entry.args = [];
        }
        value.adapters ??= {};
        value.adapters[name] = entry;
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        const temporary = `${path}.${randomUUID()}.tmp`;
        try {
            writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", {
                mode: 0o600,
                flag: "wx",
            });
            renameSync(temporary, path);
        }
        finally {
            rmSync(temporary, { force: true });
        }
        return {
            available: true,
            name,
            command: adapter.resolvedCommand,
            path,
        };
    }
    const name = names[0], windows = process.platform === "win32";
    let commands = [];
    if (name === "lldb-dap")
        commands = [
            process.platform === "darwin"
                ? "brew install llvm"
                : windows
                    ? "winget install LLVM.LLVM"
                    : "Debian/Ubuntu: sudo apt install lldb; use your distribution's LLVM package on other Linux systems",
        ];
    if (name === "gdb")
        commands = [
            windows
                ? "Install GDB 14+ with DAP support through MSYS2"
                : process.platform === "darwin"
                    ? "brew install gdb"
                    : "Debian/Ubuntu: sudo apt install gdb (requires DAP-enabled GDB 14+)",
        ];
    if (name === "debugpy") {
        const python = executable(adapters.debugpy.command, root) ||
            expand(adapters.debugpy.command);
        if (executable("uv", root))
            commands = [`uv pip install --python ${quote(python)} debugpy`];
        else {
            const invocation = `${windows ? "& " : ""}${quote(python)}`;
            try {
                execFileSync(python, ["-m", "pip", "--version"], {
                    cwd: root,
                    stdio: "ignore",
                    timeout: 5000,
                });
            }
            catch {
                commands.push(`${invocation} -m ensurepip --upgrade`);
            }
            commands.push(`${invocation} -m pip install debugpy`);
        }
    }
    if (name === "dlv")
        commands = ["go install github.com/go-delve/delve/cmd/dlv@latest"];
    if (name === "frida")
        commands = [
            `npm install --prefix ${quote(join(codexHome(), "adapters/frida"))} frida --no-audit --no-fund`,
        ];
    if (name === "js-debug") {
        const destination = join(codexHome(), "adapters"), archive = join(destination, "js-debug-dap.tar.gz");
        const release = "https://github.com/microsoft/vscode-js-debug/releases/download/v1.140.0/js-debug-dap-v1.140.0.tar.gz";
        commands = windows
            ? [
                `PowerShell: New-Item -ItemType Directory -Force -Path ${quote(destination)}`,
                `PowerShell: Invoke-WebRequest -Uri '${release}' -OutFile ${quote(archive)}`,
            ]
            : [
                `mkdir -p ${quote(destination)}`,
                `curl -fL '${release}' -o ${quote(archive)}`,
            ];
        commands.push(`tar -xzf ${quote(archive)} -C ${quote(destination)}`, `codex-dap setup typescript --js-debug ${quote(join(destination, "js-debug/src/dapDebugServer.js"))}`);
    }
    return { available: false, name, commands, docs: docs[name] };
}
