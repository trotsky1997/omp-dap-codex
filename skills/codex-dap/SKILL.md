---
name: codex-dap
description: Debug programs with the local DAP CLI. Use for shared debugger commands, session control, inspection, and adapters beyond the language-specific skills.
---

Use `codex-dap` through the shell. Node.js 22+ runs the compiled CLI and background broker; the plugin supplies skills and hooks. Each command exits after replying; named sessions persist.

Load the matching sub-skill only for the language being debugged:

- [codex-dap-rust](../codex-dap-rust/SKILL.md): Cargo targets, debug info, native variable inspection and macOS startup.
- [codex-dap-python](../codex-dap-python/SKILL.md): interpreter selection, editable source checkouts and debugpy.
- [codex-dap-typescript](../codex-dap-typescript/SKILL.md): Node loaders, source maps and js-debug.

Other adapters: [GDB](references/gdb.md), [Frida](references/frida.md). For native tracing, instrumentation scripts, memory inspection, hardware watches or fork/exec following through Frida, load the Frida reference before choosing commands. Read [configuration](references/configuration.md) for custom adapters/transports and [errors](references/errors.md) for recovery contracts.

## Resolve once

Run `codex-dap --version` (0.8.1+) and `codex-dap doctor`. Doctor/status are aliases; one discovery call reports the actual CLI path, adapter names and sessions. `--adapter` takes an adapter name (`lldb-dap`, `debugpy`, `js-debug`); `setup` takes a language. Setup registers immediately; `--apply` is optional. Missing dependencies include installation commands and official docs. Install dependencies authorized by the task, then retry setup.

If PATH lacks the CLI, the plugin root is two directories above this folder. Register it with `npm install --global "<plugin-root>" --ignore-scripts`, or use `node "<plugin-root>/dist/cli.js"`. npm global commands live in `<prefix>/bin` on macOS/Linux and `<prefix>/*.cmd` on Windows. Keep the resolved path if another install shadows it.

Keep the CLI cwd, `CODEX_HOME` and `CODEX_DAP_STATE_DIR` fixed for the entire workflow and cleanup. `--cwd` changes only the target cwd; file arguments resolve from the CLI cwd. For isolated trials create one fresh home/state pair and reuse it. Finish existing sessions and shut down their broker, or use fresh state, when verifying an upgrade: running brokers retain their loaded code.

## Execute and inspect

Prefer `snapshot --json` at a stopped target: one CLI call returns the stop reason, `stopId`, stack frames, top `frameId`, scopes and `body.locals.variables`. It reads one state revision without resuming or evaluating expressions. Defaults are five frames, 20 locals and 512 value characters; use `--levels`, `--limit`, `--raw` and `--fields` to control replies. Expand returned positive references with `variables`; a changed stop returns `SNAPSHOT_CHANGED` with no partial scene.

To reach a source position, use `run-to --file FILE --line N --wait 10 --apply --json`. It installs a temporary breakpoint, finishes startup/continues as needed, waits, captures the stopped scene and restores that file's prior breakpoint list. Check `body.outcome`: `target`, `stopped`, `exited`, `terminated`, `timeout` or `disconnected` or `childStopped`. Other breakpoints/exceptions stay paused. A timeout can leave the target running; the command removes its temporary breakpoint and reports state. `--timeout` bounds the operation; `--wait` bounds the event wait (0–60 seconds). A failed restore returns `BREAKPOINT_RESTORE_FAILED`, the original list and its recovery command.

Use `watch VARIABLE --apply --json` at a stopped, initialized variable. It resolves the top local scope, checks adapter capabilities and preserves existing data breakpoints. Use `--variables-reference ID` for a field in an object. `--wait 10` resumes and returns a stop snapshot while keeping the watch armed; `watches` lists IDs, and `unwatch ID --apply` or `unwatch --all --apply` clears helper watches. Access (`--access write|read|readWrite`) depends on adapter/hardware support. Refresh watches after their storage lifetime ends. `--raw` includes opaque data IDs.

Add `--follow-children` to launch/attach/test for adapter-reported subprocesses and workers. The primary Node target stays in the requested session; extra targets get names such as `default.1`, with `parent` and process metadata in `sessions`. Parent events include `childStarted`, `childStopped` and `childError`; use `body.childSession` for snapshot/control. Run-to/watch waits can return `childStopped` with that child's snapshot. Source/function/exception breakpoints propagate through the subtree; data/instruction addresses remain process-local. Each child has independent state/reference IDs. Termination closes the selected subtree. Following requires adapter `startDebugging` requests; Python uses debugpy subprocess support, Node uses js-debug auto-attach.

For interactive programs, launch with `--terminal pipe` for ordinary stdin or `--terminal pty` for TTY behavior. PTY needs an optional backend: run `setup terminal --json`, follow its installation/repair guidance, then retry. Read `terminal --json` for IDs/owner; send literal `input 'text' --apply` (newline by default), add `--no-newline` for exact text, or use `input --eof --apply`. PTYs support `resize --columns 120 --rows 40 --apply`. Input works while another command waits for a debugger stop. Replies contain byte counts; target output uses normal output events. See [terminal setup and limits](references/terminal.md).

