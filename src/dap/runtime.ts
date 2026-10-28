import { spawn, execFile } from "node:child_process";
import { createConnection, createServer, type Socket } from "node:net";
import { Readable, type Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
export { sleep };

export const logger = {
  warn: (message: string, details: unknown) => console.error(message, details),
  debug: (message: string, details: unknown) => {
    if (process.env.CODEX_DAP_DEBUG) console.error(message, details);
  },
};
function sink(stream: Writable) {
  return {
    write: (data: string | Uint8Array) =>
      new Promise<number>((resolve, reject) => {
        stream.write(data, (error) =>
          error ? reject(error) : resolve(Buffer.byteLength(data)),
        );
      }),
    flush: () => undefined,
    end: () =>
      new Promise<void>((resolve, reject) => {
        if (stream.destroyed) {
          reject(new Error("stdin is closed"));
          return;
        }
        stream.end((error?: Error | null) =>
          error ? reject(error) : resolve(),
        );
      }),
  };
}
export interface AdapterProcess {
  pid?: number;
  exitCode: number | null;
  exited: Promise<number | void>;
  stdin: ReturnType<typeof sink>;
  stdout: ReadableStream<Uint8Array>;
  peekStderr(): string;
  kill(): void;
}
export function spawnProcess(
  command: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    detached: boolean;
    stdin: string;
    externalReap?: boolean;
    onOutput?: (category: "stdout" | "stderr", value: string) => void;
  },
): AdapterProcess {
  const child = spawn(command[0], command.slice(1), {
    cwd: options.cwd,
    env: options.env,
    detached: process.platform !== "win32",
    stdio: "pipe",
    windowsHide: true,
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + String(chunk)).slice(-16384);
    options.onOutput?.("stderr", String(chunk));
  });
  if (options.onOutput) {
    const decoder = new TextDecoder();
    child.stdout.on("data", (chunk) =>
      options.onOutput!("stdout", decoder.decode(chunk, { stream: true })),
    );
    child.stdout.on("end", () => {
      const tail = decoder.decode();
      if (tail) options.onOutput!("stdout", tail);
    });
  }
  child.stdin.on("error", () => {});
  let killTimer: NodeJS.Timeout | undefined;
  let reaper: NodeJS.Timeout | undefined;
  let finish: (code: number) => void;
  let settled = false;
  const exited = new Promise<number>((resolve) => {
    finish = (code) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (reaper) clearInterval(reaper);
      handle.exitCode = code;
      resolve(code);
    };
    child.once("error", (error) => {
      stderr += error.message;
      finish(1);
    });
    child.once("close", (code) => {
      finish(code ?? 1);
    });
  });
  function signal(value: NodeJS.Signals) {
    try {
      if (process.platform !== "win32" && child.pid)
        process.kill(-child.pid, value);
      else if (child.pid)
        execFile(
          "taskkill.exe",
          ["/PID", String(child.pid), "/T", "/F"],
          (error) => {
            if (error) child.kill(value);
          },
        );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM") child.kill(value);
      else if (code !== "ESRCH") throw error;
    }
  }
  const handle: AdapterProcess = {
    pid: child.pid,
    exitCode: null,
    exited,
    stdin: sink(child.stdin),
    stdout: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    peekStderr: () => stderr,
    kill() {
      if (killTimer || handle.exitCode !== null) return;
      signal("SIGTERM");
      killTimer = setTimeout(() => signal("SIGKILL"), 2000);
      killTimer.unref();
      // LLDB can reap its attached macOS launcher before Node receives SIGCHLD.
      if (options.externalReap && process.platform === "darwin" && child.pid) {
        let checking = false;
        reaper = setInterval(() => {
          if (checking || handle.exitCode !== null) return;
          checking = true;
          execFile(
            "ps",
            ["-o", "stat=", "-p", String(child.pid)],
            { timeout: 1000 },
            (error, stdout) => {
              checking = false;
              if (handle.exitCode !== null) return;
              if (
                /^\s*Z/.test(stdout) ||
                (error && error.code === 1 && !stdout.trim())
              ) {
                child.stdin.destroy();
                child.stdout.destroy();
                child.stderr.destroy();
                child.unref();
                finish(1);
              }
            },
          );
        }, 100);
      }
    },
  };
  return handle;
}
export async function reservePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}
export async function connectTcpSocket(
  host: string,
  port: number,
  onClose?: () => void,
  timeoutMs = 10000,
) {
  const socket: Socket = createConnection({ host, port });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () =>
        socket.destroy(
          new Error(`DAP connection to ${host}:${port} timed out`),
        ),
      timeoutMs,
    );
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  socket.on("error", () => {});
  socket.once("close", () => onClose?.());
  return {
    readable: Readable.toWeb(socket) as ReadableStream<Uint8Array>,
    writeSink: sink(socket),
    socket: { end: () => socket.destroy() },
  };
}
export async function waitForTcpTransport(
  host: string,
  port: number,
  timeoutMs: number,
  proc: AdapterProcess,
) {
  const deadline = Date.now() + timeoutMs;
  let failure: unknown;
  while (Date.now() < deadline && proc.exitCode === null) {
    try {
      return await connectTcpSocket(
        host,
        port,
        undefined,
        Math.max(1, deadline - Date.now()),
      );
    } catch (error) {
      failure = error;
    }
    if (Date.now() < deadline) await sleep(Math.min(50, deadline - Date.now()));
  }
  throw new Error(
    `Cannot connect to DAP adapter ${host}:${port}: ${proc.peekStderr() || String(failure)}`,
  );
}
