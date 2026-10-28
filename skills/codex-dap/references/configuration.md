# Custom adapter configuration

The CLI merges `~/.codex/dap.json` and `<git-root>/.codex/dap.json`, with workspace entries overriding user entries:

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

Adapters may use `stdio` or `tcp-listen` transport. The latter replaces `${port}` in adapter arguments, starts the adapter, and connects to its loopback TCP listener. No YAML or shell-based adapter commands are supported.

For local TCP adapters the CLI accepts `startDebugging` for the primary target and optional named subprocess/worker sessions with `--follow-children`. `--terminal pipe|pty` handles adapter `runInTerminal` requests; see [terminal setup](terminal.md). Native adapters retain their own launch/attach arguments.

Use [reusable workflows](workflows.md) for private launch profiles, `launch.json` import, restart/reconnect and managed SSH/Lima/container endpoints with source mappings.
