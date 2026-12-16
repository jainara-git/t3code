import * as Effect from "effect/Effect";

// The guest image has one T3 project. Every `t3 thread` command runs here.
export const GUEST_WORKDIR = "/home/user/project";

// A build holds this shared (`flock -s`). An exclusive nonblocking probe fails while it is held.
export const BUILD_LOCK = "/tmp/t3-boat-build.lock";

const COMMANDS = "https://boat.dev/api/v1/sandboxes";
const SANDBOX_ID = /^bx_[23456789abcdefghjkmnpqrstuvwxyz]{8}$/;
const SETTLED = new Set(["idle", "completed", "interrupted", "failed", "cancelled", "rolled_back"]);
const WAIT_BUDGET_MS = 45_000;
const WAIT_POLL_MS = 2_000;
const MESSAGE_MAX = 120_000;
const COMMAND_ATTEMPTS = 4;
// Boat rejected the command before it ran. The other 409s can mean it did run.
const NOT_ACCEPTED = new Set([
  "machine_not_running",
  "sandbox_not_ready",
  "sandbox_starting",
  "sandbox_restoring",
  "sandbox_resuming",
  "sandbox_stopping",
]);
const RETRY_NOT_ACCEPTED = new Set([
  "sandbox_starting",
  "sandbox_restoring",
  "sandbox_resuming",
  "sandbox_stopping",
]);

// oxlint-disable-next-line effecttsgo/extends-native-error -- The controller retries only a command Boat says it did not run.
export class CommandNotAccepted extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandNotAccepted";
  }
}

export interface GuestOptions {
  readonly fetch?: typeof fetch;
  readonly waitTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface Guest {
  call(
    sandboxId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  busy(sandboxId: string): Promise<boolean>;
}

interface Finished {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly stdoutTruncated: boolean;
}

const quote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

const inProject = (script: string) => `cd ${quote(GUEST_WORKDIR)} && { ${script}; }`;

const showCommand = (threadId: string) => inProject(`t3 thread show ${quote(threadId)} --json`);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(args: Record<string, unknown>, key: string, max: number): string {
  const value = args[key];
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    value.length > max ||
    value.includes("\0")
  ) {
    throw new Error(`Invalid ${key}`);
  }
  return value;
}

function assertSandbox(sandboxId: string): void {
  if (!SANDBOX_ID.test(sandboxId)) throw new Error("Invalid sandbox id");
}

function parseJson(stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error("t3 thread returned unexpected output");
  }
}

function parseObject(stdout: string): Record<string, unknown> {
  const value = parseJson(stdout);
  if (!isRecord(value)) throw new Error("t3 thread returned unexpected output");
  return value;
}

function parseThreads(stdout: string): Record<string, unknown>[] {
  const value = parseJson(stdout);
  if (!Array.isArray(value) || value.some((entry) => !isRecord(entry))) {
    throw new Error("t3 thread returned unexpected output");
  }
  return value;
}

function threadOf(shown: Record<string, unknown>): Record<string, unknown> {
  if (!isRecord(shown.thread)) throw new Error("t3 thread returned unexpected output");
  return shown.thread;
}

function isRunning(thread: Record<string, unknown>): boolean {
  if (thread.waitingForInput === true) return false;
  if (typeof thread.pendingRequestCount === "number" && thread.pendingRequestCount > 0)
    return false;
  const status = thread.status;
  if (typeof status !== "string" || status === "")
    throw new Error("t3 thread returned unexpected output");
  return !SETTLED.has(status);
}

function runIdOf(thread: Record<string, unknown>): string | null {
  if (typeof thread.activeRunId === "string") return thread.activeRunId;
  if (typeof thread.latestRunId === "string") return thread.latestRunId;
  return null;
}

function waitResult(
  threadId: string,
  thread: Record<string, unknown>,
  timedOut: boolean,
): Record<string, unknown> {
  const result: Record<string, unknown> = {
    threadId,
    runId: runIdOf(thread),
    status: thread.status,
    timedOut,
  };
  if (Array.isArray(thread.pendingQuestionRequestIds)) {
    result.pendingQuestionRequestIds = thread.pendingQuestionRequestIds;
  }
  return result;
}

function commandFailed(result: Finished): Error {
  const detail = (result.stderr || result.stdout).trim().slice(0, 500);
  if (result.timedOut) {
    return new Error(
      detail === "" ? "t3 thread command timed out" : `t3 thread command timed out: ${detail}`,
    );
  }
  return new Error(
    detail === ""
      ? `t3 thread failed (${result.exitCode})`
      : `t3 thread failed (${result.exitCode}): ${detail}`,
  );
}

function assertFinished(result: Finished): void {
  if (result.stdoutTruncated) throw new Error("t3 thread output was truncated");
  if (result.timedOut || result.exitCode !== 0) throw commandFailed(result);
}

function lockStatus(stdout: string): 0 | 1 {
  const line = stdout.split("\n", 1)[0] ?? "";
  const match = /^LOCK:(\d+)$/.exec(line);
  if (!match) throw new Error("t3 thread returned unexpected output");
  if (match[1] === "0") return 0;
  if (match[1] === "1") return 1;
  throw new Error(`Unexpected flock status ${match[1]}`);
}

function afterLock(stdout: string): string {
  const split = stdout.indexOf("\n");
  if (split === -1) throw new Error("t3 thread returned unexpected output");
  return stdout.slice(split + 1);
}

