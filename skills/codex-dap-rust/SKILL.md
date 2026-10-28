---
name: codex-dap-rust
description: Debug Rust programs and Cargo examples or tests with codex-dap and LLDB. Use for Rust builds, source breakpoints, locals, and macOS or Linux debugger startup.
---

Read the [shared codex-dap workflow](../codex-dap/SKILL.md) once if it is not already loaded. Use its session, event-cursor, reference-refresh and cleanup rules; load this skill for Rust-specific decisions.

## Select the binary

Run `codex-dap setup rust` to discover LLDB adapters, including versioned Linux LLVM commands. Setup uses native variable inspection and removes old Rust-toolchain `lldb_lookup.py` imports from saved `initCommands`, preserving other custom initialization. Importing a formatter successfully does not establish that reading real values will finish: complex ripgrep locals stalled with Rust's Python formatters and returned promptly without them.

Launch a native binary with an explicit adapter:

```sh
codex-dap launch --adapter lldb-dap --program /path/to/binary --args-json '["arg1"]' --apply --json
```

An executable path has no source-language extension for adapter inference. For a formatter required by a particular task, supply its import explicitly in that session's `--launch-json` `initCommands`; bound the first read with `--timeout 5` and remove that override if inspection stalls.

Build a focused real Cargo example, executable or test with full debug info. For tests, `cargo test --no-run --message-format=json` identifies the test executable; launch that binary with the exact test filter/arguments. Keep `CARGO_TARGET_DIR` outside the source checkout when isolation matters. Run the identical binary/args/cwd/env directly before debugging.

For a libtest case, `test cargo 'module::tests::case' --package CRATE --lib --apply --json` builds and selects its executable automatically. Integration tests use `--test-target NAME`. Multiple executables return `TEST_TARGET_AMBIGUOUS` with choices. The helper uses the package manifest directory as target cwd and passes the exact test name, `--exact --nocapture --test-threads=1`; `--args-json` adds test-binary flags. The selected executable is returned as `program`. Existing Cargo profiles and environment apply; set `--timeout` for the build/startup budget. Source breakpoints can be reached with `run-to`, then inspected with `snapshot`.

Inspect the profile of the crate whose locals you need, including dependencies. A workspace package profile can override the driver's debug setting. If needed, `cargo --config 'profile.dev.package.PACKAGE.debug=2' build ...` overrides that package. `debuginfo=line-tables-only` supports source locations with limited locals.

## Inspect initialized state

Break on an executable statement inside the implementation reached by your input. An address/type with positive `variablesReference` is expandable; follow the variables hint. Formatters improve presentation. Rust method-call evaluation/conditions depend on LLDB's expression language support. If it reports a missing Rust language plugin, use locals/simple field paths or `hitCondition`; test an expression before using it as a condition.

Some entry-point locals are uninitialized. Bound the first variables read with `--timeout 5`. If formatting stalls, terminate that named session and relaunch after relevant initialization, or evaluate a known argument. Repeated scopes/stack requests can queue behind the same stalled adapter request.

## Diagnose macOS startup

Apple LLDB can report its requested launch entry as `exception / signal SIGSTOP` at dyld's `_dyld_start`. The CLI checks that exact initial frame/source and continues to the application breakpoint. Linux LLDB can report an initial SIGSTOP in an unnamed loader frame; the CLI confirms its instruction address maps to the system ELF loader before continuing. Other application/attach signals stay paused.

If events show continued/module reload but no application stop, preserve cursor, threads, stack and output. Compare the exact binary/args/cwd/env under bounded native LLDB before attributing the stall. Allow for initial symbol loading in a large binary. A native startup stall needs adapter/toolchain investigation; retain the unresolved result rather than claiming breakpoint/inspection success.

One observed macOS failure depended on executable location: targets under `Documents/Codex` stalled in dyld's executable-file `open`, while identical copies in a task-owned cache/temp directory launched. If the native comparison reproduces that pattern, build with `CARGO_TARGET_DIR` in the cache/temp directory, or copy the owned binary there and preserve source paths, cwd and arguments. Check executable-relative resources/rpaths when copying. The underlying OS cause remains unresolved; this workaround needs a matching control on the affected machine.

At an initialized local variable, `watch NAME --wait 10 --apply --json` arms a hardware data breakpoint and returns the next stop scene. Read `body.watch.verified` and the actual stop reason; LLDB can report a watchpoint as reason `breakpoint`. Use object variablesReference for fields. Hardware slots and stack-variable lifetimes apply; remove watches with `unwatch ID --apply`. `--terminal pipe|pty` enables LLDB runInTerminal for interactive programs; PTY uses the optional backend from `setup terminal`. Native child following depends on the adapter reporting DAP startDebugging requests.

On macOS, Apple LLDB defaults to a pipe terminal and a private debuggable launcher to complete native attach/exec startup. `terminal`/`input` work immediately; use `--terminal pty` when TTY behavior is required. The temporary launcher is removed with the session and preserves the original Xcode SDK. `NATIVE_TERMINAL_UNAVAILABLE` means the Xcode signing tools or temporary directory need repair. Older Linux LLDB builds can lack DAP data breakpoints; inspect `sessions --raw --fields name,adapter,capabilities.supportsDataBreakpoints` before selecting a build with watch support.
