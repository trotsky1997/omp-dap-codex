import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { packageRoot } from "./config.js";
async function main() {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 1024 * 1024) return;
    chunks.push(chunk);
  }
  try {
    const event = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!event || typeof event !== "object" || Array.isArray(event)) return;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [join(packageRoot, "dist/cli.js"), "status", "--json"],
      { cwd: event.cwd || undefined, timeout: 8000, maxBuffer: 1024 * 1024 },
    );
    const status = JSON.parse(stdout),
      parts: string[] = [];
    const adapters = status.adapters
      .filter((item: { available: boolean }) => item.available)
      .map((item: { name: string }) => item.name);
    if (adapters.length)
      parts.push(
        `Available DAP adapters: ${adapters.slice(0, 10).join(", ")}.`,
      );
    if (status.sessions.length)
      parts.push(
        `DAP sessions: ${status.sessions.map((item: { name: string; adapter: string; state: string }) => `${item.name} (${item.adapter}, ${item.state})`).join(", ")}.`,
      );
    if (parts.length)
      console.log(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "SessionStart",
            additionalContext:
              parts.join(" ") +
              " Use the codex-dap skill: snapshot reads a paused scene; run-to reaches source; watch tracks data changes; --follow-children names subprocess/worker sessions; --terminal pipe|pty enables input. test starts pytest, Cargo or Vitest. Repeated tasks use recipe/batch or session --stdio; snapshot-save/diff compares values, catch --auto captures exceptions, threads-snapshot folds stacks, profile/restart reuses runs, record preserves evidence, and remote-attach manages SSH/Lima/container endpoints.",
          },
        }),
      );
  } catch {}
}
main();
