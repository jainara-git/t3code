import * as NodeSqlite from "node:sqlite";
import { expect, test } from "vite-plus/test";
import type { BoatDriver, Sandbox } from "./driver.ts";
import { createLifecycle } from "./lifecycle.ts";

function harness(options?: { idleMs?: number }) {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  const events: string[] = [];
  const sandboxes = new Map<string, Sandbox>();
  let sequence = 0;
  let busy = false;
  let now = 1_000_000;
  const driver: BoatDriver = {
    async create(_environmentName, idempotencyKey) {
      events.push(`create:${idempotencyKey}`);
      const sandbox = { id: `bx_${++sequence}`, state: "ready" };
      sandboxes.set(sandbox.id, sandbox);
      return sandbox;
    },
    async get(id) {
      events.push(`get:${id}`);
      return sandboxes.get(id);
    },
    async stop(id) {
      events.push(`stop:${id}`);
      const sandbox = sandboxes.get(id);
      if (sandbox) sandbox.state = "archived";
    },
    async resume(id) {
      events.push(`resume:${id}`);
      const sandbox = sandboxes.get(id);
      if (!sandbox) throw new Error("missing");
      sandbox.state = "ready";
      return sandbox;
    },
    async extend(id) {
      events.push(`extend:${id}`);
    },
  };
  return {
    db,
    driver,
    events,
    sandboxes,
    setBusy(value: boolean) {
      busy = value;
    },
    advance(ms: number) {
      now += ms;
    },
    lifecycle(clock = () => now) {
      return createLifecycle({
        db,
        driver,
        environmentName: "guest",
        busy: async () => busy,
        now: clock,
        idleMs: options?.idleMs ?? 1_000,
      });
    },
  };
}

test("run creates one private mapping and reuses it across a restart", async () => {
  const { db, driver, events, lifecycle } = harness();
  const first = lifecycle();
  const [left, right] = await Promise.all([
    first.run("binding", true, async (id) => id),
    first.run("binding", true, async (id) => id),
  ]);
  expect(left).toBe("bx_1");
  expect(right).toBe("bx_1");
  expect(events.filter((event) => event.startsWith("create:"))).toEqual(["create:binding"]);
  expect(await first.run("binding", false, async (id) => id)).toBe("bx_1");

  driver.create = async () => {
    throw new Error("already mapped");
  };
  const again = lifecycle();
  await expect(again.run("binding", true, async (id) => id)).resolves.toBe("bx_1");
  expect(
    db.prepare("SELECT sandbox_id, active FROM machines WHERE binding = ?").get("binding"),
  ).toEqual({
    sandbox_id: "bx_1",
    active: 1,
  });
});

test("wake false does not create or resume an inactive binding", async () => {
  const { events, sandboxes, lifecycle } = harness();
  const life = lifecycle();
  const calls: string[] = [];
  await expect(life.run("binding", false, async () => "awake")).resolves.toBeUndefined();
  expect(events).toEqual([]);

  await expect(life.run("binding", true, async (id) => id)).resolves.toBe("bx_1");
  const sandbox = sandboxes.get("bx_1");
  if (!sandbox) throw new Error("missing sandbox");
  sandbox.state = "archived";
  await expect(
    life.run("binding", false, async () => {
      calls.push("ran");
      return "awake";
    }),
  ).resolves.toBeUndefined();
  expect(calls).toEqual([]);
  expect(events.some((event) => event.startsWith("resume:"))).toBe(false);

  await expect(life.run("binding", true, async (id) => id)).resolves.toBe("bx_1");
  expect(events).toContain("resume:bx_1");
});

test("sweep stops an idle VM unless the guest is busy", async () => {
  const { events, lifecycle, advance, setBusy } = harness();
  const life = lifecycle();
  await life.run("binding", true, async () => "started");
  advance(500);
  await life.sweep();
  expect(events.some((event) => event.startsWith("stop:"))).toBe(false);

  advance(1_000);
  setBusy(true);
  await life.sweep();
  expect(events.some((event) => event.startsWith("stop:"))).toBe(false);
  expect(events.some((event) => event.startsWith("extend:"))).toBe(true);

  setBusy(false);
  advance(500);
  await life.sweep();
  expect(events.some((event) => event.startsWith("stop:"))).toBe(false);
  advance(1_000);
  await life.sweep();
  expect(events).toContain("stop:bx_1");
  await expect(life.run("binding", false, async () => "awake")).resolves.toBeUndefined();
});

test("an error sandbox resumes its snapshot and a missing one is not replaced", async () => {
  const { events, sandboxes, lifecycle } = harness();
  const life = lifecycle();
  await life.run("binding", true, async () => "started");
  const sandbox = sandboxes.get("bx_1");
  if (!sandbox) throw new Error("missing sandbox");
  sandbox.state = "error";
  await expect(life.run("binding", false, async () => "awake")).resolves.toBeUndefined();
  await expect(life.run("binding", true, async (id) => id)).resolves.toBe("bx_1");
  expect(events).toContain("resume:bx_1");

  sandboxes.delete("bx_1");
  await expect(life.run("binding", true, async (id) => id)).rejects.toThrow(/unavailable/);
  expect(events.filter((event) => event.startsWith("create:"))).toHaveLength(1);
});

test("a ready machine is usable while its setup script is still running", async () => {
  const box = harness();
  const created = box.driver.create.bind(box.driver);
  box.driver.create = async (environmentName, idempotencyKey) => {
    const sandbox = await created(environmentName, idempotencyKey);
    sandbox.setupStatus = "running";
    return sandbox;
  };
  const waits: number[] = [];
  const life = createLifecycle({
    db: box.db,
    driver: box.driver,
    environmentName: "guest",
    busy: async () => false,
    now: () => 1_000_000,
    idleMs: 1_000,
    delay: async () => {
      waits.push(1);
    },
  });
  await expect(life.run("binding", true, async (id) => id)).resolves.toBe("bx_1");
  expect(waits).toEqual([]);
});
