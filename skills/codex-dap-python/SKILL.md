---
name: codex-dap-python
description: Debug Python applications and framework source with codex-dap and debugpy. Use for virtual environments, source checkout imports, runtime breakpoints, and TCP attach.
---

Read the [shared codex-dap workflow](../codex-dap/SKILL.md) once if it is not already loaded. Use its session, event-cursor, reference-refresh and cleanup rules; load this skill for Python-specific decisions.

## Pin interpreter and source

Run `codex-dap setup python --python /path/to/venv/bin/python` (Windows: `C:\path\venv\Scripts\python.exe`). Setup pins debugpy and the target to that interpreter; invalid explicit paths fail. `launch --program` takes the **script**, not the interpreter. Pass script arguments with `--args-json`.

```sh
codex-dap setup python --python /path/to/venv/bin/python
codex-dap launch --adapter debugpy --program /path/to/driver.py --session app --apply --json
```

Launch once, then inspect that session. A helper issuing a scopes/variables command must not rerun launch or continue first. After a source breakpoint, follow stack → scopes → locals; resume only when inspection is complete.

Use `launch --module PACKAGE --args-json ARRAY --apply` for `python -m PACKAGE`; it defaults to debugpy and preserves the selected interpreter. Program and module are exclusive. For a pytest nodeid use `test pytest 'tests/test_api.py::test_case[param]' --apply --json`. The helper launches pytest as a module, disables output capture with `-s`, and keeps the nodeid as one argument. `--args-json` adds pytest flags; install the project's declared test dependencies in the pinned environment. Use `run-to` to reach implementation code, then `snapshot` to read the paused scene.

Missing debugpy returns install commands for that environment: `uv pip install --python PATH debugpy` when uv is available, otherwise interpreter-specific pip/ensurepip guidance. Discovery installs nothing; follow the returned commands and rerun setup.

Before debugging a source checkout, verify the selected interpreter imports the intended module (`module.__file__`). Follow the project's editable-install/build procedure when generated version metadata or dependencies are required. Keep the environment/driver outside tracked source and use the same interpreter, cwd, environment and test selection in the direct baseline and DAP launch. Compare outcomes/counts and exit status; harness timing includes debugger pauses.

## Stop in runtime code

Choose an executable line inside the implementation called by the workload. Import/class-definition frames can expose only special/function variables; inspect the stopped source/function and actual locals before evaluating names. After stepping, use the fresh returned frame even if execution has left the function. A correctly paused process stays paused until execution resumes; diagnose the event timeline when a short test disconnects during inspection.

Expandable mappings/objects use the shared variables hints. For a caught exception, debugpy accepts `request setExceptionBreakpoints --arguments '{"filters":[],"exceptionOptions":[{"path":[{"names":["Python Exceptions"]},{"names":["package.ExceptionClass"]}],"breakMode":"always"}]}' --apply`. Use the actual fully qualified exception class. Inspect with `request exceptionInfo --arguments '{"threadId":ID}'`; clear with `{"filters":[]}` before completing. Broad `raised` tracing also stops on handled import/framework probes; enable it at the relevant source stop when needed.

## Attach to an existing listener

For `python -m debugpy --listen 5678 --wait-for-client app.py`, use `codex-dap attach --adapter debugpy --port 5678 --apply` (`--host` for another host). This connects directly to the listener; debugpy is needed in the target environment. Add `--attach-json '{"redirectOutput":true}'` for DAP stdout/stderr capture, otherwise read the target console. Set breakpoints before the first continue.

Use `--follow-children` on launch/test to enable debugpy subprocess debugging, including multiprocessing spawn. Extra targets become named sessions; inspect `childStopped` events and use their `body.childSession` for snapshot/control. Each process keeps its own frame/variable IDs. `--terminal pipe` supports `input()` and redirected stdin with no extra dependency; use `input TEXT --apply` and `input --eof --apply`. `--terminal pty` supplies a real TTY after `setup terminal`.