Launch/attach, execution control, breakpoint changes, terminal input/resize, **evaluate**, terminate and shutdown require `--apply`. Evaluation can execute target code. Use it within the user's task authorization. Refusals print a complete quoted retry.

For a controlled driver, save a direct baseline with the same runtime, program, arguments, cwd and environment; keep artifacts outside the source checkout. Pass target arguments with `--args-json ARRAY` and adapter options with `--launch-json OBJECT` / `--attach-json OBJECT`.

1. Launch, then set source breakpoints before the first continue. `set-breakpoints --file FILE --lines N...` replaces that file's list; empty `--lines` clears it. Conditions/columns use `--breakpoints-json '[{"line":20,"column":5,"condition":"ready"}]'`. Check verification, resolved positions and subsequent breakpoint events.
2. Continue, then follow the printed `events --after CURSOR --event stopped exited terminated --wait 10` command. The cursor belongs to that execution request. Empty events mean the bounded wait found no match; inspect state/output. `requestSent:false` means only configuration completed: inspect its stop/exit before sending another execution request. The CLI manages configurationDone.
3. Verify the stopped reason, breakpoint IDs and source frame. `stack-trace` selects the latest stopped thread and returns five frames by default; use its next-page hint or `--levels`. Pass `--thread-id` only for another thread. Follow scopes → locals → expansion hints. A positive `variablesReference` is expandable even when its display is an address/type.
4. Evaluate names from actual locals: `codex-dap evaluate 'EXPRESSION' --session NAME --frame-id ID --apply --json`. Debugger commands use `--context repl`. After every step/continue/new stop, refresh stack/scopes/variables; old IDs can expire or be reused. A step can leave the function. Keep frame IDs, thread IDs and variable references distinct.
5. Clear breakpoints and continue to natural completion. Read events/output before cleanup; concatenate output fields in order. `exitCode:null` records an omitted adapter exit code: compare the direct result/output. `terminate --session NAME --apply` removes one session. `shutdown --apply` stops all sessions and the broker for this workspace; put it in trial cleanup, after inspection.

Use `--session NAME` consistently. PID attach starts with an already running target: pause and wait for its stop, or break on code that will run again. TCP attach uses `--host/--port`; for js-debug this is the Node inspector endpoint. Each command's `--help` gives exact options.

For a source breakpoint that misses, query `breakpoint-locations --file FILE --line N --end-line M` after source load and try returned executable columns. End line is inclusive. Canonical-path warnings include a retry for symlink aliases. Verify the input actually calls the target function.

## Keep replies small

`--json` emits compact stdout; follow-up hints use stderr and preserve JSON mode. Inspection returns `{method,body}`: `body.stackFrames`, `body.scopes`, `body.variables`, `body.result`. Events/output/sessions are arrays; execution replies carry top-level `afterCursor`. Check exit codes and result values.

`--fields A,B` implies JSON and projects comma-separated dot paths through objects/arrays. For example, `--fields body.variables.name,body.variables.value,body.variables.variablesReference,preview` retains expandable locals; `sessions --fields name,state` projects each session. Missing fields are omitted; a parent path keeps its entire value. Select fields for each command's shape. Failures retain the complete `error` unless explicitly selecting `error.*`.

For snapshots use `--fields body.stopId,body.frameId,body.locals.variables.name,body.locals.variables.value,body.locals.variables.variablesReference,body.locals.preview`. A run-to scene is under `body.snapshot`; its event cursor remains top-level `afterCursor`. Snapshot locals expose their scope's `variablesReference` and pagination metadata for follow-up reads.

Variables show 20 children with 512-character value previews. Follow expansion/page hints; `--start N --limit N` selects a page, `--limit 0` shows all children. `preview` gives start/shown/total/truncated; `valueLength` / `resultLength` describe shortened adapter text. `--raw` restores complete adapter values and all children unless a page is explicit. Adapters can abbreviate values themselves; language sub-skills cover recovery. Re-reading variables queries the current stop; re-reading evaluate executes the expression again.

Launch/session/status omit repeated capabilities; termination events omit LLDB statistics. `--raw` restores metadata. Output defaults to the latest 100 useful events (`--limit N`, max 300); `events --event output` exposes raw categories. `request METHOD --arguments OBJECT` retains the raw DAP body; inspection requests are read-only, custom/state-changing requests require `--apply`.

Failures exit 1 with `{error:{code,message,nextCommand}}` on stdout; recovery commands are guidance. Long errors include `messageLength`; use `--raw` for the complete message. Failed setup retains installation guidance in `data[]`; failed doctor retains `data`. Help/version remain text.

## Reuse runs and hand off evidence

For repeated tasks, read [workflows](references/workflows.md): recipes and JSONL batches can launch, set breakpoints, reuse results, assert and clean owned resources. `session --stdio` keeps a JSONL client alive; each mutating row still needs `--apply`. Use per-step `--fields` to limit tokens.

Use named materialized snapshots for cross-stop/run comparisons, `exception-filters` → `catch --auto` → `exception` for exception triage, and `threads-snapshot` for folded paused thread stacks. Profiles save launch/test parameters and portable breakpoints; restart/reconnect re-resolves named watches at the next stop. Recording persists bounded requests/replies/events and inspected state for offline query/export. SSH/Lima/container attach manages tunnels and source mapping; optional SHA-256 checks verify source identity. Read that reference before choosing these commands.
