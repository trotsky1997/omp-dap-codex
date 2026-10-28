import { createRequire } from "node:module";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { terminalModule } from "./config.js";
import { CommandError } from "./errors.js";
import { spawnProcess, type AdapterProcess } from "./dap/runtime.js";
import type { Json } from "./dap/types.js";

interface Pty {
  pid: number;
  write(text: string): void;
  resize(columns: number, rows: number): void;
  kill(signal?: string): void;
  onData(listener: (data: string) => void): unknown;
  onExit(
    listener: (event: { exitCode: number; signal?: number }) => void,
  ): unknown;
}
export class Terminal {
  pid?: number;
  exitCode: number | null = null;
  inputClosed = false;
  columns: number;
  rows: number;
  private pipe?: AdapterProcess;
  private pty?: Pty;
  private queue = Promise.resolve<unknown>(undefined);
  private completed = Promise.withResolvers<void>();
  private closing?: Promise<void>;
  constructor(
    readonly id: string,
    readonly mode: "pipe" | "pty",
    args: Json,
    cwd: string,
    output: (category: string, data: string) => void,
    exit: (code: number) => void,
    dimensions: Json = {},
  ) {
    if (
      !Array.isArray(args.args) ||
      !args.args.length ||
      args.args.some((v: unknown) => typeof v !== "string") ||
      !args.args[0]
    )
      throw new CommandError(
        "INVALID_ARGUMENT",
        "runInTerminal requires an argv array of strings",
      );
    if (args.argsCanBeInterpretedByShell)
      throw new CommandError(
        "INVALID_ARGUMENT",
        "Terminal arguments use literal argv; shell interpretation is not enabled",
      );
    if (args.cwd !== undefined && typeof args.cwd !== "string")
      throw new CommandError("INVALID_ARGUMENT", "Terminal cwd must be a path");
    cwd = resolve(cwd, args.cwd || ".");
    if (!existsSync(cwd) || !statSync(cwd).isDirectory())
      throw new CommandError(
        "INVALID_ARGUMENT",
        `Invalid terminal cwd: ${cwd}`,
      );
    this.columns = dimensions.columns ?? 80;
    this.rows = dimensions.rows ?? 24;
    this.checkSize(this.columns, this.rows);
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (args.env !== undefined) {
      if (!args.env || typeof args.env !== "object" || Array.isArray(args.env))
        throw new CommandError(
          "INVALID_ARGUMENT",
          "Terminal env must be an object",
        );
      for (const [key, value] of Object.entries(args.env)) {
        if (value !== null && typeof value !== "string")
          throw new CommandError(
            "INVALID_ARGUMENT",
            "Terminal environment values must be strings or null",
          );
        if (value === null) delete env[key];
        else env[key] = value as string;
      }
    }
    const finished = (code: number) => {
      this.exitCode = code;
      this.completed.resolve();
      exit(code);
    };
    if (mode === "pipe") {
      const job = (this.pipe = spawnProcess(args.args, {
        cwd,
        env,
        detached: true,
        stdin: "pipe",
        externalReap:
          process.platform === "darwin" &&
          args.args.includes("--launch-target"),
        onOutput: output,
      }));
      this.pid = job.pid;
      void job.stdout.pipeTo(new WritableStream()).catch(() => {});
      void job.exited.then((code) =>
        finished(typeof code === "number" ? code : 1),
      );
    } else {
      const path = terminalModule();
      if (!path)
        throw new CommandError(
          "PTY_UNAVAILABLE",
          "The optional PTY backend is missing. Run setup terminal for installation commands.",
          "codex-dap setup terminal --json",
        );
      try {
        const sdk = createRequire(import.meta.url)(path);
        this.pty = sdk.spawn(args.args[0], args.args.slice(1), {
          cwd,
          env,
          name: "xterm-256color",
          cols: this.columns,
          rows: this.rows,
        });
        this.pid = this.pty!.pid;
        this.pty!.onData((data) => output("stdout", data));
        this.pty!.onExit((event) => finished(event.exitCode));
      } catch (error) {
        try {
          this.pty?.kill();
        } catch {}
        throw new CommandError(
          "PTY_UNAVAILABLE",
          `PTY startup failed: ${error instanceof Error ? error.message : String(error)}. Check the backend with the CLI's Node runtime.`,
          "codex-dap setup terminal --json",
        );
      }
    }
    if (!Number.isSafeInteger(this.pid) || this.pid! < 1)
      throw new CommandError(
        "TERMINAL_START_FAILED",
        `Could not start terminal command ${args.args[0]}`,
      );
  }
  summary() {
    return {
      id: this.id,
      mode: this.mode,
      pid: this.pid,
      alive: this.exitCode === null && !this.closing,
      exitCode: this.exitCode,
      inputClosed: this.inputClosed,
      ...(this.mode === "pty"
        ? { columns: this.columns, rows: this.rows }
        : {}),
    };
  }
  input(text: string | undefined, newline: boolean, eof: boolean) {
    const task = this.queue.then(async () => {
      if (this.exitCode !== null || this.closing || this.inputClosed)
        throw new CommandError(
          "TERMINAL_INPUT_CLOSED",
          "The terminal input is closed",
        );
      if (text !== undefined && typeof text !== "string")
        throw new CommandError(
          "INVALID_ARGUMENT",
          "Terminal input must be text",
        );
      let data = text ?? "";
      if (text !== undefined && newline && !/[\r\n]$/.test(data))
        data += this.pty ? "\r" : "\n";
      if (Buffer.byteLength(data) > 1024 * 1024)
        throw new CommandError(
          "INVALID_ARGUMENT",
          "Terminal input exceeds 1 MiB",
        );
      try {
        if (this.pipe) {
          if (data) await this.pipe.stdin.write(data);
          if (eof) {
            await this.pipe.stdin.end();
            this.inputClosed = true;
          }
        } else {
          if (data) this.pty!.write(data);
          if (eof)
            this.pty!.write(process.platform === "win32" ? "\x1a\r" : "\x04");
        }
      } catch (error) {
        throw new CommandError(
          "TERMINAL_INPUT_CLOSED",
          `Input failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return {
        terminalId: this.id,
        writtenBytes: Buffer.byteLength(data),
        eofSent: eof,
      };
    });
    this.queue = task.catch(() => {});
    return task;
  }
  private checkSize(columns: number, rows: number) {
    if (
      ![columns, rows].every(
        (n) => Number.isSafeInteger(n) && n >= 1 && n <= 1000,
      )
    )
      throw new CommandError(
        "INVALID_ARGUMENT",
        "Terminal dimensions must be integers between 1 and 1000",
      );
  }
  resize(columns: number, rows: number) {
    this.checkSize(columns, rows);
    if (!this.pty)
      throw new CommandError(
        "TERMINAL_NOT_PTY",
        "Pipe terminals have no window size. Launch with --terminal pty.",
      );
    if (this.exitCode !== null || this.closing)
      throw new CommandError(
        "TERMINAL_INPUT_CLOSED",
        "The terminal has exited",
      );
    this.pty.resize(columns, rows);
    this.columns = columns;
    this.rows = rows;
    return this.summary();
  }
  close() {
    return (this.closing ??= (async () => {
      if (this.exitCode !== null) return;
      if (this.pipe) {
        this.pipe.kill();
        await this.pipe.exited;
        return;
      }
      const kill = (signal: NodeJS.Signals) => {
        try {
          if (process.platform !== "win32") process.kill(-this.pid!, signal);
          else this.pty!.kill();
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "EPERM") this.pty!.kill(signal);
          else if (code !== "ESRCH") throw error;
        }
      };
      kill("SIGTERM");
      const timer = setTimeout(() => {
        if (this.exitCode === null) kill("SIGKILL");
      }, 2000);
      try {
        await this.completed.promise;
      } finally {
        clearTimeout(timer);
      }
    })());
  }
}
