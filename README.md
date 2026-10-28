# codex-dap

Standalone TypeScript CLI, Codex skill, and plugin hook for debugging through Debug Adapter Protocol adapters. Node.js 22+ runs the CLI, broker, hook, and optional Frida adapter. The core has no runtime package dependencies; Frida uses its JavaScript bindings.

This package extracts the model-facing DAP workflow from [oh-my-pi](https://github.com/can1357/oh-my-pi): launch/attach, breakpoints, execution control, stack and variable inspection, memory and module requests, output, custom requests, and session management.

## Install the CLI

From this checkout (Node.js 22+ and npm):

```sh
npm ci
npm install --global . --ignore-scripts
codex-dap doctor
```

`npm ci` compiles `src/` into `dist/`. The packaged CLI and Codex plugin include `dist/`, so registration needs no install scripts. For a package archive use `npm install --global ./codex-dap-0.8.1.tgz --ignore-scripts`. Without registration, run `node /path/to/omp-dap-codex/dist/cli.js --help`.

## Reusable Agent workflows

`recipe` executes repeatable launch → breakpoint → inspect → assert workflows with owned-resource cleanup. `batch` accepts JSONL rows; `session --stdio` keeps one JSONL client alive and reuses results. Use `--fields` in individual requests to reduce returned tokens.

`0.8.0` also adds `snapshot-save/diff/list/forget`, `exception-filters`, `catch --auto`, `exception`, `threads-snapshot`, `profile` with JSONC launch import, `restart/reconnect`, bounded `record` journals with offline query/export, and `remote-attach/remote-check` for SSH, Running Lima VMs and published Docker ports. Read the [workflow guide](skills/codex-dap/references/workflows.md) for exact shapes, limits, source mappings and examples.

## Run the tests

From this checkout after `npm ci`, use Node.js 22.6+ for native TypeScript test execution:

```sh
npm test
npm run test:coverage
```

The suite uses Node's built-in test runner and V8 coverage without additional dependencies. Unit tests check framing across every byte boundary, seeded message chunking, size limits, configuration and CLI validation. An independent instrumented adapter records wire traffic over stdio and TCP, injects delayed/out-of-order replies, early stops, invalid messages, timeouts and disconnects, and verifies child-session initialization and breakpoint replay. Local broker tests exercise authentication, private state files, concurrent startup and stale-state recovery. Lifecycle tests cancel initialization, race launch against shutdown, verify repeated shutdown, and kill process groups that ignore SIGTERM. Frida tests run the packaged adapter against an instrumented SDK substitute and check failed resume/kill/detach, startup retry, malformed requests, evaluation cancellation and timer cleanup. The embedded agent runs in an isolated VM context to check symbol resolution, hook replacement, register formatting, backtrace fallback and invocation evaluation. Every process test uses a temporary home and state directory and closes its adapters and brokers.

CLI integration tests exercise complete named-session workflows, aliases, JSON arguments, breakpoint guidance, setup and doctor. Configuration fault tests inject partial writes and rename failures and check that the previous config survives and temporary files are removed. Hook tests check fragmented UTF-8, invalid input and read-only session summaries. Transport tests cover malformed broker state, SIGTERM with partial connections, missing executables and startup deadlines for connections that never respond.

CLI result tests parse the complete JSON stdout, check relative launch paths from repository subdirectories, and verify session commands leave an absent broker stopped. Instrumented stack requests require a thread ID; tests cover automatic selection, explicit overrides, empty thread lists and custom event names matching inherited object properties. Test workspaces use canonical paths and CLI cleanup waits for the broker PID to exit, including on macOS where `/var` and `/private/var` refer to the same files.

A gated IPC shutdown test delays one reply while another client disconnects. It verifies the listener stops accepting new requests and fully received concurrent requests finish their replies before teardown; partial connections are closed.

Structured-error tests inject formatted messages, variable dictionaries and malformed details, then verify subsequent requests still work. PID-attach tests check adapter-specific fields and explicit PID precedence. CLI tests reject flags belonging to other commands, empty session names and remote-host flags on local PID attach before they can change a session.

One-shot breakpoint response faults inject missing lists, non-array lists and null/array entries. Shared broker validation rejects them before location filtering or replay caching and during child-session replay. Confirmed configuration and later requests remain usable; a malformed child reply stops that child's startup. Tests also retain the protocol's optional exception-breakpoint acknowledgement body.

Running-attach fixtures reject thread enumeration until stopped, verifying native pause does not depend on that query. Execution tests omit continued events, deliver stopped events before acknowledgements, and retain terminal states after late execution acknowledgements. Missing-PID probes fail before broker startup; permission-probe failures defer to the adapter.

Protocol tests inject invalid envelopes and mismatched responses before valid replies, and check that malformed traffic never invokes handlers. Invalid UTF-8 bodies close the DAP transport without silently changing string values; stdio/TCP tests verify pending work fails and Frida cleanup preserves attached targets. IPC responses require a boolean success flag; corrupt responses cannot become successful results or spawn replacement brokers, and a subsequent valid response remains usable. Write-failure tests preserve the original error, cancel write guards and make concurrent disposal wait for process exit. Broker fault tests cover spawn errors, early exit, startup timeout and state-publication failure. Child-startup tests terminate during connection and initialization, then verify cleanup completes without a late launch. Failed TCP startup waits for adapters that ignore SIGTERM to exit. Raw broker requests reject invalid methods, timeouts and launch programs before protocol traffic or process creation. Isolation tests block one session while querying another and run separate workspace brokers against shared configuration.

`test:coverage` reports line, branch and function coverage for loaded `dist/` modules, including broker and hook subprocesses. Coverage runs test files serially to keep Linux Node 22 profile collection stable in the subprocess fault suite; `npm test` uses the default test concurrency. These simulated adapters complement runtime checks against the installed debuggers; actual adapter and OS compatibility needs a real debugging run.

Use `npm prefix --global` to locate the registered command: `<prefix>/bin/codex-dap` on macOS/Linux, `<prefix>/codex-dap.cmd` on Windows. Debugging Python programs still requires the target Python environment and debugpy.

## Install the Codex plugin

Add and install this checkout as a local marketplace, then review and trust its SessionStart hook in Codex:

```sh
codex plugin marketplace add /absolute/path/to/omp-dap-codex
codex plugin add codex-dap@codex-dap-local
```

Open `/hooks` in Codex, inspect and trust the `codex-dap` SessionStart hook, then start a new session. The hook reports available adapters and debugger session states; it reads status only and does not start a debugger or change a session. Hooks run in local Codex sessions where the plugin is installed.

## Configure adapters

```sh
codex-dap setup rust python typescript go
codex-dap doctor
codex-dap status
```

Reach and inspect source in two commands:

```sh
codex-dap run-to --file src/example.py --line 20 --apply --json
codex-dap snapshot --fields body.stopId,body.frameId,body.locals.variables
```

`run-to` preserves existing source breakpoints, reports target/other stop/exit/timeout, and returns a snapshot when paused. Other exceptions and breakpoints stay paused. A timeout removes the temporary breakpoint while execution can continue. `snapshot` reads one stopped state revision, returning its reason, stack, scopes and top-frame locals without execution. It defaults to five frames, 20 locals and 512-character values; `--levels`, `--limit`, `--raw` and `--fields` control the response. Expand positive variable references with `variables`. A state change rejects the scene with `SNAPSHOT_CHANGED`.

Data changes, child targets and interactive programs have direct commands:

```sh
codex-dap watch counter --access write --wait 10 --apply --json
codex-dap watches --fields id,name,verified
codex-dap unwatch w1 --apply
codex-dap launch --program app.py --follow-children --apply
codex-dap events --event childStarted childStopped childError --wait 10 --json
codex-dap snapshot --session default.1 --json
codex-dap launch --program app.py --terminal pipe --apply
codex-dap input 'hello' --apply
codex-dap input --eof --apply
codex-dap setup terminal --json
codex-dap launch --adapter js-debug --program app.js --terminal pty --apply
codex-dap terminal --json
codex-dap resize --columns 120 --rows 40 --apply
```

Watch needs a paused, initialized variable and adapter data-breakpoint support. It preserves existing watches; `--variables-reference ID` selects an object's field. Optional wait returns a snapshot and leaves the watch armed. Access/conditions depend on adapter/hardware support and the variable's storage lifetime.

`--follow-children` enables debugpy subprocesses and js-debug child/worker auto-attach. Adapters report extra targets with DAP `startDebugging`. Additional sessions have `parent` and process metadata, independent state/references, and inherited source/function/exception breakpoints. Parent events identify `body.childSession`; run-to/watch waits report `childStopped` with the child's scene. Data/instruction addresses stay process-local. Termination cleans the selected subtree and preserves siblings.

Apple LLDB on macOS defaults to pipe mode and uses a private debuggable launcher for attach/exec startup; the system SDK is preserved and the temporary copy is removed on cleanup. Pipe terminals use Node builtins. PTYs use optional [node-pty](https://github.com/microsoft/node-pty#readme); setup returns platform installation/repair commands and official docs. The core CLI keeps zero runtime dependencies. `terminal` lists IDs and owners; `input` adds a newline, `--no-newline` preserves exact text, and `--eof` closes pipe stdin or sends the platform PTY EOF key. Input works while a debugger wait is pending. Read the [terminal guide](skills/codex-dap/references/terminal.md) for platform prerequisites and EOF behavior.

Modules and selected tests have direct entry points:

```sh
codex-dap launch --module package.entry --args-json '["arg"]' --apply --json
codex-dap test pytest 'tests/test_api.py::test_case[param]' --apply --json
codex-dap test cargo 'module::tests::case' --package crate --lib --apply --json
codex-dap test vitest tests/api.test.ts --name 'test name regex' --apply --json
```

Module launch defaults to debugpy and the configured Python interpreter. The pytest helper uses module launch with `-s`. Cargo builds with `--no-run --message-format=json`, selects one executable, uses its package cwd and an exact libtest filter; use `--test-target NAME` for integration tests. Existing build profiles apply. Vitest resolves the project's package and attaches to one fork worker's inspector; it disables file parallelism and test/hook timeouts. `--args-json` adds runner arguments; `--launch-json` supplies adapter settings (and Vitest runner environment). `testRunnerExited` records the complete Vitest result; runner output is tagged `source:"test-runner"`. Startup failures and shutdown clean owned runner processes. [Python module settings](https://github.com/microsoft/debugpy/wiki/Debug-configuration-settings), [Cargo test options](https://doc.rust-lang.org/cargo/commands/cargo-test.html), [Vitest debugging](https://vitest.dev/guide/debugging).

Setup detects installed adapters and writes resolved commands to `~/.codex/dap.json`. Add `--project` to write `.codex/dap.json` at the Git root. Registration is immediate; `--apply` is an optional acknowledgement. If an adapter is missing, setup prints an install command for the current operating system and the upstream adapter documentation. It does not install debugger packages.

Use `--json` for compact JSON stdout; actionable hints go to stderr and preserve `--json`. Successful `setup --json` returns its registration array. Failures exit 1 with one stdout JSON object: `{error:{code,message,nextCommand}}`; failed setup/doctor diagnostics remain complete in `data`. Long errors preview their first and last 1,024 characters with `error.messageLength`; `--raw` restores full messages. Error codes and recovery commands cross the broker boundary, and the CLI never executes them automatically. See the [error contract](skills/codex-dap/references/errors.md). Launch, attach, sessions and status reports omit repeated capabilities, and termination events omit LLDB diagnostic statistics. Add `--raw` to inspect that metadata; the broker retains the complete data and raw DAP request bodies remain unchanged. Help and version output are text. Relative program paths resolve from the calling directory, and `--cwd` controls the target's working directory. `stack-trace` automatically selects the latest stopped thread; pass `--thread-id` for another thread. Stack pages default to five frames; use the printed `--start-frame` command or set `--levels` explicitly.

Doctor and status report the same information; one discovery call is enough. Scope hints select locals, and variable/evaluation replies print commands for expandable values. Known references from a previous execution stop fail locally with a refresh hint; retrieve fresh scopes before reading variables. The plugin discovers four skills: the shared [codex-dap workflow](skills/codex-dap/SKILL.md), [Rust](skills/codex-dap-rust/SKILL.md), [Python](skills/codex-dap-python/SKILL.md), and [TypeScript/JavaScript](skills/codex-dap-typescript/SKILL.md). Load the shared workflow once and only the matching language sub-skill.

Each CLI process exits after its reply; the background broker retains sessions across separate commands and shells with the same workspace, home and state directory. After an exit or termination event, stack/scopes/variables requests point to reading output and removing that session. A request timeout identifies the method and reset command; the adapter may still be processing it, so a retry can queue behind the original operation.

The 300-event history retains the latest execution-state event while newer output arrives. A log burst preserves the current stop and thread selection, or the final completion event, without increasing the history limit.

Select JSON fields with comma-separated dot paths (`--fields` also enables `--json`):

```sh
codex-dap sessions --json --fields name,state
codex-dap stack-trace --json --fields body.stackFrames.id,body.stackFrames.name,body.stackFrames.source.path
codex-dap variables --variables-reference 41 --json --fields body.variables.name,body.variables.value,body.variables.variablesReference,preview
```

Nesting is preserved and arrays are projected item by item. Selecting a parent includes its complete value, and missing properties are omitted. Array order and positions stay intact; an item without a requested object path becomes an empty object or null. Indices, wildcards and expressions are unsupported. Selection applies after the usual previews and `--raw` handling, changes only output, and preserves exit codes. Failed commands retain their full `error` unless an error path is explicitly selected, for example `--fields error.code,error.nextCommand`. Hints use the complete reply and keep `--json`; choose fields for each subsequent command's shape. Help and version remain text.

Variable output defaults to 20 children. Follow the printed page command or use `variables --start N --limit N`; paging happens over the complete adapter reply so it also works with adapters that ignore DAP ranges. Long values preview 512 characters and include the received display text's `valueLength` or `resultLength`. Page metadata appears as `preview: {start, shown, total, truncated}`. A next page exists when `start + shown < total`; `truncated` also covers skipped earlier children and shortened values. `--raw` restores all children and full adapter values; an explicit page can be combined with `--raw`. Adapters can abbreviate target strings themselves; the [TypeScript sub-skill](skills/codex-dap-typescript/SKILL.md) describes exact-range recovery with short string slices. `--limit 0` lists all children with value previews. Raw `request` replies stay complete unless fields are explicitly selected. Fetching another page queries variables again at the current stop, and `evaluate --raw` evaluates the expression again.

Stack and scope replies print the next inspection command with the returned frame ID or variable reference. `evaluate` defaults to the `watch` context for expressions; it still requires `--apply`, since expressions can call target functions. Missing `--apply` prints a complete shell-quoted retry command for the authorized debugging task. Use `--context repl` explicitly for debugger commands. GDB's REPL interprets names such as `n` as commands. Frame-scoped errors retain the adapter message and include the last reported state and a command to refresh frames. Select sessions using `--session NAME`; extra positional arguments are rejected. Set breakpoints with exactly one of `--lines` or `--breakpoints-json`, using an empty `--lines` explicitly to clear. The `--lines` and `--event` flags accept separate arguments or one string separated by spaces or commas, including Chinese commas; separator-only values are rejected.

Request and inspection JSON has the shape `{method, body}`; use `body.stackFrames`, `body.scopes`, `body.variables` and `body.result`. Control replies expose `afterCursor` at the top level, while events, sessions and output are arrays. Run a command's `--help` for its accepted flags. Inapplicable flags and empty session names fail before execution; PID attach targets a local process, with `--host` reserved for TCP `--port` attach.

For debugpy TCP attach, add `--attach-json '{"redirectOutput":true}'` to capture stdout/stderr in DAP output; the default keeps it in the target's console. Concatenate output events in order before matching text, since one line can span several events.

Some CLI entry files defer loading their implementation. If verified source breakpoints are missed, inspect the wrapper and launch the mapped implementation with the same cwd and arguments. In the tested TypeScript 5.9.3 build, `built/local/_tsc.js` gave stable parser stops while the `tsc.js` wrapper could miss them. Query locations after loading and use explicit line/column breakpoints.

For an external Python environment, run `codex-dap setup python --python /path/to/venv/bin/python` (Windows: `C:\path\venv\Scripts\python.exe`). This pins both debugpy and the launched program to that interpreter. If debugpy is missing, setup prints the install command for that exact environment.

To attach to `python -m debugpy --listen 5678 --wait-for-client app.py`, run `codex-dap attach --port 5678 --adapter debugpy --apply`, set breakpoints, then continue. This connects directly to the existing listener; local debugpy installation is unnecessary for this attach path. Add `--host` for another host.

For a Node target started with `node --inspect-brk=0 app.js`, read the actual inspector port from its `Debugger listening` URL and run `codex-dap attach --adapter js-debug --port PORT --apply`. Keep the target alive across CLI calls. `--host` selects the inspector address; `--attach-json '{"websocketAddress":"ws://..."}'` with a local `--pid` supplies an exact URL. PID-only attach returns `INSPECTOR_ENDPOINT_REQUIRED` before starting the adapter: js-debug's [PID-to-endpoint resolution lives in its VS Code configuration layer](https://github.com/microsoft/vscode-js-debug/blob/v1.140.0/src/ui/configuration/nodeDebugConfigurationResolver.ts#L57-L62). Set breakpoints, continue to finish configuration, and use stopped events to distinguish bootstrap entry from project code.

On Linux, setup also discovers versioned LLVM commands such as `lldb-dap-18` and legacy `lldb-vscode` commands from PATH.

GDB reports `initialized` before launch, so the CLI defers its launch/attach request until breakpoints and `configurationDone` are sent. Source breakpoints can initially report `reason: pending`; inspect breakpoint events after launch for verification. GDB reports its default main-entry stop as a breakpoint, which remains paused for inspection. Continue again to reach your source breakpoint. To run directly to your breakpoint, pass `--launch-json '{"stopOnEntry":false,"stopAtBeginningOfMainSubprogram":false}'`.

Run `codex-dap setup rust` for native LLDB variable inspection. It removes old Rust-toolchain formatter imports from saved `initCommands` and preserves other custom initialization. Complex values can make Rust's Python formatters block LLDB after a successful import; tasks needing them can pass an explicit per-session import through `--launch-json`. For dependencies with missing locals, inspect `cargo build -vv` for `debuginfo=line-tables-only` and enable full debug info for the inspected crate. Rust expression evaluation depends on LLDB's language support; expand positive variablesReference values and test expressions before using them as conditions.

Apple LLDB can report its requested entry stop as `exception / signal SIGSTOP` at dyld's `_dyld_start`. The CLI verifies that exact initial frame and dyld source, then sends the first requested continue or step. Application signals, breakpoints and attach stops remain paused during configuration. A later pause in dyld requires inspection of the current stack and native debugger behavior.

Bundled adapters:

| Adapter | Languages | Transport | Install guide |
| --- | --- | --- | --- |
| LLDB-DAP | C, C++, Rust, Swift, Zig | stdio | [LLDB-DAP](https://lldb.llvm.org/use/lldb-dap.html) |
| GDB DAP | C, C++, Rust | stdio | [GDB manual](https://sourceware.org/gdb/current/onlinedocs/gdb/) |
| debugpy | Python | stdio launch, TCP port attach | [debugpy](https://github.com/microsoft/debugpy/wiki/Command-Line-Reference) |
| js-debug | JavaScript, TypeScript on Node.js | local TCP | [Microsoft js-debug](https://github.com/microsoft/vscode-js-debug#readme) |
| Delve | Go | local TCP | [Delve installation](https://github.com/go-delve/delve/blob/master/Documentation/installation/README.md) |
| Frida | Native processes | stdio | [Frida installation](https://frida.re/docs/installation/) |

`codex-dap setup typescript` prints commands to download the official standalone `js-debug-dap` archive (tested release v1.140.0), extract it under `$CODEX_HOME/adapters`, and register it. To reuse an existing download, run `codex-dap setup typescript --js-debug /path/to/js-debug/src/dapDebugServer.js`. The Node.js launch defaults include source maps, an internal console, and an entry stop. The CLI follows the adapter's `startDebugging` request to its primary target and replays configured breakpoints into that target. Use `--follow-children` to attach named child/worker sessions. For uncompiled TypeScript, supply the project's runtime loader, for example `--launch-json '{"runtimeArgs":["--import","tsx"]}'` when `tsx` is installed in that project.

For tsx/esbuild loaders, also set `"env":{"ESBUILD_WORKER_THREADS":"0"}` in the launch JSON so cold transforms run without waiting for another worker debug session. See the [TypeScript sub-skill](skills/codex-dap-typescript/SKILL.md) for the complete command and source-map checks.

`codex-dap setup frida` prints an npm install command for JavaScript bindings under `$CODEX_HOME/adapters/frida` and the official Frida guide. If npm blocks the native install script, approve the specific Frida dependency in that directory with the npm version's `install-scripts` command, then rerun setup. `codex-dap-frida --check` confirms the binding loads. The Frida adapter supports launch/attach, conditional entry/return breakpoints, deferred module binding, typed sampled traces with aggregate statistics and JSONL output, named instrumentation scripts, memory read/write/search/snapshot/diff, one-shot hardware watches, and gated child sessions. Source-line breakpoints, arbitrary pause and source-level stepping remain unsupported. Read the [Frida workflow](skills/codex-dap/references/frida.md) for limits, commands and ownership.

Custom adapters use JSON in `~/.codex/dap.json` or `<git-root>/.codex/dap.json`:

```json
{
  "adapters": {
    "my-adapter": {
      "command": "/absolute/path/to/adapter",
      "args": ["--stdio"],
      "transport": "stdio",
      "languages": ["my-language"],
      "fileTypes": [".mine"],
      "launchDefaults": {"request": "launch"},
      "attachDefaults": {"request": "attach"}
    }
  }
}
```

For `tcp-listen`, put `${port}` in an adapter argument. codex-dap chooses a free loopback port and connects to it. Adapter commands are started as argument arrays without a shell.

## Debug a program

```sh
codex-dap launch --program app.py --adapter debugpy --args-json '["--verbose"]' --apply
codex-dap set-breakpoints --file app.py --lines 18 42 --apply
codex-dap continue --apply
codex-dap stack-trace --thread-id 1
codex-dap scopes --frame-id 7
codex-dap variables --variables-reference 3
codex-dap evaluate 'value' --frame-id 7 --context watch --apply
codex-dap output
codex-dap terminate --apply
```

Each launch/attach creates a named DAP session in a local per-workspace broker, so subsequent CLI calls reuse the same adapter connection. The first continue or step sends `configurationDone` after breakpoints are installed. A requested entry stop is resumed only when its reason is `entry`; real breakpoints and exceptions remain paused. For attach or `stopOnEntry: false`, the first command completes configuration and returns `requestSent: false`. Wait for a stopped or exit event; repeat an unsent step after the stop. If an expected entry stop does not arrive within five seconds, inspect `codex-dap events` before retrying. Use `codex-dap next --apply` to step over a line; `step-in` and `step-out` are also available. `codex-dap events --event stopped exited terminated breakpoint` filters out unrelated startup events; add `--after N` to inspect events after a cursor. `set-breakpoints` replaces the full breakpoint list for that source file. `codex-dap request METHOD --arguments JSON` exposes DAP requests that do not have a shorthand command.

Check the `set-breakpoints` response for `verified: false`; confirm the source path matches the path recorded in the debug symbols and that the executable includes debug symbols. An adapter may relocate a breakpoint from a non-executable source line; use the returned `line` as the actual location and confirm it in the next `stopped` event. The CLI makes `--file` absolute while preserving symlink aliases. For an unverified path with a different canonical spelling (such as `/tmp` and `/private/tmp`), it prints a complete retry command using the resolved path. Execution-control responses include `afterCursor`; use it in the printed `codex-dap events --after N --event stopped exited terminated --wait 10` query. The wait is bounded to 60 seconds and filters by cursor and event name; an empty list means no matching event arrived. Use `--event breakpoint` separately to read verification updates. Refresh stack frames and scopes after each stop because frame IDs and variable references are stop-scoped. `codex-dap output` shows the latest 100 output events by default; use `--limit N` for up to 300 events.

Commands that can execute code or change a live debug session require `--apply`; the skill tells the agent to use it only when the user's request authorizes the action. `codex-dap shutdown --apply` terminates all sessions registered to the current workspace and stops the broker.

### Linux validation

Version 0.4.1 was exercised in a Lima VM running Ubuntu 24.04 on arm64 with Node.js 22.23.4: Rust under LLDB-DAP 18 and GDB 15.1; Django ORM source under debugpy 1.8.22 through launch and TCP attach; TypeScript 5.9.3 compiler source under js-debug 1.140.0; and a native process under Frida's JavaScript bindings 17.24.3. These flows covered breakpoints, stack/scopes/variables, evaluation, execution control, natural exit, and broker shutdown. Frida rejects source stepping as documented. Linux x86_64 and Windows still need runtime validation.

`output` excludes adapter telemetry; use `events --event output` to inspect raw output events and their categories.

For a loaded source whose breakpoint does not stop, query `codex-dap breakpoint-locations --file src/example.ts --line 8 --end-line 12`. The CLI includes the entire ending line, including with js-debug. Use a returned line and column with `set-breakpoints --breakpoints-json '[{"line":8,"column":11}]' --apply`. If one reported column does not stop, temporarily set several returned columns together, inspect `hitBreakpointIds`, and keep the position that actually hits. If the source has not loaded yet, pause in its caller and query again. Some adapters return no locations for valid native breakpoints; confirm behavior using the stopped event and source frame.

For named sessions, pass the same `--session NAME` on every debugger command. `sessions` reports the target's `state`, the DAP connection's `adapterAlive`, and any `exitCode`. Some adapters emit only `terminated`; `exitCode: null` means the exit code is unknown. Natural exit preserves the session record so final events and output stay readable, including after the adapter exits. Use `terminate --session NAME --apply` to remove the record before reusing its name, or `shutdown --apply` to clear the workspace.

Frida queues simultaneous hook hits, routes evaluation/register reads to the active invocation, and places the current instruction before caller frames. Console logs and structured/binary `send()` messages are exposed as DAP output tagged `source:{name:"frida"}`; native stdout/stderr preserve split UTF-8. Objects/arrays evaluate as JSON text, and register queries refresh live context values. See the [Frida workflow](skills/codex-dap/references/frida.md) for memory/argument edits, return tracing, caller-frame limits and detach ownership.

Frida function breakpoints use DAP's `setFunctionBreakpoints` request. The CLI provides a direct command. For example, launch a native executable and stop at `main`:

```sh
codex-dap launch --program ./app --adapter frida --apply
codex-dap set-function-breakpoints --breakpoints-json '[{"name":"main"}]' --apply
codex-dap continue --apply
codex-dap events --event stopped breakpoint
codex-dap threads
codex-dap stack-trace --thread-id 1234
codex-dap scopes --frame-id 1
codex-dap variables --variables-reference 1
codex-dap evaluate 'args[0].toString()' --apply
```

Use a symbol name, `module!symbol`, or an address such as `0x12345678`. During a function stop, evaluate expressions against Frida's `args`, `context`, and `threadId` values; return stops also expose `retval`. Missing modules/symbols stay pending and bind on load or reload. `modules` and `symbols --module NAME` help find valid names.

For many observations, trace without stopping and request only the summary:

```sh
codex-dap trace sqlite3_exec --capture pointer,utf8 --return-type i32 --max-events 50 --duration 10 --output ./sql.jsonl --apply --json
codex-dap trace-results tr1 --fields body.summary,body.retained,body.dropped
codex-dap untrace tr1 --apply --json
```

Trace/script/search/snapshot extensions require Frida. `memory-read` and `memory-write` use standard DAP requests. Frida watches use `watch --address 0xADDR --size 4`; a hit disarms the hardware watch, and repeating the command re-arms the same helper ID. `--follow-children` configures Frida fork/exec/spawn children through the gate-owning device connection, with named sessions and inherited function breakpoints. Optional traces/scripts belong to their selected session.

## Scope

The standalone package uses DAP stdio and local TCP-listener transports, with direct TCP connections for debugpy port attach. Adapter `startDebugging` requests create named child sessions when following is enabled. `runInTerminal` uses the selected pipe or optional PTY backend. The package supplies its own CLI workflows and omits OMP's interactive debugger UI. Standard DAP methods remain available through `codex-dap request` when the selected adapter supports them.
