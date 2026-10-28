# Reusable debugging workflows (0.8.0+)

Read this when a debugging task needs repeated runs, assertions, handoff evidence or a remote target. Use the matching language skill for the actual launch configuration.

## Recipes, batches and persistent JSONL

`recipe FILE` previews a JSON document with `steps`. Each step has a unique `id`, CLI `argv` and optional `expect` assertions. Run with `--apply` after the user's debugging task authorizes execution. `batch --input FILE` accepts the same rows as JSONL; `--continue-on-error` collects independent failures. Both clean their newly created debugger sessions and recordings on success or failure; `--keep-sessions` keeps them for follow-up inspection. Existing and concurrent sessions have separate ownership. Attach cleanup detaches and leaves the external target running. They keep the workspace broker available.

```json
{
  "steps": [
    {"id":"launch","argv":["launch","--program","app.py","--session","trial"]},
    {"id":"break","argv":["set-breakpoints","--file","app.py","--lines","12","--session","trial"]},
    {"id":"go","argv":["continue","--session","trial"]},
    {"id":"stop","argv":["events","--session","trial","--after",{"$ref":"go.afterCursor"},"--event","stopped","--wait","10"],"expect":[{"path":"0.event","equals":"stopped"}]},
    {"id":"capture","argv":["snapshot-save","baseline","--session","trial","--replace"],"expect":[{"path":"complete","equals":true}]}
  ]
}
```

Use the actual event reason, breakpoint ID and source frame for assertions that distinguish the intended stop from another breakpoint or exception. Paths use dot-separated own properties and array indices. Operators: `equals`, `notEquals`, `exists`, `contains`, `gt`, `lt`, one per assertion. `$ref` values reuse successful prior results. These workflows run CLI commands and assertions; shell commands and JavaScript evaluation are absent. Normal debugger evaluate requests still require execution authorization. `--timeout` gives each step the remaining workflow budget; explicit event `--wait` remains its own bound. Prefer `--fields` on each step to reduce returned tokens. For a compact workflow receipt, use top-level `--fields success,completed,total,steps.id,steps.success`; internal result references still use step outputs. A failed workflow exposes `error.stepId` and its cause, retained automatically when the selected fields omit error. Workflow and JSONL errors use the normal bounded head/tail preview with `messageLength`; workflow-level or per-row `--raw` restores complete messages.

For a long Agent interaction, start `codex-dap session --stdio` once and keep its stdin open. Send one row per line:

```json
{"id":"sessions","argv":["sessions","--fields","name,state"]}
{"id":"stop","argv":["snapshot","--session","trial","--fields","body.stopId,body.locals.variables"]}
```

Every response is one JSONL object `{id,success,result}` or `{id,success:false,error}`. Mutating requests need `--apply` in their own argv. Invalid rows return an error and subsequent rows remain usable. EOF closes the JSONL client; explicitly terminate sessions or shut down the workspace broker when finished. Inputs are bounded to 8 MiB/row and the most recent 500 successful result references.

## Materialized snapshots and comparison

```sh
codex-dap snapshot-save before --depth 2 --limit 20 --nodes 200 --json
codex-dap snapshot-save after --json
codex-dap snapshot-diff before --against after --json
codex-dap snapshot-diff before --ignore /Locals/time --json
codex-dap snapshot-list --json
codex-dap snapshot-forget before --apply
```

Snapshot-save returns metadata by default; `--raw` returns materialized nodes and `--fields nodes.path,nodes.value` selects values. Snapshots save bounded local values under stable JSON Pointer paths (`/Locals/item/count`). They omit ephemeral frame and variable handles; fresh live inspection is required for expansion. `snapshot-diff NAME` compares to the current stop; `--against NAME` compares two saved snapshots offline. `gaps`, `unknown` and `complete:false` expose limits, recursion and shortened values. Missing values below an incomplete subtree stay unknown. Adapter-generated value summaries may differ from the full runtime object. Stores are private, per workspace, under the CLI state directory and survive broker shutdown.

## Exceptions and thread stacks

First discover `exception-filters --json`, then select returned IDs: `catch --filters-json '["raised"]' --auto --apply --json`. `--options-json` accepts native DAP exception options. `exception --json` requires the current stop reason to be `exception`, then reads `exceptionInfo`, including adapter cause details, and bounded stack/locals. An ordinary breakpoint returns `NOT_EXCEPTION_STOP` with a snapshot recovery command; running targets return `NOT_STOPPED`. With `--auto`, exception stops are captured without an extra Agent round trip. Capture uses the same stop revision throughout; a changing target discards that capture. Unsupported `exceptionInfo` appears as a partial error alongside stack data.

`threads-snapshot --limit 20 --levels 5 --json` collects stacks at a paused stop, folds identical stacks and reports per-thread errors. Pause explicitly before diagnosing a running hang. Limited or unsupported thread inspection appears in `errors`/`truncated`; infer a lock cycle only from additional evidence.

