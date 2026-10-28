import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { existsSync, statSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { executable } from "./config.js";
import { CommandError } from "./errors.js";
import { spawnProcess, reservePort, } from "./dap/runtime.js";
export function cargoTarget(output) {
    const targets = new Map();
    for (const line of output.split("\n")) {
        let item;
        try {
            item = JSON.parse(line);
        }
        catch {
            continue;
        }
        if (item?.reason === "compiler-artifact" &&
            item.profile?.test === true &&
            typeof item.executable === "string" &&
            item.executable)
            targets.set(item.executable, item);
    }
    if (targets.size !== 1)
        throw new CommandError("TEST_TARGET_AMBIGUOUS", `Cargo produced ${targets.size} test executables. Select --package and either --lib or --test-target NAME.`, "codex-dap test --help", {
            targets: [...targets.values()].slice(0, 100).map((t) => ({
                name: t.target?.name,
                kind: t.target?.kind,
                executable: t.executable,
                manifest: t.manifest_path,
            })),
        });
    return [...targets.values()][0];
}
export async function prepareTest(test, cwd, adapter, timeout, owner, launch = {}) {
    const { runner, selector } = test, extra = test.args || [];
    if (!["pytest", "cargo", "vitest"].includes(runner) ||
        typeof selector !== "string" ||
        !selector.trim() ||
        !Array.isArray(extra) ||
        extra.some((v) => typeof v !== "string"))
        throw new CommandError("INVALID_ARGUMENT", "test requires pytest|cargo|vitest, a non-empty selector and string arguments");
    const metadata = { runner, selector };
    for (const key of ["package", "target", "name"])
        if (test[key] !== undefined &&
            (typeof test[key] !== "string" || !test[key].trim()))
            throw new CommandError("INVALID_ARGUMENT", `Test ${key} must be a non-empty string`);
    if ((runner !== "cargo" &&
        (test.package !== undefined || test.lib || test.target !== undefined)) ||
        (runner !== "vitest" && test.name !== undefined) ||
        (test.lib && test.target !== undefined))
        throw new CommandError("INVALID_ARGUMENT", "Cargo selection flags and Vitest name filters must match their runner");
    if (runner === "pytest")
        return {
            module: "pytest",
            programArgs: [selector, "-s", ...extra],
            test: metadata,
        };
    const deadline = Date.now() + timeout;
    if (runner === "cargo") {
        const command = executable("cargo", cwd);
        if (!command)
            throw new CommandError("TEST_RUNNER_UNAVAILABLE", "Cargo is missing; install the project's Rust toolchain.", "codex-dap test --help");
        const args = [
            "test",
            "--no-run",
            "--message-format=json",
            ...(test.package ? ["--package", test.package] : []),
            ...(test.lib ? ["--lib"] : []),
            ...(test.target ? ["--test", test.target] : []),
        ];
        owner.check();
        let output = "", overflow = false;
        const job = spawnProcess([command, ...args], {
            cwd,
            env: process.env,
            detached: true,
            stdin: "pipe",
            onOutput(category, value) {
                if (category === "stderr")
                    owner.output(category, value);
                else if (!overflow) {
                    output += value;
                    if (output.length > 16 * 1024 * 1024) {
                        overflow = true;
                        job.kill();
                    }
                }
            },
        });
        owner.process(job, "build");
        void job.stdout.pipeTo(new WritableStream()).catch(() => { });
        try {
            while (job.exitCode === null && Date.now() < deadline) {
                owner.check();
                await sleep(20);
            }
            owner.check();
            if (overflow || job.exitCode !== 0)
                throw new CommandError("TEST_BUILD_FAILED", overflow
                    ? "Cargo output exceeded 16 MiB"
                    : `Cargo build ${job.exitCode === null ? "timed out" : `failed (${job.exitCode})`}: ${job.peekStderr()}`, "codex-dap test --help");
            const artifact = cargoTarget(output);
            if (typeof artifact.manifest_path !== "string")
                throw new CommandError("TEST_BUILD_FAILED", "Cargo artifact is missing manifest_path; update the Rust toolchain.");
            return {
                program: artifact.executable,
                cwd: dirname(artifact.manifest_path),
                programArgs: [
                    selector,
                    "--exact",
                    "--nocapture",
                    "--test-threads=1",
                    ...extra,
                ],
                test: { ...metadata, target: artifact.target?.name },
            };
        }
        finally {
            if (job.exitCode === null) {
                job.kill();
                await job.exited;
            }
        }
    }
    const file = resolve(cwd, selector);
    if (!existsSync(file) || !statSync(file).isFile())
        throw new CommandError("INVALID_ARGUMENT", `Vitest selector must be one existing test file: ${file}`);
    let entry;
    try {
        entry = join(dirname(createRequire(join(cwd, "package.json")).resolve("vitest/package.json")), "vitest.mjs");
    }
    catch {
        throw new CommandError("TEST_RUNNER_UNAVAILABLE", "Vitest is missing from the target project. Install its declared development dependencies.", "codex-dap test --help");
    }
    const env = { ...process.env };
    if (launch.env !== undefined) {
        if (!launch.env ||
            typeof launch.env !== "object" ||
            Array.isArray(launch.env))
            throw new CommandError("INVALID_ARGUMENT", "Test launch env must be an object");
        for (const [key, value] of Object.entries(launch.env)) {
            if (value !== null && typeof value !== "string")
                throw new CommandError("INVALID_ARGUMENT", "Test environment values must be strings or null");
            env[key] = value === null ? undefined : value;
        }
    }
    const runtime = launch.runtimeExecutable === undefined
        ? adapter.resolvedCommand
        : launch.runtimeExecutable;
    const runtimeArgs = launch.runtimeArgs === undefined ? [] : launch.runtimeArgs;
    if (typeof runtime !== "string" ||
        !runtime.trim() ||
        !Array.isArray(runtimeArgs) ||
        runtimeArgs.some((arg) => typeof arg !== "string"))
        throw new CommandError("INVALID_ARGUMENT", "Vitest runtimeExecutable must be a nonempty Node command and runtimeArgs must be an array of strings");
    // Project pools can override execArgv; Node options survive forks that replace it.
    if (runtimeArgs.length)
        env.NODE_OPTIONS = [
            env.NODE_OPTIONS,
            ...runtimeArgs.map((arg) => JSON.stringify(arg)),
        ]
            .filter(Boolean)
            .join(" ");
    const port = await reservePort();
    const args = [
        entry,
        "run",
        file,
        ...extra,
        ...(test.name ? ["--testNamePattern", test.name] : []),
        "--pool=forks",
        "--maxWorkers=1",
        "--no-file-parallelism",
        "--testTimeout=0",
        "--hookTimeout=0",
        `--inspect-brk=127.0.0.1:${port}`,
    ];
    owner.check();
    const job = spawnProcess([runtime, ...runtimeArgs, ...args], {
        cwd,
        env,
        detached: true,
        stdin: "pipe",
        onOutput: owner.output,
    });
    owner.process(job, "vitest");
    void job.stdout.pipeTo(new WritableStream()).catch(() => { });
    while (Date.now() < deadline) {
        owner.check();
        const endpoint = job
            .peekStderr()
            .match(/Debugger listening on (ws:\/\/[^\s]+)\r?\n/)?.[1];
        if (endpoint)
            return {
                attachArguments: {
                    websocketAddress: endpoint,
                    continueOnAttach: false,
                },
                test: { ...metadata, file, runtimeExecutable: runtime, runtimeArgs },
            };
        if (job.exitCode !== null)
            break;
        await sleep(20);
    }
    throw new CommandError("TEST_STARTUP_FAILED", `Vitest did not open its worker inspector: ${job.peekStderr()}`, "codex-dap test --help");
}
