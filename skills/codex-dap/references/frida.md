# Frida

Use `codex-dap setup frida --json` to register the backend and obtain the optional JavaScript binding installation command and official docs. Run setup with the workflow's CODEX_HOME; setup writes its adapter config immediately. When npm blocks native scripts, approve the named Frida package in that adapter directory, rebuild it and retry. `codex-dap-frida --check` verifies binding loading. The CLI uses Node.js; Frida bindings live in `$CODEX_HOME/adapters/frida/node_modules`.

Start with a function in a process you launched for the task. For an exported native `add(int, int)`:

```sh
codex-dap launch --program ./app --adapter frida --apply --json
codex-dap set-function-breakpoints --breakpoints-json '[{"name":"add"}]' --apply --json
codex-dap continue --apply --json
codex-dap events --after CURSOR --event stopped terminated --wait 10 --json
codex-dap snapshot --levels 3 --limit 8 --json
codex-dap evaluate '({a:args[0].toInt32(),b:args[1].toInt32(),threadId})' --apply --json
```

Keep CLI cwd, CODEX_HOME, state directory and `--session NAME` fixed across calls. Breakpoint names accept a symbol, `module!symbol`, or hexadecimal address. Use `modules --limit 20` and `symbols --module NAME --query TEXT` to discover modules, exports and debug symbols. Unresolved names return `pending:true` and bind automatically on module load; breakpoint events announce verification, unloading and rebinding. A typo can stay pending forever, so check discovery results. `set-function-breakpoints` replaces the whole function list; pass `[]` to clear it after continuing the current stop.

Frida 17.24.3 was used for acceptance. Thread metadata comes from attachThreadObserver, which avoids context polling inside paused hooks. Frida pauses inside function hooks. Concurrent hits are queued and presented one at a time. The latest published stopped event identifies the active thread; continue releases that hook and can immediately present another stop. Refresh stack/scopes after every continue. Explicitly selecting another thread or a caller frame for arguments/registers returns an error. The stack starts with the active instruction, followed by caller addresses. Source `line:0` denotes unavailable debug information. Source-line breakpoints, arbitrary pause and source-level stepping are unsupported.

## Select the useful stop

Function breakpoints support JavaScript `condition`, `hitCondition` (`N`, `>=N`, `<=N`, `>N`, `<N`, `==N`, `%N`), and `when:"entry"|"return"`. Counts belong to each breakpoint and reset when the list is replaced. Expressions can use `args`, `context`, `threadId` and `hitCount`; return stops also expose `retval`. Conditions run inside the target. A condition error is reported once and execution continues. Return stops retain the first eight entry argument pointers; the native call has already consumed them.

```sh
codex-dap set-function-breakpoints --breakpoints-json '[{"name":"add","hitCondition":">=10","condition":"args[0].toInt32() < 0"}]' --apply --json
codex-dap set-function-breakpoints --breakpoints-json '[{"name":"add","when":"return","condition":"retval.toInt32() === -1"}]' --apply --json
```

At a return stop, `evaluate 'retval.replace(42)' --apply` changes the native return value. Verify the target's subsequent output.

## Trace without stopping

Prefer `trace` when the task needs many observations. It uses entry/return hooks, records per-call IDs, thread IDs, timestamps, decoded values and elapsed milliseconds, and maintains count/min/max/total-duration and bounded return-value frequency statistics. It never waits for continue.

```sh
codex-dap trace sqlite3_exec --capture pointer,utf8 --return-type i32 --sample 1 --max-events 50 --duration 10 --output ./sql.jsonl --apply --json
codex-dap traces --json
codex-dap trace-results tr1 --limit 5 --json
codex-dap trace-results tr1 --fields body.summary,body.retained,body.dropped
codex-dap untrace tr1 --apply --json
```

Types are `pointer`, `i32`, `u32`, `utf8`, and `void` for returns only. Supply the actual native ABI types; float arguments require a custom script. Capture at most 16 arguments. UTF-8 capture reads up to 256 bytes, reports truncation or inaccessible memory, and stops at NUL. `--condition` filters completed calls and may use `retval`; `--sample N` retains every Nth matching call. Counts include unsampled calls. Time measurements use millisecond resolution and include instrumentation overhead. `--backtrace` adds stack data only when needed.

The latest `--max-events` records are retained (default 100, max 1000). `received`, `retained`, `dropped`, and `written` distinguish the ring buffer from JSONL output. An explicit output file is created privately and must not exist; it receives all sampled records, independent of the ring limit. Bound disk use with sampling/duration or stop the trace. Write errors remain visible as `fileError`. Duration automatically detaches the hook. Stop and natural exit retain results until session cleanup; at most 32 active/recent trace definitions are kept, evicting old inactive definitions when needed. Trace records use `trace-results`, outside the broker's 300-event output ring.

## Reuse an instrumentation script

```sh
codex-dap script-load ./slow-sql.js --name sql --apply --json
codex-dap scripts --json
codex-dap script-load ./slow-sql.js --name sql --replace --apply --json
codex-dap script-unload sql --apply --json
```

Each file runs in a separate Frida script runtime. Keep that script's state on its own globalThis; the main `evaluate` runtime is separate. Replacement unloads the old runtime first, then loads the new source. A failed replacement can leave that name unloaded; inspect `scripts` and repair the source. A failure unloading the old runtime preserves its registration. Script logs and send messages include `scriptName`. Session cleanup unloads all scripts. Files are limited to 1 MiB, with at most 16 loaded scripts.

