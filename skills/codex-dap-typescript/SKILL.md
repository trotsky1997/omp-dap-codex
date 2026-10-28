---
name: codex-dap-typescript
description: Debug TypeScript and JavaScript applications with codex-dap, Node.js and js-debug. Use for runtime loaders, source maps, ESM entry points, and source breakpoint mapping.
---

Read the [shared codex-dap workflow](../codex-dap/SKILL.md) once if it is not already loaded. Use its session, event-cursor, reference-refresh and cleanup rules; load this skill for TypeScript/JavaScript-specific decisions.

## Match the project's runtime

Run `codex-dap setup typescript`; install the official standalone js-debug release with the returned platform commands. Reuse it with `--js-debug /path/to/js-debug/src/dapDebugServer.js`. Keep the complete extracted js-debug distribution, including its resources directory; reusing the entry path does not copy those assets. A lone dapDebugServer.js can start and later fail on a missing WASM/resource. An explicit path must exist. Launch defaults use Node.js, source maps, stdout/stderr capture and an entry stop. The CLI initializes the primary child debug session and transfers breakpoints; other child processes need separate named sessions.

Use the project's existing build/runtime loader. Uncompiled TS with tsx can use `--launch-json '{"runtimeArgs":["--import","tsx"],"env":{"ESBUILD_WORKER_THREADS":"0"}}'`. Resolve the loader from the actual runtime package context, or give its absolute entry path. Disabling esbuild's transform worker prevents cold transforms waiting on a worker debug session outside this CLI's primary target. Use identical Node arguments/environment in a direct baseline; cached transforms can hide startup stalls.

An external driver has its own package scope. Check ESM/CommonJS mode and top-level-await support when imports fail. Keep generated builds/maps and drivers outside tracked source; preserve original source paths in maps.

## Verify mapping and execution

For one local Node Vitest file, use `test vitest path/to/file.test.ts --name 'test name regex' --apply --json`. It resolves the project's installed Vitest, starts one fork worker on a free inspector port, disables test/hook timeouts and file parallelism, then attaches js-debug to that worker. `--args-json` adds project/config filters; `--launch-json` can supply the runner's `runtimeExecutable`, `runtimeArgs`, environment and source-map settings. The runtime defaults to the configured adapter Node command; to pin a different project Node, pass its absolute path in `runtimeExecutable`. Changing only the CLI runtime or PATH leaves an explicitly registered adapter command in effect. Explicit runtimeArgs go to the runner and are inherited by workers through NODE_OPTIONS, including project pools that replace execArgv. Use Node options allowed in NODE_OPTIONS; unsupported flags fail with the target Node diagnostic. Inherited environment options are absent from process.execArgv: inspect process.env.NODE_OPTIONS and an observable effect such as Error.stackTraceLimit to verify them. Use the existing project runtime/dependencies. Browser tests and multiple workers need their own setup. `run-to` can first return `stopped` at Vitest's own test-entry pause; inspect that scene before issuing run-to again for the implementation. Snapshots prefer the function's Local scope; inner Block scopes retain references in `body.scopes`. Runner output events carry `source:"test-runner"`; use that source for direct-run comparisons, wait for `testRunnerExited` and inspect its exit code for the overall test result. Shutdown also cleans the owned runner process tree.

Keep the entry stop for breakpoints needed on the first invocation. Set a breakpoint inside an executed method; function declarations can map to enclosing initialization. Check verification events, the stopped function/source and actual arguments. Query `breakpoint-locations` after source load; a provisional breakpoint before loading is normal. An empty location list needs source/load/map inspection; the actual verified breakpoint and hit remain useful evidence.

For an external map, check both the `.map` file and a discoverable `sourceMappingURL` in the generated JavaScript. In esbuild, `sourcemap:'external'` omits that link; `sourcemap:'linked'` includes it. A wrong `sourceRoot` remaps breakpoints to a different checkout. Use `request loadedSources --arguments '{}' --fields body.sources.path` to verify the adapter sees the intended source path. Source maps and Node's stack-trace mapping flag serve different consumers.

If a wrapper defers loading the implementation, inspect its import path and maps. A compiled/bundled entry with usable maps is an alternative when the project supports it; preserve the direct workload and verify the stopped original source.

Node launches capture direct stdout/stderr (`outputCapture:"std"`). Concatenate matching output categories when comparing the baseline. Use `--launch-json '{"outputCapture":"console"}'` only when inspector console events are needed. The adapter can omit an exit code; record natural termination and matching target output.

## Attach to a running Node process

Keep the owned target alive across CLI calls using a persistent terminal/process session. Start it with `--inspect-brk=0` for first-invocation breakpoints, or `--inspect=0` for code that runs again. Read the actual port from its `Debugger listening on ws://127.0.0.1:PORT/...` output, then use `codex-dap attach --adapter js-debug --port PORT --session NAME --apply`. `--host` selects the inspector address. An exact WebSocket URL can be passed through `--attach-json '{"websocketAddress":"ws://..."}'` alongside a local `--pid`.

Standalone js-debug needs that endpoint; PID lookup belongs to the VS Code extension. Set breakpoints, complete configuration with continue, and inspect stopped events. An `--inspect-brk` target can still be at its bootstrap entry; continue from that stop to load the project source. Use the same runtime loader/environment as the direct baseline, and omit only the inspector startup flag there.

## Read exact string ranges

js-debug may abbreviate a string in its own display value. `--raw` restores the received display text. For exact ranges evaluate short slices, e.g. `text.slice(0,400)`, with the current frame and `--apply --raw`; decode the string literals before joining. A middle ellipsis in raw output calls for smaller slices. Use locals/expansion and `--fields` first when exact full text is unnecessary.

Use `--follow-children` for Node fork/child processes and Worker threads. js-debug keeps the primary target in the requested session; extra targets receive names and `parent` metadata. Source breakpoints propagate to descendants; inspect `childStopped` and use `body.childSession` for commands. `--terminal pipe` enables stdin; `--terminal pty` provides isTTY/readline/raw-mode behavior after `setup terminal`. Read terminal IDs with `terminal`, send input with `input TEXT --apply`, and resize using `resize --columns N --rows N --apply`.
