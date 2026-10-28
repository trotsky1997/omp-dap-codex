import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { CommandError } from "./errors.js";

export const appleLldb = (command: string) =>
  process.platform === "darwin" &&
  /\/(?:CommandLineTools|[^/]+\.app\/Contents\/Developer)\/usr\/bin\/lldb-dap$/.test(
    command,
  );

export function lldbLauncher(source: string) {
  const directory = mkdtempSync(join(tmpdir(), "codex-dap-lldb-"));
  const command = join(directory, "lldb-dap");
  try {
    copyFileSync(source, command);
    const load = execFileSync("otool", ["-l", source], {
      encoding: "utf8",
      timeout: 5000,
    });
    const rpaths = new Set(
      [
        ...load.matchAll(
          /cmd LC_RPATH\s+cmdsize \d+\s+path (.+) \(offset \d+\)/g,
        ),
      ]
        .map((match) => match[1])
        .filter(
          (path) =>
            path.startsWith("@loader_path/") ||
            path.startsWith("@executable_path/"),
        )
        .map((path) =>
          resolve(
            dirname(source),
            path.replace(/^@(loader|executable)_path\//, ""),
          ),
        ),
    );
    for (const path of rpaths)
      execFileSync("install_name_tool", ["-add_rpath", path, command], {
        stdio: "pipe",
        timeout: 5000,
      });
    const entitlements = join(directory, "entitlements.plist");
    writeFileSync(
      entitlements,
      '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>com.apple.security.get-task-allow</key><true/><key>com.apple.security.cs.disable-library-validation</key><true/></dict></plist>',
      { mode: 0o600 },
    );
    // Apple signs its launcher as a platform binary, which cannot be attached by its debugger.
    execFileSync(
      "codesign",
      ["--force", "--sign", "-", "--entitlements", entitlements, command],
      { stdio: "pipe", timeout: 10000 },
    );
    return { command, directory };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw new CommandError(
      "NATIVE_TERMINAL_UNAVAILABLE",
      `Could not prepare a private LLDB launcher: ${error instanceof Error ? error.message : String(error)}. Check the Xcode command-line tools and writable temporary directory.`,
      "codex-dap setup rust --json",
    );
  }
}
