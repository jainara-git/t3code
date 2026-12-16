import * as NodeAssert from "node:assert/strict";
import { test } from "vite-plus/test";
import { BUILD_LOCK, CommandNotAccepted, createGuest, GUEST_WORKDIR } from "./guest.ts";

const SANDBOX = "bx_23456789";
const KEY = "boat_super_secret_key";
const COMMAND_URL = `https://boat.dev/api/v1/sandboxes/${SANDBOX}/commands`;

interface CommandBody {
  readonly command: string;
  readonly timeoutSeconds: number;
  readonly stdin?: string;
  readonly env?: unknown;
}

interface Scripted {
  readonly exitCode?: number;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly timedOut?: boolean;
  readonly stdoutTruncated?: boolean;
  readonly status?: number;
  readonly payload?: unknown;
}

function finished(scripted: Scripted): unknown {
  if (scripted.status !== undefined && scripted.status !== 200) {
    return scripted.payload ?? { ok: false, message: "Boat rejected the command" };
  }
  return {
    ok: true,
    type: "command.finished",
    success: (scripted.exitCode ?? 0) === 0 && scripted.timedOut !== true,
    exitCode: scripted.exitCode ?? 0,
    stdout: scripted.stdout ?? "",
    stderr: scripted.stderr ?? "",
    timedOut: scripted.timedOut ?? false,
    stdoutTruncated: scripted.stdoutTruncated ?? false,
  };
}

function capture(
  responses: Scripted[],
  timing?: {
    waitTimeoutMs?: number;
    pollIntervalMs?: number;
    sleep?: (ms: number) => Promise<void>;
  },
) {
  const seen: Array<{
    url: string;
    authorization: string | null;
    redirect: RequestRedirect | undefined;
    body: CommandBody;
  }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body)) as CommandBody;
    seen.push({
      url: String(input),
      authorization: new Headers(init?.headers).get("authorization"),
      redirect: init?.redirect,
      body,
    });
    const next = responses.shift();
    if (!next) throw new Error("unexpected command");
    return new Response(JSON.stringify(finished(next)), {
      status: next.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };
  return {
    seen,
    guest: createGuest(KEY, { fetch: fetchImpl, ...timing }),
  };
}

function show(status: string, extra: Record<string, unknown> = {}): Scripted {
  return {
    stdout: JSON.stringify({
      thread: { threadId: "thread_1", status, latestRunId: "run_1", activeRunId: null, ...extra },
      messages: [],
      error: null,
    }),
  };
}

test("drives t3 thread --json in the one project directory and keeps the key out of the VM", async () => {
  const message = "line one\nline two; rm -rf /";
  const { guest, seen } = capture([
    { stdout: JSON.stringify({ threadId: "thread_1", projectId: "real", runId: "run_1" }) },
    { stdout: JSON.stringify({ threadId: "thread_1", delivery: "queued", runId: "run_2" }) },
    show("idle"),
    { stdout: JSON.stringify([{ threadId: "thread_1", status: "idle" }]) },
  ]);

  NodeAssert.deepEqual(
    await guest.call(SANDBOX, "t3_thread_launch", {
      projectId: "evil; rm",
      title: "Fix 'it'",
      message,
      clientRequestId: "binding-1",
    }),
    { threadId: "thread_1", projectId: "real", runId: "run_1" },
  );
  NodeAssert.deepEqual(
    await guest.call(SANDBOX, "t3_thread_send", { threadId: "thread_1", message }),
    {
      threadId: "thread_1",
      delivery: "queued",
      runId: "run_2",
    },
  );
  NodeAssert.equal(
    (await guest.call(SANDBOX, "t3_thread_read", { threadId: "thread_1" })).thread && true,
    true,
  );
  NodeAssert.deepEqual(await guest.call(SANDBOX, "t3_thread_list", {}), {
    threads: [{ threadId: "thread_1", status: "idle" }],
    nextCursor: null,
  });

  const bodies = seen.map((entry) => entry.body);
  NodeAssert.deepEqual(
    bodies.map((body) => body.command),
    [
      `cd '${GUEST_WORKDIR}' && { t3 thread start . - --title 'Fix '"'"'it'"'"'' --json; }`,
      `cd '${GUEST_WORKDIR}' && { t3 thread send 'thread_1' - --json; }`,
      `cd '${GUEST_WORKDIR}' && { t3 thread show 'thread_1' --json; }`,
      `cd '${GUEST_WORKDIR}' && { t3 thread list --json; }`,
    ],
  );
  NodeAssert.equal(bodies[0]?.stdin, message);
  NodeAssert.equal(bodies[1]?.stdin, message);
  NodeAssert.equal(bodies[2]?.stdin, undefined);
  NodeAssert.equal(bodies[0]?.timeoutSeconds, 60);
  NodeAssert.equal(bodies[3]?.env, undefined);
  for (const entry of seen) {
    NodeAssert.equal(entry.url, COMMAND_URL);
    NodeAssert.equal(entry.authorization, `Bearer ${KEY}`);
    NodeAssert.equal(entry.redirect, "error");
    NodeAssert.equal(JSON.stringify(entry.body).includes(KEY), false);
    NodeAssert.equal(entry.body.command.includes("evil"), false);
    NodeAssert.equal(entry.body.command.includes("binding-1"), false);
    NodeAssert.equal(entry.body.command.includes("rm -rf"), false);
  }
});

