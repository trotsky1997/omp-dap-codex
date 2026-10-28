// DAP client extracted from oh-my-pi (MIT); Node.js transport replaces its host runtime.
import { CommandError } from "../errors.js";
import {
  spawnProcess,
  reservePort,
  connectTcpSocket,
  waitForTcpTransport,
  logger,
} from "./runtime.js";
import type { AdapterProcess } from "./runtime.js";
import {
  encodeMessageFrame,
  MessageFramer,
  MessageFramingError,
} from "./message-framing.js";
import type {
  DapCapabilities,
  DapEventMessage,
  DapInitializeArguments,
  DapPendingRequest,
  DapRequestMessage,
  DapResolvedAdapter,
  DapResponseMessage,
} from "./types.js";

interface DapSpawnOptions {
  adapter: DapResolvedAdapter;
  cwd: string;
  /** Startup deadline for a TCP adapter listener. */
  socketReadyTimeoutMs?: number;
}

/** Minimal write interface for process pipes and TCP sockets. */
interface DapWriteSink {
  write(data: string | Uint8Array): number | Promise<number>;
  flush(): number | Promise<number> | undefined;
}

type DapEventHandler = (
  body: unknown,
  event: DapEventMessage,
) => void | Promise<void>;
type DapReverseRequestHandler = (args: unknown) => unknown | Promise<unknown>;

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/**
 * Hard cap on a single message write. A wedged adapter stdin used to hang the
 * whole client forever; on hitting this cap the client disposes itself so the
 * next request fails fast instead of piling more work onto a broken adapter.
 */
const WRITE_MESSAGE_TIMEOUT_MS = 30_000;
/** Default wait for socket-mode adapters to become reachable. */
const SOCKET_READY_TIMEOUT_MS = 10_000;

function toErrorMessage(value: unknown): string {
  if (value instanceof Error) return value.message;
  return String(value);
}

export class DapClient {
  readonly adapter: DapResolvedAdapter;
  readonly cwd: string;
  readonly proc: AdapterProcess;
  /** TCP server port reused by child DAP sessions. */
  readonly port?: number;
  /** ReadableStream of DAP bytes — from proc.stdout (stdio) or a socket (socket mode). */
  readonly #readable: ReadableStream<Uint8Array>;
  /** Write sink — proc.stdin (stdio) or a socket (socket mode). */
  readonly #writeSink: DapWriteSink;
  /** Optional socket to close on dispose (socket mode only). */
  readonly #socket?: { end(): void };
  #requestSeq = 0;
  #pendingRequests = new Map<number, DapPendingRequest>();
  #isReading = false;
  #disposed = false;
  #disposal?: Promise<void>;
  #lastActivity = Date.now();
  #capabilities?: DapCapabilities;
  #eventHandlers = new Map<string, Set<DapEventHandler>>();
  #anyEventHandlers = new Set<DapEventHandler>();
  #reverseRequestHandlers = new Map<string, DapReverseRequestHandler>();
  #adapterExited = false;
  #pendingWriteExitRejectors = new Set<() => void>();
  /** Rejectors for in-flight {@link waitForEvent} calls, woken when the
   *  transport closes so an event that can never arrive fails fast instead of
   *  waiting out its own timeout. */
  #eventWaiterRejectors = new Set<(error: Error) => void>();

  constructor(
    adapter: DapResolvedAdapter,
    cwd: string,
    proc: AdapterProcess,
    options?: {
      readable?: ReadableStream<Uint8Array>;
      writeSink?: DapWriteSink;
      socket?: { end(): void };
      port?: number;
    },
  ) {
    this.adapter = adapter;
    this.cwd = cwd;
    this.proc = proc;
    this.#readable =
      options?.readable ?? (proc.stdout as ReadableStream<Uint8Array>);
    this.#writeSink = options?.writeSink ?? proc.stdin;
    this.#socket = options?.socket;
    this.port = options?.port;
    this.proc.exited.then(
      () => this.#rejectPendingWritesForExit(),
      () => this.#rejectPendingWritesForExit(),
    );
  }

