// oxlint-disable effecttsgo/node-builtin-import -- The Boat thread map is a private SQLite file opened with node:sqlite.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

export interface BoatThreadRow {
  readonly threadId: string;
  readonly sandboxId: string;
  readonly activityAt: number;
  readonly cwd: string;
  readonly busy: boolean;
  readonly dirty: boolean;
  readonly sshHost: string | undefined;
  readonly sshPort: number | undefined;
  readonly sshUser: string | undefined;
  readonly knownHostsFile: string | undefined;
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
    activity_at INTEGER NOT NULL,
    cwd TEXT NOT NULL DEFAULT '',
    busy INTEGER NOT NULL DEFAULT 0,
    dirty INTEGER NOT NULL DEFAULT 0,
    ssh_host TEXT,
    ssh_port INTEGER,
    ssh_user TEXT,
    known_hosts_file TEXT
  )`);
  const columns = db.prepare("PRAGMA table_info(boat_threads)").all();
  if (!columns.some((column) => column["name"] === "dirty")) {
    db.exec("ALTER TABLE boat_threads ADD COLUMN dirty INTEGER NOT NULL DEFAULT 0");
  }
  const select = db.prepare(
    `SELECT thread_id, sandbox_id, activity_at, cwd, busy, dirty, ssh_host, ssh_port, ssh_user, known_hosts_file
     FROM boat_threads WHERE thread_id = ?`,
  );
  const upsert = db.prepare(
    `INSERT INTO boat_threads(
       thread_id, sandbox_id, activity_at, cwd, busy, dirty, ssh_host, ssh_port, ssh_user, known_hosts_file
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(thread_id) DO UPDATE SET
       sandbox_id = excluded.sandbox_id,
       activity_at = excluded.activity_at,
       cwd = excluded.cwd,
       busy = excluded.busy,
       dirty = excluded.dirty,
       ssh_host = excluded.ssh_host,
       ssh_port = excluded.ssh_port,
       ssh_user = excluded.ssh_user,
       known_hosts_file = excluded.known_hosts_file`,
  );
  const touch = db.prepare("UPDATE boat_threads SET activity_at = ?, busy = ? WHERE thread_id = ?");
  const interrupt = db.prepare("UPDATE boat_threads SET busy = 0, dirty = 1 WHERE busy = 1");
  const remove = db.prepare("DELETE FROM boat_threads WHERE thread_id = ?");
  const list = db.prepare(
    `SELECT thread_id, sandbox_id, activity_at, cwd, busy, dirty, ssh_host, ssh_port, ssh_user, known_hosts_file
     FROM boat_threads`,
  );

  function rowOf(value: Record<string, unknown> | undefined): BoatThreadRow | undefined {
    const threadId = text(value?.thread_id);
    const sandboxId = text(value?.sandbox_id);
    const activityAt = integer(value?.activity_at);
    if (!threadId || !sandboxId || activityAt === undefined) return undefined;
    return {
      threadId,
      sandboxId,
      activityAt,
      cwd: text(value?.cwd) ?? "",
      busy: value?.busy === 1,
      dirty: value?.dirty === 1,
      sshHost: text(value?.ssh_host),
      sshPort: integer(value?.ssh_port),
      sshUser: text(value?.ssh_user),
      knownHostsFile: text(value?.known_hosts_file),
    };
  }

  return {
    get(threadId: string) {
      return rowOf(select.get(threadId));
    },
    save(row: BoatThreadRow) {
      upsert.run(
        row.threadId,
        row.sandboxId,
        row.activityAt,
        row.cwd,
        row.busy ? 1 : 0,
        row.dirty ? 1 : 0,
        row.sshHost ?? null,
        row.sshPort ?? null,
        row.sshUser ?? null,
        row.knownHostsFile ?? null,
      );
    },
    touch(threadId: string, activityAt: number, busy: boolean) {
      touch.run(activityAt, busy ? 1 : 0, threadId);
    },
    interruptBusy() {
      interrupt.run();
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