test("wait polls show until the thread settles and does not use a wait subcommand", async () => {
  const { guest, seen } = capture(
    [show("running", { activeRunId: "run_1" }), show("completed", { activeRunId: null })],
    { waitTimeoutMs: 60_000, pollIntervalMs: 0 },
  );
  NodeAssert.deepEqual(await guest.call(SANDBOX, "t3_thread_wait", { threadId: "thread_1" }), {
    threadId: "thread_1",
    runId: "run_1",
    status: "completed",
    timedOut: false,
  });
  NodeAssert.equal(seen.length, 2);
  NodeAssert.equal(
    seen.every((entry) => entry.body.command.includes("t3 thread show")),
    true,
  );
  NodeAssert.equal(
    seen.some((entry) => entry.body.command.includes("--wait")),
    false,
  );

  const asking = capture(
    [show("waiting", { waitingForInput: true, pendingQuestionRequestIds: ["q1"] })],
    {
      waitTimeoutMs: 0,
      pollIntervalMs: 0,
    },
  );
  NodeAssert.deepEqual(
    await asking.guest.call(SANDBOX, "t3_thread_wait", { threadId: "thread_1" }),
    {
      threadId: "thread_1",
      runId: "run_1",
      status: "waiting",
      timedOut: false,
      pendingQuestionRequestIds: ["q1"],
    },
  );

  const hanging = capture([show("running", { activeRunId: "run_9" })], {
    waitTimeoutMs: 0,
    pollIntervalMs: 0,
  });
  NodeAssert.equal(
    (await hanging.guest.call(SANDBOX, "t3_thread_wait", { threadId: "thread_1" })).timedOut,
    true,
  );
});

test("busy is true when the build lock is held or a thread is still running", async () => {
  const held = capture([{ stdout: `LOCK:1\n[]`, exitCode: 1, stderr: "list failed during build" }]);
  NodeAssert.equal(await held.guest.busy(SANDBOX), true);
  NodeAssert.equal(
    held.seen[0]?.body.command,
    `cd '${GUEST_WORKDIR}' && { lock_status=0; flock -n -x '${BUILD_LOCK}' true || lock_status=$?; printf '%s\\n' "LOCK:$lock_status"; t3 thread list --json; }`,
  );

  const timedOut = capture([{ stdout: "LOCK:1\n", timedOut: true }]);
  NodeAssert.equal(await timedOut.guest.busy(SANDBOX), true);

  const running = capture([{ stdout: `LOCK:0\n${JSON.stringify([{ status: "running" }])}` }]);
  NodeAssert.equal(await running.guest.busy(SANDBOX), true);

  const idle = capture([
    {
      stdout: `LOCK:0\n${JSON.stringify([
        { status: "idle" },
        { status: "completed" },
        { status: "waiting", waitingForInput: true },
      ])}`,
    },
  ]);
  NodeAssert.equal(await idle.guest.busy(SANDBOX), false);

  const unread = capture([
    { stdout: "LOCK:0\n", exitCode: 1, stderr: "No running T3 Code server" },
  ]);
  await NodeAssert.rejects(unread.guest.busy(SANDBOX), /No running T3 Code server/);
  await NodeAssert.rejects(
    capture([{ stdout: "LOCK:2\n[]" }]).guest.busy(SANDBOX),
    /Unexpected flock status 2/,
  );
});

test("rejects a bad sandbox, tool, or Boat failure without leaking the key", async () => {
  const { guest, seen } = capture([
    { status: 409, payload: { ok: false, message: "Sandbox is stopped" } },
    { exitCode: 1, stdout: "", stderr: "No running T3 Code server uses the directory." },
  ]);
  await NodeAssert.rejects(guest.call("not-a-sandbox", "t3_thread_list", {}), /Invalid sandbox id/);
  await NodeAssert.rejects(guest.call(SANDBOX, "t3_thread_delete", {}), /Unsupported tool/);
  await NodeAssert.rejects(
    guest.call(SANDBOX, "t3_thread_list", {}),
    /Boat command failed \(409\): Sandbox is stopped/,
  );
  await NodeAssert.rejects(guest.call(SANDBOX, "t3_thread_list", {}), /No running T3 Code server/);
  NodeAssert.equal(seen.length, 2);
  NodeAssert.equal(
    seen.some((entry) => JSON.stringify(entry.body).includes(KEY)),
    false,
  );
  NodeAssert.throws(() => createGuest("  boat_key"), /Invalid Boat API key/);
  NodeAssert.throws(() => createGuest(""), /Invalid Boat API key/);
});

test("retries a command Boat did not run and does not replay an unknown failure", async () => {
  const restoring = {
    status: 409,
    payload: {
      ok: false,
      code: "sandbox_restoring",
      message: "The command did not run",
    },
  };
  const slept: number[] = [];
  const recovered = capture([restoring, { stdout: JSON.stringify([{ threadId: "thread_1" }]) }], {
    sleep: async (ms) => {
      slept.push(ms);
    },
  });
  NodeAssert.deepEqual(await recovered.guest.call(SANDBOX, "t3_thread_list", {}), {
    threads: [{ threadId: "thread_1" }],
    nextCursor: null,
  });
  NodeAssert.deepEqual(slept, [200]);
  NodeAssert.equal(recovered.seen.length, 2);

  const stopped = capture(
    [
      {
        status: 409,
        payload: { ok: false, code: "machine_not_running", message: "Sandbox is stopped" },
      },
    ],
    { sleep: async () => undefined },
  );
  await NodeAssert.rejects(stopped.guest.call(SANDBOX, "t3_thread_list", {}), CommandNotAccepted);
  NodeAssert.equal(stopped.seen.length, 1);
});
