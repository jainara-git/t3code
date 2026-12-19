// oxlint-disable effecttsgo/node-builtin-import -- The Boat thread map is a private SQLite file opened with node:sqlite.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

export interface BoatThreadRow {
  readonly threadId: string;
  readonly sandboxId: string;
  readonly activityAt: number;
}

function text(value: unknown) {
  return typeof value === "string" ? value : undefined;
}

function integer(value: unknown) {
  return typeof value === "number" ? value : undefined;
}

export function openBoatStore(dbPath: string) {
  NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true });
  const db = new NodeSqlite.DatabaseSync(dbPath);
  db.exec(`CREATE TABLE IF NOT EXISTS boat_threads (
    thread_id TEXT PRIMARY KEY,
    sandbox_id TEXT NOT NULL,
    activity_at INTEGER NOT NULL
  )`);
  const select = db.prepare(
    "SELECT thread_id, sandbox_id, activity_at FROM boat_threads WHERE thread_id = ?",
  );
  const upsert = db.prepare(
    `INSERT INTO boat_threads(thread_id, sandbox_id, activity_at) VALUES (?, ?, ?)
     ON CONFLICT(thread_id) DO UPDATE SET sandbox_id = excluded.sandbox_id, activity_at = excluded.activity_at`,
  );
  const touch = db.prepare("UPDATE boat_threads SET activity_at = ? WHERE thread_id = ?");
  const remove = db.prepare("DELETE FROM boat_threads WHERE thread_id = ?");
  const list = db.prepare("SELECT thread_id, sandbox_id, activity_at FROM boat_threads");

  function rowOf(value: Record<string, unknown> | undefined): BoatThreadRow | undefined {
    const threadId = text(value?.thread_id);
    const sandboxId = text(value?.sandbox_id);
    const activityAt = integer(value?.activity_at);
    if (!threadId || !sandboxId || activityAt === undefined) return undefined;
    return { threadId, sandboxId, activityAt };
  }

  return {
    get(threadId: string) {
      return rowOf(select.get(threadId));
    },
    save(row: BoatThreadRow) {
      upsert.run(row.threadId, row.sandboxId, row.activityAt);
    },
    touch(threadId: string, activityAt: number) {
      touch.run(activityAt, threadId);
    },
    delete(threadId: string) {
      remove.run(threadId);
    },
    list() {
      return list.all().flatMap((entry) => {
        const row = rowOf(entry);
        return row ? [row] : [];
      });
    },
    close() {
      db.close();
    },
  };
}

export type BoatStore = ReturnType<typeof openBoatStore>;
