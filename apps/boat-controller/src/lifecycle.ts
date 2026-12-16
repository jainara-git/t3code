import type * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import type { BoatDriver, Sandbox } from "./driver.ts";

const ASLEEP = new Set(["archived", "archiving"]);
// `error` still has its last snapshot. `cancelled` and a missing id do not.
const GONE = new Set(["cancelled"]);

interface Row {
  sandboxId: string | undefined;
  active: boolean;
  activityAt: number;
}

interface LifecycleOptions {
  db: NodeSqlite.DatabaseSync;
  driver: BoatDriver;
  environmentName: string;
  busy(binding: string, id: string): Promise<boolean>;
  /** Clock for tests. Defaults to `Date.now`. */
  now?: () => number;
  idleMs?: number;
  delay?: () => Promise<void>;
}

function text(value: unknown) {
  return typeof value === "string" ? value : undefined;
}

function integer(value: unknown) {
  return typeof value === "number" ? value : undefined;
}

export function createLifecycle(options: LifecycleOptions) {
  const { db, driver } = options;
  const idleMs = options.idleMs ?? 180_000;
  const delay = options.delay ?? (() => Effect.runPromise(Effect.sleep("2 seconds")));
  const clock = options.now ?? Date.now;
  const tails = new Map<string, Promise<void>>();

  db.exec(`CREATE TABLE IF NOT EXISTS machines (
    binding TEXT PRIMARY KEY,
    sandbox_id TEXT,
    active INTEGER NOT NULL,
    activity_at INTEGER NOT NULL
  )`);

  const select = db.prepare(
    "SELECT sandbox_id, active, activity_at FROM machines WHERE binding = ?",
  );
  const insert = db.prepare(
    `INSERT INTO machines(binding, active, activity_at) VALUES (?, 0, ?)
     ON CONFLICT(binding) DO NOTHING`,
  );
  const update = db.prepare(
    `UPDATE machines SET sandbox_id = ?, active = ?, activity_at = ? WHERE binding = ?`,
  );
  const activeBindings = db.prepare("SELECT binding FROM machines WHERE active = 1");

  function read(binding: string): Row | undefined {
    const row = select.get(binding);
    const activityAt = integer(row?.activity_at);
    if (activityAt === undefined) return undefined;
    return {
      sandboxId: text(row?.sandbox_id),
      active: row?.active === 1,
      activityAt,
    };
  }

  function save(binding: string, row: Row) {
    update.run(row.sandboxId ?? null, row.active ? 1 : 0, row.activityAt, binding);
  }

  // One chain per binding so a sweep cannot stop a VM this call is using,
  // and two ensures cannot provision two sandboxes.
  function withLock<T>(binding: string, task: () => Promise<T>): Promise<T> {
    const previous = tails.get(binding) ?? Promise.resolve();
    const current = previous.then(task, task);
    const settled: Promise<void> = current.then(
      () => undefined,
      () => undefined,
    );
    tails.set(binding, settled);
    void settled.then(() => {
      if (tails.get(binding) === settled) tails.delete(binding);
    });
    return current;
  }

  async function ready(machine: Sandbox) {
    let current: Sandbox | undefined = machine;
    for (let attempt = 0; attempt < 90 && current; attempt++) {
      if (GONE.has(current.state)) break;
      // Boat reports ready while a setup script is still running. Commands work then.
      if (["ready", "idle", "running"].includes(current.state)) return current.id;
      await delay();
      current = await driver.get(machine.id);
    }
    throw new Error("Boat guest did not become ready");
  }

  async function settle(binding: string, wake: boolean): Promise<string | undefined> {
    const now = clock();
    if (!read(binding)) {
      if (!wake) return undefined;
      insert.run(binding, now);
    }
    const row = read(binding);
    if (!row) throw new Error(`Missing machine ${binding}`);
    if (!row.sandboxId) {
      if (!wake) return undefined;
      const created = await driver.create(options.environmentName, binding);
      save(binding, { sandboxId: created.id, active: true, activityAt: now });
      return ready(created);
    }
    let sandbox = await driver.get(row.sandboxId);
    for (let i = 0; wake && sandbox?.state === "archiving" && i < 90; i++) {
      await delay();
      sandbox = await driver.get(row.sandboxId);
    }
    if (wake && sandbox?.state === "archiving") throw new Error("Still stopping");
    if (!sandbox || GONE.has(sandbox.state)) {
      if (!wake) {
        save(binding, { ...row, active: false });
        return undefined;
      }
      throw new Error("Original sandbox unavailable; refusing to replace its disk");
    }
    if (ASLEEP.has(sandbox.state) || sandbox.state === "error") {
      if (!wake) {
        save(binding, { ...row, active: false });
        return undefined;
      }
      const resumed = await driver.resume(row.sandboxId);
      save(binding, { ...row, sandboxId: resumed.id, active: true, activityAt: now });
      return ready(resumed);
    }
    if (wake) save(binding, { ...row, active: true, activityAt: now });
    return ready(sandbox);
  }

  async function run<T>(
    binding: string,
    wake: boolean,
    fn: (id: string) => Promise<T>,
  ): Promise<T | undefined> {
    return withLock(binding, async () => {
      const id = await settle(binding, wake);
      if (!id) return undefined;
      if (wake) await driver.extend(id);
      try {
        return await fn(id);
      } finally {
        if (wake) {
          const row = read(binding);
          if (row?.sandboxId === id) save(binding, { ...row, active: true, activityAt: clock() });
        }
      }
    });
  }

  async function idle(binding: string) {
    const row = read(binding);
    if (!row?.active || !row.sandboxId) return;
    const now = clock();
    const sandbox = await driver.get(row.sandboxId);
    if (
      !sandbox ||
      ASLEEP.has(sandbox.state) ||
      GONE.has(sandbox.state) ||
      sandbox.state === "error"
    ) {
      save(binding, { ...row, active: false });
      return;
    }
    if (await options.busy(binding, row.sandboxId)) {
      save(binding, { ...row, activityAt: now });
      await driver.extend(row.sandboxId);
      return;
    }
    if (now - row.activityAt < idleMs) return;
    await driver.stop(row.sandboxId);
    save(binding, { ...row, active: false });
  }

  async function sweep() {
    const results = await Promise.allSettled(
      activeBindings.all().map(async (entry) => {
        const binding = text(entry.binding);
        if (binding) await withLock(binding, () => idle(binding));
      }),
    );
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  }

  return { run, sweep };
}