## Inspect and compare memory

```sh
codex-dap memory-read 0xADDRESS --count 64 --format hex --json
codex-dap memory-search 0xADDRESS --count 4096 --pattern '01 ?? ff' --limit 10 --json
codex-dap memory-snapshot 0xADDRESS --name before --count 64 --json
codex-dap memory-write 0xADDRESS --offset 4 --data '00 ff 01' --apply --json
codex-dap memory-diff before --limit 10 --json
codex-dap memory-forget before --apply --json
```

Read format accepts hex, utf8 or base64; `--raw` retains the DAP base64 body. Read/write map to standard DAP readMemory/writeMemory. Frida search and named snapshots use extensions. Operations accept up to 65536 bytes; snapshot/diff comparison uses the original address, offset and length. At most 16 snapshots are kept. Diff reports total changed bytes and bounded changed ranges, with up to 32 preview bytes per range. Search stops after the requested matches plus one and reports `truncated`. Pause for a stable before/after comparison when the target also writes that memory.

## Find the writer with a hardware watch

At a stopped target:

```sh
codex-dap watch --address 0xADDRESS --size 4 --access write --apply --json
codex-dap continue --apply --json
codex-dap watches --json
codex-dap snapshot --json
```

The Frida backend supports one region of 1, 2, 4 or 8 bytes, across observed threads. Address alignment and access types depend on the OS/hardware; a failed native installation returns an error. Function conditions do not apply to hardware watches. A hit disarms the watch before returning a data-breakpoint stop. The watch remains listed with `verified:false`; repeat the same watch command at a stop to re-arm it with the same helper ID, or use `unwatch`. This one-shot behavior permits execution to resume without immediately trapping on the same instruction. The feature uses Frida's exception handler; custom scripts installing their own exception handler can conflict.

## Follow fork, exec and spawned children

Launch/attach with `--follow-children`. Frida child gating holds each child until a named child session attaches, inherits function breakpoints and finishes configuration. The adapter reuses the owning Frida device connection and authenticates private local child transports. Exec replacement can create a further child session for the new image; use `sessions` and `childStopped` events to choose the active name. Each child has independent reference IDs. Trace definitions and optional user scripts are per session; install them in the child session that needs them. Parent shutdown closes the subtree and private transports. Failed child startup reports an error and releases the gate. `fridaChild` events expose PID/parent PID/origin for diagnosis.

At the active hook, expressions can use `args`, `context` and `threadId`. ABI values in args are NativePointers: use `toInt32()` for native int arguments and the appropriate pointer/string APIs for addresses. The selected snapshot scope can be General-purpose registers; inspect its name and presentationHint. Register reads are live, including changes made through evaluation. Query Vector/FPU registers only when needed; vector values are hexadecimal bytes.

For writable memory of known capacity, use `args[N].readUtf8String()` / `writeUtf8String()` or `readByteArray()`. Assigning `args[N]=ptr(VALUE)` changes the native argument. Keep allocations used by the program alive, e.g. `globalThis.newText=Memory.allocUtf8String('text'); args[N]=globalThis.newText`. A NativeFunction with the exact ABI signature can invoke a target function; choose a reentrant function whose locks are available at this stop.

Evaluation returns primitives/pointers as readable strings and ordinary objects/arrays as JSON text. CLI previews default to 512 result characters. Inspect `resultLength` and use `--raw` before machine-parsing a longer result string. Prefer bounded selections such as:

```sh
codex-dap evaluate 'Process.enumerateModules().slice(0,4).map(m=>({name:m.name,base:m.base,size:m.size}))' --apply --raw --json
```

Use globalThis for state retained across evaluations. For nonblocking return tracing, install an extra hook before continuing:

```sh
codex-dap evaluate "globalThis.traceHook=Interceptor.attach(Module.getGlobalExportByName('add'),{onLeave(retval){send({kind:'return',value:retval.toInt32()})}});'tracing'" --apply --json
codex-dap output --fields source.name,data,level,binary.bytes --json
```

An onLeave hook can modify its return value with `retval.replace(VALUE)`. Frida console logs and `send()` payloads become output events tagged `source:{name:"frida"}`; structured payloads stay in `data`. Binary attachments use `binary:{encoding:'base64',data,bytes}`. Select binary.data only when needed. Target stdout/stderr remain separate categories and preserve split UTF-8. Different sources arrive asynchronously; put a call ID in trace data for correlation. For hot paths, aggregate results in globalThis and send bounded summaries. The broker retains 300 recent events.

For PID attach, run `attach --pid PID --adapter frida --apply`. The program keeps its existing stdout/stderr destination. To leave it running, use `request disconnect --arguments '{"terminateDebuggee":false}' --apply`, then remove the retained record with terminate. `terminate --apply` on an active Frida session kills its target; shutdown closes every session in this workspace/state. Natural exit can leave exitCode null; verify captured target output or the externally owned process result. Final events/output stay readable until the retained record is removed.

Device IDs can be supplied through launch/attach JSON for Frida's getDevice API. Local launch/attach were exercised on macOS and Linux; phone/remote-device access depends on the corresponding Frida environment. See the [official JavaScript API](https://frida.re/docs/javascript-api/) and [installation guide](https://frida.re/docs/installation/).
