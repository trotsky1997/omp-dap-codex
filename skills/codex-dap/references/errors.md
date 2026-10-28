# JSON errors

With `--json`, failures exit 1, stdout contains one compact JSON object, and the CLI emits no duplicate error text on stderr:

```json
{
  "error": {
    "code": "SESSION_NOT_FOUND",
    "message": "No session demo. Launch or attach first.",
    "nextCommand": "codex-dap doctor --json"
  }
}
```

`code` is machine-readable; `message` preserves the specific cause. `nextCommand` is a complete command or null. It can require `--apply`; use the existing task authorization. The CLI returns guidance without executing it or retrying the failed operation.

| Code                                  | Recovery                                                                             |
| ------------------------------------- | ------------------------------------------------------------------------------------ |
| `UNKNOWN_COMMAND`, `INVALID_ARGUMENT` | Correct the command using its help                                                   |
| `APPLY_REQUIRED`                      | The returned retry preserves the original arguments and adds `--apply`               |
| `SESSION_NOT_FOUND`                   | Discover current sessions/adapters, then launch or attach                            |
| `SESSION_EXISTS`                      | Inspect the existing session, choose another name, or follow the targeted terminate command before relaunching |
| `STALE_REFERENCE`                     | Refresh stack, scopes and variable IDs at the current stop                           |
| `CAPABILITY_UNAVAILABLE`, `DATA_BREAKPOINT_UNAVAILABLE` | Check adapter capabilities and initialized storage before adding a watch |
| `DATA_BREAKPOINT_REJECTED` | Read adapter message; clear the retained watch with the returned command |
| `WATCH_NOT_FOUND` | List current IDs with watches |
| `CHILD_FOLLOW_DISABLED` | Start the parent with --follow-children |
| `BREAKPOINT_SYNC_FAILED` | Inspect the named child; the parent already accepted the change |
| `NATIVE_TERMINAL_UNAVAILABLE` | Repair Xcode command-line/signing tools and temporary-directory permissions |
| `PTY_UNAVAILABLE` | Run setup terminal with the broker runtime and follow its repair commands |
| `TERMINAL_NOT_FOUND`, `TERMINAL_DISABLED`, `TERMINAL_REQUIRED` | Launch with --terminal pipe or pty; inspect terminal IDs |
| `TERMINAL_INPUT_CLOSED`, `TERMINAL_NOT_PTY` | Inspect terminal state; resize requires PTY mode |
| `INVALID_RECORDING` | Select a codex-dap JSONL journal or exported bundle and inspect the reported entry/format error |
| `NOT_EXCEPTION_STOP` | The current stopped reason is not exception; inspect with snapshot or configure catch filters and resume |
| `NOT_STOPPED`                         | Wait for a stopped event before taking a snapshot                                   |
| `SNAPSHOT_CHANGED`                    | Read a fresh snapshot of the current stop; no partial scene was returned             |
| `BREAKPOINT_RESTORE_FAILED`            | Use the returned original list and recovery command to restore source breakpoints    |
| `TEST_TARGET_AMBIGUOUS`                | Select a Cargo package and lib/integration target from `data.targets`                 |
| `TEST_RUNNER_UNAVAILABLE`              | Install the project's Rust toolchain or declared Vitest dependencies                 |
| `TEST_BUILD_FAILED`, `TEST_STARTUP_FAILED` | Read the build/worker cause; owned startup processes are cleaned on failure         |
| `SESSION_ENDED`, `ADAPTER_EXITED`     | Read captured output before removing the session                                     |
| `ADAPTER_UNAVAILABLE`                 | Follow installation/setup guidance in `data`                                         |
| `ADAPTER_REQUIRED`                    | Select an available adapter from doctor and retry with `--adapter NAME`               |
| `INSPECTOR_ENDPOINT_REQUIRED`         | For js-debug, read the target's inspector URL and attach with `--port PORT` or an explicit WebSocket URL |
| `DAP_REQUEST_FAILED`                  | Inspect the original adapter cause and current frame/state                           |
| `DAP_STARTUP_FAILED`                 | Follow the cursor-filtered event command, then read output for the startup cause       |
| `DAP_REQUEST_TIMEOUT`                 | The backend may still be processing; inspect state or use the returned reset command |
| `IPC_INVALID_RESPONSE`                | Finish old sessions and shut down the older workspace broker                         |
| `CLI_ERROR`                           | Inspect the message for an otherwise unclassified failure                            |

Messages over 2,048 characters preview the first and last 1,024 characters, with optional `error.messageLength` giving the received full length. Codes and recovery commands stay complete; add `--raw` to rerun the command and receive the full message. Retrying an evaluation executes its expression again. JSON errors still emit no duplicate stderr text.

Native filesystem/network error codes can also appear. Error codes and recovery commands survive the broker IPC boundary.

`--fields` implies JSON and selects the emitted fields while preserving exit 1. By default, a failure retains its complete `error` even when the requested success fields are absent. Explicit `error` paths select only those error fields: `--fields error.code,error.nextCommand`. Use `data.language,data.commands` for failed setup arrays or `data.adapters.name,data.adapters.available` for failed doctor diagnostics. Invalid selectors return the normal structured argument error. Fields are projected after message previews; `--raw` restores full messages before projection.

Successful command shapes are unchanged. A failed `setup --json` wraps its full result array in `data`; inspect `data[].commands` and `data[].docs`, including successful entries in a partially configured batch. A failed `doctor --json` wraps the complete status report in `data`, including `data.adapters` and `data.sessions`. `status --json` remains an informational status command. Help and version output are text.

Only flags before a positional `--` delimiter enable JSON mode. An expression passed as `evaluate -- --json` is a literal expression. Without JSON mode, reports and errors retain their human-readable format.