function finishedFrom(value: unknown): Finished {
  if (!isRecord(value) || value.ok !== true || value.type !== "command.finished") {
    const message = isRecord(value) && typeof value.message === "string" ? value.message : "";
    throw new Error(message === "" ? "Boat command returned unexpected output" : message);
  }
  if (typeof value.stdout !== "string" || typeof value.stderr !== "string") {
    throw new Error("Boat command returned unexpected output");
  }
  return {
    exitCode: typeof value.exitCode === "number" ? value.exitCode : null,
    stdout: value.stdout,
    stderr: value.stderr,
    timedOut: value.timedOut === true,
    stdoutTruncated: value.stdoutTruncated === true,
  };
}

function failureMessage(status: number, value: unknown): string {
  if (isRecord(value) && typeof value.message === "string" && value.message !== "") {
    return `Boat command failed (${status}): ${value.message}`;
  }
  return `Boat command failed (${status})`;
}

function failureCode(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.code === "string") return value.code;
  return isRecord(value.error) && typeof value.error.code === "string"
    ? value.error.code
    : undefined;
}

export function createGuest(apiKey: string, options: GuestOptions = {}): Guest {
  if (apiKey.trim() === "" || apiKey !== apiKey.trim() || /[\r\n\0]/.test(apiKey)) {
    throw new Error("Invalid Boat API key");
  }
  const fetchImpl = options.fetch ?? fetch;
  const waitTimeoutMs = options.waitTimeoutMs ?? WAIT_BUDGET_MS;
  const pollIntervalMs = options.pollIntervalMs ?? WAIT_POLL_MS;
  const sleep = options.sleep ?? ((ms: number) => Effect.runPromise(Effect.sleep(Math.max(ms, 1))));

  async function exec(
    sandboxId: string,
    command: string,
    timeoutSeconds: number,
    stdin?: string,
  ): Promise<Finished> {
    assertSandbox(sandboxId);
    const body = JSON.stringify({
      command,
      timeoutSeconds,
      ...(stdin === undefined ? {} : { stdin }),
    });
    for (let attempt = 1; attempt <= COMMAND_ATTEMPTS; attempt++) {
      const response = await fetchImpl(`${COMMANDS}/${sandboxId}/commands`, {
        method: "POST",
        redirect: "error",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
        body,
        signal: AbortSignal.timeout((timeoutSeconds + 15) * 1000),
      }).catch((cause: unknown) => {
        throw new Error("Boat command request failed", { cause });
      });
      const raw = await response.text();
      let payload: unknown;
      try {
        payload = raw === "" ? undefined : JSON.parse(raw);
      } catch {
        throw new Error(`Boat command failed (${response.status})`);
      }
      if (response.ok) return finishedFrom(payload);
      const code = failureCode(payload);
      if (code !== undefined && NOT_ACCEPTED.has(code)) {
        if (attempt < COMMAND_ATTEMPTS && RETRY_NOT_ACCEPTED.has(code)) {
          await sleep(Math.min(4000, 200 * 2 ** (attempt - 1)));
          continue;
        }
        throw new CommandNotAccepted(failureMessage(response.status, payload));
      }
      throw new Error(failureMessage(response.status, payload));
    }
    throw new CommandNotAccepted("Boat command failed");
  }

  async function run(
    sandboxId: string,
    command: string,
    timeoutSeconds: number,
    stdin?: string,
  ): Promise<string> {
    const result = await exec(sandboxId, command, timeoutSeconds, stdin);
    assertFinished(result);
    return result.stdout;
  }

  async function launch(
    sandboxId: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const title = text(args, "title", 256);
    const message = text(args, "message", MESSAGE_MAX);
    const stdout = await run(
      sandboxId,
      inProject(`t3 thread start . - --title ${quote(title)} --json`),
      60,
      message,
    );
    return parseObject(stdout);
  }

  async function send(
    sandboxId: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const threadId = text(args, "threadId", 256);
    const message = text(args, "message", MESSAGE_MAX);
    const stdout = await run(
      sandboxId,
      inProject(`t3 thread send ${quote(threadId)} - --json`),
      60,
      message,
    );
    return parseObject(stdout);
  }

  async function read(
    sandboxId: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const stdout = await run(sandboxId, showCommand(text(args, "threadId", 256)), 30);
    return parseObject(stdout);
  }

  async function list(sandboxId: string): Promise<Record<string, unknown>> {
    const stdout = await run(sandboxId, inProject("t3 thread list --json"), 30);
    return { threads: parseThreads(stdout), nextCursor: null };
  }

  async function wait(
    sandboxId: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const threadId = text(args, "threadId", 256);
    const command = showCommand(threadId);
    let elapsed = 0;
    for (;;) {
      const thread = threadOf(parseObject(await run(sandboxId, command, 30)));
      if (!isRunning(thread)) return waitResult(threadId, thread, false);
      if (elapsed >= waitTimeoutMs) return waitResult(threadId, thread, true);
      elapsed += Math.max(pollIntervalMs, 1);
      if (pollIntervalMs > 0) await Effect.runPromise(Effect.sleep(pollIntervalMs));
    }
  }

  return {
    async call(sandboxId, name, args) {
      switch (name) {
        case "t3_thread_launch":
          return launch(sandboxId, args);
        case "t3_thread_send":
          return send(sandboxId, args);
        case "t3_thread_list":
          return list(sandboxId);
        case "t3_thread_read":
          return read(sandboxId, args);
        case "t3_thread_wait":
          return wait(sandboxId, args);
        default:
          throw new Error(`Unsupported tool ${name}`);
      }
    },
    async busy(sandboxId) {
      const result = await exec(
        sandboxId,
        inProject(
          `lock_status=0; flock -n -x ${quote(BUILD_LOCK)} true || lock_status=$?; printf '%s\\n' "LOCK:$lock_status"; t3 thread list --json`,
        ),
        30,
      );
      if (lockStatus(result.stdout) === 1) return true;
      assertFinished(result);
      return parseThreads(afterLock(result.stdout)).some(isRunning);
    },
  };
}
