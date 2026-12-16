import { assert, expect, test } from "vite-plus/test";
import * as NodeSqlite from "node:sqlite";
import { controller } from "./controller.ts";
import { directory } from "./directory.ts";
import { CommandNotAccepted } from "./guest.ts";

test("parallel launch retries and restart reuse a VM; only a send wakes it", async () => {
  using db = new NodeSqlite.DatabaseSync(":memory:");
  const calls: string[] = [];
  let sleeping = false;
  const backend = {
    async run<T>(binding: string, wake: boolean, fn: (id: string) => Promise<T>) {
      if (sleeping && !wake) return undefined;
      sleeping = false;
      return fn(binding);
    },
    async call(id: string, name: string) {
      calls.push(`${id}:${name}`);
      if (name === "t3_thread_read") return { thread: { status: "completed", latestRunId: "run" } };
      return { threadId: id };
    },
  };
  const connect = () => controller("demo", directory(db), backend);
  const call = connect();
  const args = { projectId: "demo", title: "Build", message: "Run", clientRequestId: "request" };
  const launch = () => call("t3_thread_launch", args);
  const [first, retry] = await Promise.all([launch(), launch()]);
  assert.deepEqual(first, retry);
  assert.deepEqual(await connect()("t3_thread_launch", args), first);
  assert.equal(calls.length, 1);
  await expect(call("t3_thread_launch", { ...args, message: "Different" })).rejects.toThrow(
    /already used/,
  );
  const second = await call("t3_thread_launch", { ...args, clientRequestId: "independent" });
  assert.notEqual(second.threadId, first.threadId);
  const target = { threadId: first.threadId };
  await call("t3_thread_read", target);
  sleeping = true;
  assert.equal((await connect()("t3_thread_read", target)).cached, true);
  assert.equal((await call("t3_thread_wait", target)).status, "completed");
  assert.equal(sleeping, true);
  await expect(call("t3_thread_send", { threadId: "unknown", message: "test" })).rejects.toThrow();
  await expect(call("t3_thread_launch", { ...args, projectId: "unapproved" })).rejects.toThrow();
  assert.equal(calls.length, 3);
  const send = { ...target, message: "Continue", clientRequestId: "follow-up" };
  await call("t3_thread_send", send);
  await connect()("t3_thread_send", send);
  assert.equal(calls.length, 4);
  assert.equal(calls.at(-1), `${first.threadId}:t3_thread_send`);
});

test("a lost guest response is not replayed as another turn after a restart", async () => {
  using db = new NodeSqlite.DatabaseSync(":memory:");
  let sent = 0;
  const connect = () =>
    controller("demo", directory(db), {
      run: (_binding, _wake, fn) => fn("vm"),
      async call(_id, name) {
        if (name === "t3_thread_launch") return { threadId: "one" };
        sent++;
        throw new Error("Connection closed after delivery");
      },
    });
  await connect()("t3_thread_launch", { projectId: "demo", title: "First", message: "Start" });
  const retry = () =>
    connect()("t3_thread_send", { threadId: "one", message: "Go", clientRequestId: "stable" });
  await expect(retry()).rejects.toThrow(/Connection closed/);
  await expect(retry()).rejects.toThrow(/uncertain/);
  assert.equal(sent, 1);
});

test("a command Boat did not run can be retried with the same request", async () => {
  using db = new NodeSqlite.DatabaseSync(":memory:");
  let attempts = 0;
  const connect = () =>
    controller("demo", directory(db), {
      run: (_binding, _wake, fn) => fn("vm"),
      async call(_id, name) {
        attempts += 1;
        if (name === "t3_thread_launch" && attempts === 1) {
          throw new CommandNotAccepted("Boat command failed (409): restoring");
        }
        return { threadId: "one" };
      },
    });
  const args = {
    projectId: "demo",
    title: "First",
    message: "Start",
    clientRequestId: "same",
  };
  await expect(connect()("t3_thread_launch", args)).rejects.toThrow(/did not run/);
  await expect(connect()("t3_thread_launch", args)).resolves.toMatchObject({ threadId: "one" });
  assert.equal(attempts, 2);
});
