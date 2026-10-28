import { readFileSync, statSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import type { Readable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { CommandError, displayError } from "./errors.js";
import type { Json } from "./dap/types.js";

type Runner = (
  argv: string[],
  io: { out: (line: string) => void; err: (line: string) => void },
) => Promise<number>;
function rawRow(row: Json | undefined) {
  const argv = row?.argv;
  return (
    Array.isArray(argv) &&
    argv
      .slice(0, argv.includes("--") ? argv.indexOf("--") : undefined)
      .includes("--raw")
  );
}
export function pathValue(value: any, path: string): any {
  for (const key of path.split(".")) {
    if (
      ["__proto__", "prototype", "constructor"].includes(key) ||
      value == null ||
      !Object.hasOwn(Object(value), key)
    )
      return undefined;
    value = value[key];
  }
  return value;
}
export function assertResult(result: unknown, assertions: Json[] = []) {
  if (!Array.isArray(assertions))
    throw new Error("expect must be an array of assertions");
  for (const assertion of assertions) {
    if (!assertion || typeof assertion.path !== "string")
      throw new Error("Each assertion needs a path");
    const value = pathValue(result, assertion.path),
      ops = Object.keys(assertion).filter((k) => k !== "path");
    if (ops.length !== 1)
      throw new Error("Each assertion needs exactly one operator");
    const expected = assertion[ops[0]];
    const ok = {
      equals: () => isDeepStrictEqual(value, expected),
      notEquals: () => !isDeepStrictEqual(value, expected),
      exists: () => (value !== undefined) === expected,
      contains: () =>
        typeof value === "string"
          ? value.includes(String(expected))
          : Array.isArray(value) &&
            value.some((v) => isDeepStrictEqual(v, expected)),
      gt: () =>
        typeof value === "number" &&
        typeof expected === "number" &&
        value > expected,
      lt: () =>
        typeof value === "number" &&
        typeof expected === "number" &&
        value < expected,
    }[ops[0]];
    if (!ok) throw new Error(`Unknown assertion operator: ${ops[0]}`);
    if (!ok())
      throw new CommandError(
        "ASSERTION_FAILED",
        `Assertion failed: ${assertion.path} ${ops[0]} ${JSON.stringify(expected)}`,
        undefined,
        { assertion, actual: value },
      );
  }
}
export function resolveArg(
  value: unknown,
  results: Map<string, unknown>,
): string {
  if (typeof value === "string") return value;
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).length !== 1 ||
    typeof (value as Json).$ref !== "string"
  )
    throw new Error("argv entries must be strings or {$ref: 'step.path'}");
  const [id, ...path] = (value as Json).$ref.split(".");
  const found = path.length
    ? pathValue(results.get(id), path.join("."))
    : results.get(id);
  if (found === undefined)
    throw new Error(`Unresolved reference: ${(value as Json).$ref}`);
  return typeof found === "string" ? found : JSON.stringify(found);
}
export async function executeRow(
  row: Json,
  runner: Runner,
  results: Map<string, unknown>,
  grantApply = false,
) {
  if (
    !row ||
    !Array.isArray(row.argv) ||
    !row.argv.length ||
    row.argv.length > 500
  )
    throw new Error("A request needs argv with 1–500 entries");
  if (
    typeof row.id !== "string" ||
    !/^[\w-]{1,64}$/.test(row.id) ||
    results.has(row.id)
  )
    throw new Error(
      "Each request needs a unique id (1–64 letters, digits, underscores or dashes)",
    );
  let argv = row.argv.map((arg: unknown) => resolveArg(arg, results));
  if (argv[0] === "--json") argv = [argv[1], "--json", ...argv.slice(2)];
  if (["session", "batch", "recipe", "--broker"].includes(argv[0]))
    throw new Error("Nested workflow commands are unsupported");
  if (grantApply && !argv.includes("--apply"))
    argv.splice(
      argv.includes("--") ? argv.indexOf("--") : argv.length,
      0,
      "--apply",
    );
  if (
    !argv.includes("--json") &&
    !argv.includes("--version") &&
    !argv.includes("--help")
  )
    argv.splice(
      argv.includes("--") ? argv.indexOf("--") : argv.length,
      0,
      "--json",
    );
  const output: string[] = [],
    diagnostics: string[] = [];
  const code = await runner(argv, {
    out: (line) => output.push(line),
    err: (line) => diagnostics.push(line),
  });
  let result: any;
  const text = output.join("\n");
  try {
    result = JSON.parse(text);
  } catch {
    result = { text };
  }
  if (code)
    throw new CommandError(
      result.error?.code || "COMMAND_FAILED",
      result.error?.message ||
        diagnostics.join("\n") ||
        `Command exited ${code}`,
      result.error?.nextCommand,
      result,
    );
  assertResult(result, row.expect);
  results.set(row.id, result);
  return {
    id: row.id,
    success: true,
    result,
    ...(diagnostics.length ? { diagnostics } : {}),
  };
}
export function loadFlow(file: string, jsonl = false): Json[] {
  if (statSync(file).size > 8 * 1024 * 1024)
    throw new Error("Workflow input exceeds 8 MiB");
  const text = readFileSync(file, "utf8");
  const value = jsonl
    ? text
        .split(/\r?\n/)
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line))
    : JSON.parse(text);
  const steps = Array.isArray(value) ? value : value?.steps;
  if (!Array.isArray(steps) || !steps.length || steps.length > 500)
    throw new Error("A workflow needs 1–500 steps");
  const ids = new Set<string>();
  for (const row of steps) {
    if (
      !row ||
      typeof row.id !== "string" ||
      !/^[\w-]{1,64}$/.test(row.id) ||
      ids.has(row.id) ||
      !Array.isArray(row.argv) ||
      !row.argv.length ||
      row.argv.length > 500 ||
      typeof row.argv[0] !== "string"
    )
      throw new Error(
        "Each step needs a unique id and a nonempty argv array with a literal command",
      );
    if (row.expect !== undefined && !Array.isArray(row.expect))
      throw new Error("expect must be an array");
    ids.add(row.id);
  }
  return steps;
}
export async function runFlow(
  rows: Json[],
  runner: Runner,
  args: Json,
  canApply: (command: string) => boolean = (_command: string) => true,
) {
  const results = new Map<string, unknown>(),
    output: Json[] = [],
    deadline = Date.now() + (args.timeout || 30) * 1000;
  for (const row of rows) {
    try {
      if (Date.now() >= deadline) throw new Error("Workflow deadline expired");
      const argv = [...row.argv];
      // Each operation receives the remaining budget; no abandoned Promise.race tasks.
      const index = argv.indexOf("--timeout"),
        remaining = String(
          Math.max(1, Math.ceil((deadline - Date.now()) / 1000)),
        );
      if (index >= 0)
        argv[index + 1] = String(
          Math.min(Number(argv[index + 1]), Number(remaining)),
        );
      else
        argv.splice(
          argv.includes("--") ? argv.indexOf("--") : argv.length,
          0,
          "--timeout",
          remaining,
        );
      output.push(
        await executeRow(
          { ...row, argv },
          runner,
          results,
          !!args.apply && canApply(argv[0]),
        ),
      );
    } catch (error) {
      output.push({
        id: row?.id ?? null,
        success: false,
        error: displayError(error, !!args.raw || rawRow(row)),
      });
      if (!args.continueOnError) break;
    }
  }
  const failure = output.find((row) => !row.success);
  return {
    success:
      output.length === rows.length && output.every((row) => row.success),
    ...(failure ? { error: { ...failure.error, stepId: failure.id } } : {}),
    steps: output,
    completed: output.length,
    total: rows.length,
  };
}
export async function serveJsonl(
  input: Readable,
  write: (line: string) => void | Promise<void>,
  runner: Runner,
) {
  const decoder = new StringDecoder("utf8"),
    results = new Map<string, unknown>();
  let buffer = "",
    discarding = false;
  const line = async (text: string) => {
    if (!text.trim()) return;
    let row: Json | undefined;
    try {
      row = JSON.parse(text);
      await write(JSON.stringify(await executeRow(row!, runner, results)));
    } catch (error) {
      await write(
        JSON.stringify({
          id: row?.id ?? null,
          success: false,
          error: displayError(error, rawRow(row)),
        }),
      );
    }
    // Bound handoff state while retaining useful recent results.
    if (results.size > 500) results.delete(results.keys().next().value!);
  };
  for await (const chunk of input) {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let end: number;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const text = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (!discarding) {
        if (Buffer.byteLength(text) > 8 * 1024 * 1024)
          await write(
            JSON.stringify({
              id: null,
              success: false,
              error: {
                code: "INPUT_TOO_LARGE",
                message: "JSONL line exceeds 8 MiB",
              },
            }),
          );
        else await line(text);
      }
      discarding = false;
    }
    if (Buffer.byteLength(buffer) > 8 * 1024 * 1024) {
      if (!discarding)
        await write(
          JSON.stringify({
            id: null,
            success: false,
            error: {
              code: "INPUT_TOO_LARGE",
              message: "JSONL line exceeds 8 MiB",
            },
          }),
        );
      buffer = "";
      discarding = true;
    }
  }
  buffer += decoder.end();
  if (!discarding && buffer.trim()) await line(buffer);
}