## Profiles, restart and reconnect

```sh
codex-dap profile save app --session trial
codex-dap profile list --json
codex-dap profile show app --json
codex-dap profile import --file .vscode/launch.json --json
codex-dap profile import --file .vscode/launch.json --apply --json
codex-dap profile run app --session rerun --apply --json
codex-dap restart --session rerun --apply --json
codex-dap reconnect --session remote --apply --json
```

A profile run requires an unused session name. `SESSION_EXISTS` preserves the existing target and suggests listing sessions; choose another name or explicitly restart the current session.

Profile run, restart, reconnect and remote attach return a newly configured session; follow their `continue --apply` hint to complete startup, then the cursor-based events hint. They omit repeated capabilities by default; `--raw` restores them.

Profiles persist launch/attach/test parameters, source/function/exception breakpoints and semantic top-level named watches. Restart relaunches the saved target. Attach sessions detach and reattach; `reconnect --pid/--port` overrides an endpoint that changed. Source breakpoints are installed before configuration completes. Named watches resolve at a matching source/function frame after entry; temporarily unavailable variables retry at up to five stops, with pending/errors visible in sessions; address/frame-specific watches are reported in `skippedWatches`. Inspect `watches` after startup for verification. Native Frida trace definitions, injected scripts and process addresses need fresh installation in a new process.

Profiles keep environment values in private mode-0600 files; `profile show` redacts them and `--raw` reveals them. JSONC `launch.json` import supports debugpy/python, node/pwa-node, lldb/lldb-dap and frida, comments, trailing commas, `${workspaceFolder}`, `${env:VAR}` and `${file}` with `--source-file`. VS Code tasks, command/input substitution and unsupported adapters return configuration errors. Import validates all configurations before writing; `--replace` explicitly replaces existing profiles. `profile remove NAME --apply` removes one.

## Recording and offline handoff

```sh
codex-dap record start --name investigation --max-bytes 16777216 --apply --json
codex-dap snapshot-save stop1 --json
codex-dap record stop --apply --json
codex-dap record query --name investigation --kind event --event stopped --after 0 --limit 20 --json
codex-dap record export --name investigation --output investigation.json --apply --json
```

The journal persists DAP requests, replies, events and materialized snapshots/exceptions beyond the live event ring. It starts with CLI version, adapter/session metadata and bounded workspace source hashes/revision. It records inspected state; expanding every runtime object is explicitly bounded by snapshot options. Default size is 16 MiB, maximum 64 MiB; entries over 1 MiB retain a truncation marker. `record status` exposes automatic byte-limit/write-failure shutdown. Export uses exclusive creation and refuses to overwrite an existing file. Queries work after session termination and broker restart; `--file` selects a JSONL journal or exported recording bundle, including formatted JSON; filters and sequence cursors work with either. Unknown formats and malformed rows return `INVALID_RECORDING`. Both support `--fields`.

Recordings use mode-0600 files. Common environment, credential and authorization fields are redacted. Arbitrary application output and custom secrets can still be sensitive; inspect a recording before sharing. Saved snapshots also contain actual application values.

## SSH, Lima and containers

```sh
codex-dap remote-attach --vm running-vm --port 5678 --adapter debugpy --protocol dap --local-root /local/project --remote-root /srv/project --apply --json
codex-dap remote-attach --ssh user@host --port 9229 --protocol inspector --adapter js-debug --local-root /local/project --remote-root /srv/project --apply --json
codex-dap remote-attach --container app --port 5678 --adapter debugpy --apply --json
codex-dap remote-check --vm running-vm --port 5678 --local-file /local/project/app.py --remote-file /srv/project/app.py --node /path/to/node --json
```

Start the target's DAP server or Node inspector through its own toolchain. DAP mode connects to that server; inspector mode uses local js-debug. SSH uses the existing host key/authentication configuration and an owned loopback tunnel. Lima reads a named Running VM's SSH config and never starts a VM. Containers require an already published local Docker port; remote Docker endpoints require an explicit SSH workflow. Use source mappings appropriate to debugpy, js-debug or lldb-dap; custom adapters accept native `--attach-json` mappings.

`remote-check` compares SHA-256 through remote Node.js, with a 16 MiB source-file bound. Optional `--local-file/--remote-file` on attach performs the check before publishing a session and fails on mismatch. `--node` selects remote Node; SSH defaults to a POSIX shell and `--remote-shell powershell` selects a PowerShell command. Container execution uses argv directly. Missing SSH, Docker, Lima, remote Node or an unpublished port returns a tool/endpoint error. Reconnect rebuilds the owned tunnel and reapplies portable breakpoints. Termination, failed startup and broker shutdown close owned tunnels; external debug servers stay externally owned. Windows source paths and OpenSSH require the corresponding host/remote tool installations.