  static async spawn({
    adapter,
    cwd,
    socketReadyTimeoutMs,
  }: DapSpawnOptions): Promise<DapClient> {
    if (adapter.connectMode === "tcp") {
      return DapClient.#spawnTcp({ adapter, cwd, socketReadyTimeoutMs });
    }
    // Merge non-interactive env and start in a new session (detached → setsid)
    // so the adapter process tree has no controlling terminal. Without this,
    // debuggee children can reach /dev/tty and trigger SIGTTIN, suspending
    // the parent harness under shell job control.
    const env = {
      ...process.env,
      CI: "1",
      TERM: "dumb",
      GIT_TERMINAL_PROMPT: "0",
    };
    const proc = spawnProcess([adapter.resolvedCommand, ...adapter.args], {
      cwd,
      stdin: "pipe",
      env,
      detached: true,
    });
    const client = new DapClient(adapter, cwd, proc);
    proc.exited.then(() => {
      client.#handleProcessExit();
    });
    void client.#startMessageReader();
    return client;
  }

  /** Connect to another session on an existing TCP DAP server. */
  static async connect({
    adapter,
    cwd,
    host,
    port,
  }: {
    adapter: DapResolvedAdapter;
    cwd: string;
    host: string;
    port: number;
  }): Promise<DapClient> {
    const exited = Promise.withResolvers<void>();
    const { readable, writeSink, socket } = await connectTcpSocket(
      host,
      port,
      () => exited.resolve(),
    );
    const proc = {
      exited: exited.promise,
      exitCode: null,
      stdin: { write: () => 0, flush: () => undefined, end: async () => {} },
      stdout: new ReadableStream<Uint8Array>(),
      stderr: new ReadableStream<Uint8Array>(),
      peekStderr: () => "",
      kill: () => {
        exited.resolve();
        return true;
      },
    } as unknown as AdapterProcess;
    const client = new DapClient(adapter, cwd, proc, {
      readable,
      writeSink,
      socket,
      port,
    });
    exited.promise.then(() => client.#handleProcessExit());
    void client.#startMessageReader();
    return client;
  }

  /** Spawn an adapter that listens on a caller-selected TCP port. */
  static async #spawnTcp({
    adapter,
    cwd,
    socketReadyTimeoutMs,
  }: DapSpawnOptions): Promise<DapClient> {
    const host = "127.0.0.1";
    const port = await reservePort();
    const args = adapter.args.map((arg) =>
      arg.replaceAll("$" + "{port}", String(port)),
    );
    const proc = spawnProcess([adapter.resolvedCommand, ...args], {
      cwd,
      stdin: "pipe",
      env: {
        ...process.env,
        CI: "1",
        TERM: "dumb",
        GIT_TERMINAL_PROMPT: "0",
      },
      detached: true,
    });

    try {
      // Wait for the adapter to announce it is listening on `port` before
      // connecting. Without this gate the first connect can land in the
      // window where a just-released reservation port still accepts
      // connections (WSL2 mirrored networking, issue #6055): the transport
      // then binds to a ghost of the reservation listener instead of the
      // adapter. Draining stdout here also avoids a pipe-buffer deadlock —
      // in tcp mode the DAP protocol flows over the socket, so nothing else
      // consumes the adapter's stdout.
      const readyTimeoutMs = socketReadyTimeoutMs ?? SOCKET_READY_TIMEOUT_MS;
      await waitForTcpServerListening(proc, port, readyTimeoutMs);
      const { readable, writeSink, socket } = await waitForTcpTransport(
        host,
        port,
        readyTimeoutMs,
        proc,
      );
      const client = new DapClient(adapter, cwd, proc, {
        readable,
        writeSink,
        socket,
        port,
      });
      proc.exited.then(() => client.#handleProcessExit());
      void client.#startMessageReader();
      return client;
    } catch (error) {
      try {
        proc.kill();
      } catch {
        /* proc may already be dead */
      }
      await proc.exited;
      throw error;
    }
  }

  get capabilities(): DapCapabilities | undefined {
    return this.#capabilities;
  }

  get lastActivity(): number {
    return this.#lastActivity;
  }

  isAlive(): boolean {
    return (
      !this.#disposed && !this.#adapterExited && this.proc.exitCode === null
    );
  }

  async initialize(
    args: DapInitializeArguments,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<DapCapabilities> {
    const body = (await this.sendRequest(
      "initialize",
      args,
      signal,
      timeoutMs,
    )) as DapCapabilities | undefined;
    this.#capabilities = body ?? {};
    return this.#capabilities;
  }

  onEvent(event: string, handler: DapEventHandler): () => void {
    const handlers =
      this.#eventHandlers.get(event) ?? new Set<DapEventHandler>();
    handlers.add(handler);
    this.#eventHandlers.set(event, handlers);
    return () => {
      handlers.delete(handler);
      if (handlers.size === 0) {
        this.#eventHandlers.delete(event);
      }
    };
  }

  onAnyEvent(handler: DapEventHandler): () => void {
    this.#anyEventHandlers.add(handler);
    return () => {
      this.#anyEventHandlers.delete(handler);
    };
  }

  onReverseRequest(
    command: string,
    handler: DapReverseRequestHandler,
  ): () => void {
    this.#reverseRequestHandlers.set(command, handler);
    return () => {
      if (this.#reverseRequestHandlers.get(command) === handler) {
        this.#reverseRequestHandlers.delete(command);
      }
    };
  }

  async waitForEvent<TBody>(
    event: string,
    predicate?: (body: TBody) => boolean,
    signal?: AbortSignal,
    timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<TBody> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error("DAP request aborted");
    }
    if (!this.isAlive())
      throw new Error(`DAP adapter ${this.adapter.name} is not running`);
    const { promise, resolve, reject } = Promise.withResolvers<TBody>();
    const cleanup = () => {
      unsubscribe();
      this.#eventWaiterRejectors.delete(closeHandler);
      if (timeout) clearTimeout(timeout);
      if (signal) {
        signal.removeEventListener("abort", abortHandler);
      }
    };
    const abortHandler = () => {
      cleanup();
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new Error("DAP request aborted"),
      );
    };
    const closeHandler = (error: Error) => {
      cleanup();
      reject(error);
    };
    const unsubscribe = this.onEvent(event, (body) => {
      const typedBody = body as TBody;
      try {
        if (predicate && !predicate(typedBody)) return;
      } catch (error) {
        cleanup();
        reject(error);
        return;
      }
      cleanup();
      resolve(typedBody);
    });
    this.#eventWaiterRejectors.add(closeHandler);
    if (signal) {
      signal.addEventListener("abort", abortHandler, { once: true });
    }
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`DAP event ${event} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    return promise;
  }

  async sendRequest<TBody = unknown>(
    command: string,
    args?: unknown,
    signal?: AbortSignal,
    timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<TBody> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error("DAP request aborted");
    }
    if (!this.isAlive()) {
      throw new Error(`DAP adapter ${this.adapter.name} is not running`);
    }
    const requestSeq = ++this.#requestSeq;
    const request: DapRequestMessage = {
      seq: requestSeq,
      type: "request",
      command,
      arguments: args,
    };
    const { promise, resolve, reject } = Promise.withResolvers<TBody>();
    // Suppress "unhandled rejection" if the request timer or abort fires
    // before the caller's `await` subscribes — e.g. while #writeMessage is
    // still racing a wedged stdin flush. The caller's own `await` still
    // receives the rejection normally; this handler is a passive guard.
    promise.catch(() => {});

    const cleanup = () => {
      if (timeout) clearTimeout(timeout);
      if (signal) {
        signal.removeEventListener("abort", abortHandler);
      }
    };
    const abortHandler = () => {
      this.#pendingRequests.delete(requestSeq);
      cleanup();
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new Error("DAP request aborted"),
      );
    };
    const timeout = setTimeout(() => {
      if (!this.#pendingRequests.has(requestSeq)) return;
      this.#pendingRequests.delete(requestSeq);
      cleanup();
      reject(
        Object.assign(
          new Error(`DAP request ${command} timed out after ${timeoutMs}ms`),
          { code: "DAP_REQUEST_TIMEOUT" },
        ),
      );
    }, timeoutMs);
    if (signal) {
      signal.addEventListener("abort", abortHandler, { once: true });
    }
    this.#pendingRequests.set(requestSeq, {
      command,
      resolve: (body) => {
        cleanup();
        resolve(body as TBody);
      },
      reject: (error) => {
        cleanup();
        reject(error);
      },
    });
    this.#lastActivity = Date.now();
    // Fire the write in the background. Awaiting it here would let a wedged
    // stdin flush block the caller's `timeoutMs`; if it fails, propagate the
    // failure into `promise` — the timer or abort may still win the race.
    void this.#writeMessage(request).catch((error) => {
      if (!this.#pendingRequests.has(requestSeq)) return;
      this.#pendingRequests.delete(requestSeq);
      cleanup();
      reject(error);
    });
    return promise;
  }

  async sendResponse(
    request: DapRequestMessage,
    success: boolean,
    body?: unknown,
    message?: string,
  ): Promise<void> {
    const response: DapResponseMessage = {
      seq: ++this.#requestSeq,
      type: "response",
      request_seq: request.seq,
      success,
      command: request.command,
      ...(message ? { message } : {}),
      ...(body !== undefined ? { body } : {}),
    };
    await this.#writeMessage(response);
  }

  /**
   * Framed write to the adapter, bounded by {@link WRITE_MESSAGE_TIMEOUT_MS}
   * and by adapter exit. Without this bound a wedged adapter stdin used to
   * hang the whole client forever. On a failed write (EPIPE), timeout, or
   * exit-before-flush the client disposes itself and rethrows.
   */
  async #writeMessage(
    message: DapRequestMessage | DapResponseMessage,
  ): Promise<void> {
    const frame = encodeMessageFrame(message);
    // write() returns a Promise while the pipe write is pending; it rejects (EPIPE) once the adapter is
    // gone. Observe it before flush(), which may throw synchronously and would orphan the rejection.
    let write: number | Promise<number>;
    let flush: number | Promise<number> | undefined;
    try {
      write = this.#writeSink.write(frame);
      if (write instanceof Promise) write.catch(() => {});
      flush = this.#writeSink.flush();
    } catch (error) {
      // A synchronous write/flush failure is as terminal as a rejected one.
      this.#failConnection(
        error instanceof Error ? error : new Error(toErrorMessage(error)),
      );
      void this.dispose();
      throw error;
    }
    if (!(write instanceof Promise) && !(flush instanceof Promise)) return;
    const flushResult = Promise.all([write, flush]);

    if (this.#adapterExited) {
      flushResult.catch(() => {});
      throw new Error(
        `DAP adapter ${this.adapter.name} exited before write completed`,
      );
    }

    const {
      promise: guardPromise,
      reject: guardReject,
      resolve: guardResolve,
    } = Promise.withResolvers<void>();
    const timer = setTimeout(
      () =>
        guardReject(
          new Error(
            `DAP adapter ${this.adapter.name} write timed out after ${WRITE_MESSAGE_TIMEOUT_MS}ms`,
          ),
        ),
      WRITE_MESSAGE_TIMEOUT_MS,
    );
    const rejectOnExit = () => {
      guardReject(
        new Error(
          `DAP adapter ${this.adapter.name} exited before write completed`,
        ),
      );
    };
    this.#pendingWriteExitRejectors.add(rejectOnExit);

    try {
      await Promise.race([flushResult, guardPromise]);
    } catch (error) {
      // The client is now known-broken. Kick off dispose in the background;
      // callers will see subsequent sendRequest calls fail fast.
      this.#failConnection(
        error instanceof Error ? error : new Error(toErrorMessage(error)),
      );
      void this.dispose();
      throw error;
    } finally {
      clearTimeout(timer);
      this.#pendingWriteExitRejectors.delete(rejectOnExit);
      // Release the guard so any late timeout callback becomes a no-op.
      guardResolve();
    }
  }

  #rejectPendingWritesForExit(): void {
    this.#adapterExited = true;
    for (const reject of this.#pendingWriteExitRejectors) {
      reject();
    }
    this.#pendingWriteExitRejectors.clear();
  }

  dispose(): Promise<void> {
    return (this.#disposal ??= (async () => {
      if (this.#disposed) return;
      this.#disposed = true;
      this.#failConnection(
        new Error(`DAP adapter ${this.adapter.name} disposed`),
      );
      try {
        this.#socket?.end();
      } catch {
        /* socket may already be closed */
      }
      try {
        this.proc.kill();
      } catch (error) {
        logger.debug("Failed to kill DAP adapter", {
          adapter: this.adapter.name,
          error: toErrorMessage(error),
        });
      }
      await this.proc.exited.catch(() => {});
    })());
  }

  async #startMessageReader(): Promise<void> {
    if (this.#isReading) return;
    this.#isReading = true;
    const reader = this.#readable.getReader();

    const framer = new MessageFramer(Buffer.alloc(0));

    let closeError: Error | undefined;
    let framingFailed = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        framer.push(value);

        // Drain every complete message currently buffered.
        for (const messageText of framer.drain((headerText) => {
          // Non-protocol bytes (e.g. an adapter printing to stdout).
          // Drop past the bogus terminator and resync instead of
          // stalling on the same junk header forever.
          logger.warn(
            "DAP framing resync: header block without Content-Length",
            {
              adapter: this.adapter.name,
              header: headerText.slice(0, 200),
            },
          );
        })) {
          this.#lastActivity = Date.now();

          // A malformed message must not kill the reader — later
          // messages are still well-framed.
          try {
            const message = JSON.parse(messageText) as
              | DapResponseMessage
              | DapEventMessage
              | DapRequestMessage;
            if (
              !message ||
              typeof message !== "object" ||
              Array.isArray(message) ||
              !Number.isSafeInteger(message.seq) ||
              message.seq < 0
            )
              throw new Error("Invalid DAP message envelope");
            if (message.type === "response") {
              if (
                !Number.isSafeInteger(message.request_seq) ||
                message.request_seq < 1 ||
                typeof message.command !== "string" ||
                !message.command ||
                typeof message.success !== "boolean" ||
                (message.message !== undefined &&
                  typeof message.message !== "string")
              )
                throw new Error("Invalid DAP response envelope");
              this.#handleResponse(message);
            } else if (message.type === "event") {
              if (typeof message.event !== "string" || !message.event)
                throw new Error("Invalid DAP event envelope");
              this.#dispatchEvent(message);
            } else if (message.type === "request") {
              if (typeof message.command !== "string" || !message.command)
                throw new Error("Invalid DAP request envelope");
              void this.#handleAdapterRequest(message);
            } else throw new Error("Unknown DAP message type");
          } catch (error) {
            logger.warn("DAP message handling failed", {
              adapter: this.adapter.name,
              error: toErrorMessage(error),
            });
          }
        }
      }
    } catch (error) {
      framingFailed = error instanceof MessageFramingError;
      closeError = new Error(`DAP connection closed: ${toErrorMessage(error)}`);
    } finally {
      reader.releaseLock();
      this.#isReading = false;
    }
    // The transport is gone once the reader loop exits — on a thrown error
    // or a clean stream end (a socket the peer dropped after we wrote, e.g.
    // the WSL2-mirrored ghost-accept race in issue #6055). Fail every
    // in-flight request and event waiter so callers see an immediate error
    // instead of waiting out their own timeout.
    this.#failConnection(
      closeError ??
        new Error(
          `DAP connection closed: ${this.adapter.name} transport ended`,
        ),
    );
    if (framingFailed) {
      await this.dispose().catch((error) => {
        logger.warn("Failed to dispose DAP adapter after invalid framing", {
          adapter: this.adapter.name,
          error: toErrorMessage(error),
        });
      });
    }
  }

  #handleResponse(message: DapResponseMessage): void {
    const pending = this.#pendingRequests.get(message.request_seq);
    if (!pending) {
      return;
    }
    if (message.command !== pending.command)
      throw new Error(
        `DAP response command ${message.command} does not match ${pending.command}`,
      );
    this.#pendingRequests.delete(message.request_seq);
    if (message.success) {
      pending.resolve(message.body);
      return;
    }
    const errorMessage =
      message.message?.trim() || `DAP request ${pending.command} failed`;
    const detail = (
      message.body as
        | { error?: { format?: unknown; variables?: unknown } }
        | undefined
    )?.error;
    let formatted = "";
    if (typeof detail?.format === "string") {
      const variables =
        detail.variables &&
        typeof detail.variables === "object" &&
        !Array.isArray(detail.variables)
          ? (detail.variables as Record<string, unknown>)
          : {};
      formatted = detail.format
        .replace(/\{([^{}]+)\}/g, (placeholder, key: string) =>
          Object.hasOwn(variables, key) && typeof variables[key] === "string"
            ? variables[key]
            : placeholder,
        )
        .trim();
    }
    pending.reject(
      new CommandError(
        "DAP_REQUEST_FAILED",
        formatted && formatted !== errorMessage
          ? `${errorMessage}: ${formatted}`
          : errorMessage,
      ),
    );
  }

  #dispatchEvent(message: DapEventMessage): void {
    const handlers = Array.from(this.#eventHandlers.get(message.event) ?? []);
    const anyHandlers = Array.from(this.#anyEventHandlers);
    const report = (error: unknown) =>
      logger.warn("DAP event handler failed", {
        adapter: this.adapter.name,
        event: message.event,
        error: toErrorMessage(error),
      });
    for (const handler of [...handlers, ...anyHandlers]) {
      try {
        // A handler may await a response that this reader still needs to receive.
        Promise.resolve(handler(message.body, message)).catch(report);
      } catch (error) {
        report(error);
      }
    }
  }

  async #handleAdapterRequest(message: DapRequestMessage): Promise<void> {
    try {
      const handler = this.#reverseRequestHandlers.get(message.command);
      if (handler) {
        try {
          const body = await handler(message.arguments);
          await this.sendResponse(message, true, body);
        } catch (error) {
          const errorMessage = toErrorMessage(error);
          await this.sendResponse(
            message,
            false,
            {
              error: {
                id: 1,
                format: errorMessage,
              },
            },
            errorMessage,
          );
        }
        return;
      }
      const errorMessage = `Unsupported DAP request: ${message.command}`;
      await this.sendResponse(
        message,
        false,
        {
          error: {
            id: 1,
            format: errorMessage,
          },
        },
        errorMessage,
      );
    } catch (error) {
      logger.warn("Failed to answer DAP adapter request", {
        adapter: this.adapter.name,
        command: message.command,
        error: toErrorMessage(error),
      });
    }
  }

  #handleProcessExit(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    const stderr = this.proc.peekStderr().trim();
    const exitCode = this.proc.exitCode;
    const error = new Error(
      stderr
        ? `DAP adapter exited (code ${exitCode}): ${stderr}`
        : `DAP adapter exited unexpectedly (code ${exitCode})`,
    );
    this.#failConnection(error);
  }

  /** Reject every in-flight request and wake every event waiter with `error`.
   *  Called when the transport dies (reader end, socket close, adapter exit)
   *  so nothing sits pending until its own timeout. */
  #failConnection(error: Error): void {
    this.#rejectPendingWritesForExit();
    this.#rejectPendingRequests(error);
    const waiters = Array.from(this.#eventWaiterRejectors);
    this.#eventWaiterRejectors.clear();
    for (const reject of waiters) {
      reject(error);
    }
  }

  #rejectPendingRequests(error: Error): void {
    for (const pending of this.#pendingRequests.values()) {
      pending.reject(error);
    }
    this.#pendingRequests.clear();
  }
}

export async function waitForTcpServerListening(
  proc: { stdout: ReadableStream<Uint8Array>; exitCode: number | null },
  port: number,
  timeoutMs: number,
): Promise<void> {
  const ready = Promise.withResolvers<void>();
  const portText = String(port);
  void (async () => {
    try {
      const decoder = new TextDecoder();
      let buffered = "";
      for await (const chunk of proc.stdout) {
        buffered += decoder.decode(chunk, { stream: true });
        if (buffered.includes(portText)) {
          ready.resolve();
        }
        // Keep only the tail relevant for banner matching so a chatty
        // adapter cannot grow this buffer without bound.
        if (buffered.length > 4096) {
          buffered = buffered.slice(-1024);
        }
      }
    } catch {
      /* stdout errored — the connect loop surfaces the real failure */
    }
    ready.resolve();
  })();
  const timer = setTimeout(() => ready.resolve(), timeoutMs);
  try {
    await ready.promise;
  } finally {
    clearTimeout(timer);
  }
}
