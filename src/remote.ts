import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  reservePort,
  spawnProcess,
  type AdapterProcess,
} from "./dap/runtime.js";
import { quote } from "./config.js";
import { CommandError } from "./errors.js";
import type { Json } from "./dap/types.js";
const exec = promisify(execFile);
async function command(file: string, args: string[], timeout: number) {
  return (
    await exec(file, args, {
      timeout,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    })
  ).stdout.trim();
}
function endpoint(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !/^[\w.@:[\]-]+$/.test(value) ||
    value.startsWith("-")
  )
    throw new CommandError("INVALID_ARGUMENT", `Invalid ${label}`);
  return value;
}
export async function remoteTransport(spec: Json, timeout: number) {
  if ([spec.ssh, spec.vm, spec.container].filter(Boolean).length !== 1)
    throw new Error("Choose exactly one --ssh, --vm or --container");
  const port = Number(spec.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Remote port must be 1–65535");
  if (spec.remoteShell && !["posix", "powershell"].includes(spec.remoteShell))
    throw new Error("Remote shell must be posix or powershell");
  const sshArgs: string[] = [];
  let host = spec.ssh;
  if (spec.vm) {
    const info = await command(
      "limactl",
      ["list", endpoint(spec.vm, "VM name"), "--json"],
      timeout,
    );
    const vm = JSON.parse(
      info.split("\n").find((line) => line.trim().startsWith("{")) || "{}",
    );
    if (vm.status !== "Running" || !vm.sshConfigFile || !vm.hostname)
      throw new Error(
        "Lima VM must already be Running and provide sshConfigFile/hostname",
      );
    sshArgs.push("-F", vm.sshConfigFile);
    host = vm.hostname;
  }
  let target: string;
  if (spec.container) {
    if (
      process.env.DOCKER_HOST &&
      !/^(unix:|npipe:|tcp:\/\/127\.0\.0\.1:)/.test(process.env.DOCKER_HOST)
    )
      throw new Error("Container forwarding requires a local Docker endpoint");
    const dockerHost = JSON.parse(
      await command(
        "docker",
        ["context", "inspect", "--format", "{{json .Endpoints.docker.Host}}"],
        timeout,
      ),
    );
    if (
      typeof dockerHost !== "string" ||
      !/^(unix:|npipe:|tcp:\/\/127\.0\.0\.1:)/.test(dockerHost)
    )
      throw new Error(
        "Published container ports require a local Docker context; use --ssh for a remote daemon",
      );
    target = endpoint(spec.container, "container name");
    const output = await command(
      "docker",
      ["port", target, `${port}/tcp`],
      timeout,
    );
    const match = output
      .split("\n")
      .map((line) =>
        /^(127\.0\.0\.1|0\.0\.0\.0|\[::\]|\[::1\]):(\d+)$/.exec(line),
      )
      .find(Boolean);
    if (!match)
      throw new Error(
        "Container port must be published on the local Docker host; publish a loopback port before attaching",
      );
    return {
      host: "127.0.0.1",
      port: Number(match[2]),
      target,
      exec: (code: string) =>
        command(
          "docker",
          ["exec", target, spec.node || "node", "-e", code],
          timeout,
        ),
      close: async () => {},
    };
  }
  target = endpoint(host, "SSH host");
  const localPort = await reservePort();
  let remoteHost = endpoint(spec.remoteHost || "127.0.0.1", "remote host");
  if (remoteHost.includes(":") && !remoteHost.startsWith("["))
    remoteHost = `[${remoteHost}]`;
  const job: AdapterProcess = spawnProcess(
    [
      "ssh",
      ...sshArgs,
      "-v",
      "-o",
      "ControlMaster=no",
      "-o",
      "ControlPath=none",
      "-N",
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      "ConnectTimeout=10",
      "-L",
      `127.0.0.1:${localPort}:${remoteHost}:${port}`,
      target,
    ],
    { cwd: process.cwd(), env: process.env, detached: true, stdin: "pipe" },
  );
  // SSH reports listener readiness without consuming a single-client DAP connection.
  const deadline = Date.now() + timeout;
  while (
    !job
      .peekStderr()
      .includes(`Local forwarding listening on 127.0.0.1 port ${localPort}`)
  ) {
    if (job.exitCode !== null || Date.now() >= deadline) {
      job.kill();
      await job.exited;
      throw new Error(`SSH tunnel failed or timed out: ${job.peekStderr()}`);
    }
    await sleep(25);
  }
  return {
    host: "127.0.0.1",
    port: localPort,
    target,
    job,
    exec: (code: string) => {
      const ps = (value: string) => `'${value.replace(/'/g, "''")}'`;
      const script =
        spec.remoteShell === "powershell"
          ? `& ${ps(spec.node || "node")} -e ${ps(code)}`
          : `${quote(spec.node || "node")} -e ${quote(code)}`;
      return command(
        "ssh",
        [...sshArgs, "-T", "-o", "BatchMode=yes", target, script],
        timeout,
      );
    },
    close: async () => {
      job.kill();
      await job.exited;
    },
  };
}
export function sourceMapping(adapter: string, spec: Json) {
  if (!spec.localRoot && !spec.remoteRoot) return {};
  if (!spec.localRoot || !spec.remoteRoot)
    throw new Error(
      "Source mapping requires both --local-root and --remote-root",
    );
  if (typeof spec.localRoot !== "string" || typeof spec.remoteRoot !== "string")
    throw new Error("Source roots must be strings");
  const localRoot = resolve(spec.localRoot),
    remoteRoot = spec.remoteRoot;
  if (adapter === "debugpy")
    return { pathMappings: [{ localRoot, remoteRoot }] };
  if (adapter === "js-debug") return { localRoot, remoteRoot };
  if (adapter === "lldb-dap") return { sourceMap: [[remoteRoot, localRoot]] };
  throw new Error(
    `Automatic source mapping is unavailable for ${adapter}; pass native mapping in --attach-json`,
  );
}
export async function verifyRemote(
  transport: Awaited<ReturnType<typeof remoteTransport>>,
  spec: Json,
) {
  if (!spec.localFile || !spec.remoteFile)
    throw new Error(
      "Source verification requires --local-file and --remote-file",
    );
  if (statSync(resolve(spec.localFile)).size > 16 * 1024 * 1024)
    throw new Error("Source file exceeds 16 MiB");
  const localHash = createHash("sha256")
    .update(readFileSync(resolve(spec.localFile)))
    .digest("hex");
  const code = `if(require('node:fs').statSync(${JSON.stringify(spec.remoteFile)}).size>16777216)throw Error('Source file exceeds 16 MiB');process.stdout.write(require('node:crypto').createHash('sha256').update(require('node:fs').readFileSync(${JSON.stringify(spec.remoteFile)})).digest('hex'))`;
  const remoteHash = await transport.exec(code);
  if (!/^[a-f0-9]{64}$/.test(remoteHash))
    throw new Error("Remote Node returned an invalid SHA-256 digest");
  return { localHash, remoteHash, matches: localHash === remoteHash };
}
