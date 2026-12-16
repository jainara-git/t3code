import type * as NodeSqlite from "node:sqlite";

export type Payload = Record<string, unknown>;

function decode(value: unknown): Payload {
  if (typeof value !== "string") throw new Error("Missing thread record");
  const data: unknown = JSON.parse(value);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid record");
  return data as Payload;
}

async function digest(value: string) {
  const bytes = new TextEncoder().encode(value);
  return Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
}

// Reserve the VM identity before provisioning. A lost launch reply must not allocate a second VM.
export function directory(db: NodeSqlite.DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS launches (
    binding TEXT PRIMARY KEY, request TEXT UNIQUE, fingerprint TEXT NOT NULL,
    project TEXT NOT NULL, title TEXT NOT NULL, thread TEXT UNIQUE, receipt TEXT, history TEXT
  );
  CREATE TABLE IF NOT EXISTS deliveries (
    binding TEXT, request TEXT, fingerprint TEXT NOT NULL, receipt TEXT,
    PRIMARY KEY(binding, request)
  )`);
  return {
    async reserve(project: string, title: string, request: string | undefined, args: Payload) {
      const fingerprint = await digest(JSON.stringify(args));
      const binding = String(db.prepare("SELECT lower(hex(randomblob(16))) AS id").get()?.id);
      db.prepare(`INSERT INTO launches(binding, request, fingerprint, project, title)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(request) DO NOTHING`).run(
        binding,
        request ?? null,
        fingerprint,
        project,
        title,
      );
      const row = db
        .prepare("SELECT * FROM launches WHERE binding = ? OR request = ?")
        .get(binding, request ?? null);
      if (!row || row.fingerprint !== fingerprint) return null;
      return { binding: String(row.binding), receipt: row.receipt ? decode(row.receipt) : null };
    },
    async claim(binding: string, request: string, message: string) {
      const fingerprint = await digest(message);
      const { changes } = db
        .prepare("INSERT OR IGNORE INTO deliveries VALUES (?, ?, ?, NULL)")
        .run(binding, request, fingerprint);
      if (changes) return { status: "new" } as const;
      const row = db
        .prepare("SELECT fingerprint, receipt FROM deliveries WHERE binding = ? AND request = ?")
        .get(binding, request);
      if (row?.fingerprint !== fingerprint) return { status: "conflict" } as const;
      if (!row.receipt) return { status: "uncertain" } as const;
      return { status: "done", result: decode(row.receipt) } as const;
    },
    forget(binding: string, request: string) {
      db.prepare(
        "DELETE FROM deliveries WHERE binding = ? AND request = ? AND receipt IS NULL",
      ).run(binding, request);
    },
    delivered(binding: string, request: string, result: Payload) {
      db.prepare("UPDATE deliveries SET receipt = ? WHERE binding = ? AND request = ?").run(
        JSON.stringify(result),
        binding,
        request,
      );
    },
    record(binding: string, thread: string, receipt: Payload) {
      db.prepare("UPDATE launches SET thread = ?, receipt = ? WHERE binding = ?").run(
        thread,
        JSON.stringify(receipt),
        binding,
      );
    },
    cache(binding: string, history: Payload) {
      db.prepare("UPDATE launches SET history = ? WHERE binding = ?").run(
        JSON.stringify(history),
        binding,
      );
    },
    lookup(thread: string) {
      const row = db.prepare("SELECT binding FROM launches WHERE thread = ?").get(thread);
      return row && { binding: String(row.binding) };
    },
    history(binding: string) {
      const history = db
        .prepare("SELECT history FROM launches WHERE binding = ?")
        .get(binding)?.history;
      return history ? decode(history) : null;
    },
    list() {
      return db
        .prepare(`SELECT thread AS threadId, project AS projectId, title
        FROM launches WHERE thread IS NOT NULL ORDER BY rowid DESC`)
        .all();
    },
    thread(binding: string) {
      const id = db.prepare("SELECT thread FROM launches WHERE binding = ?").get(binding)?.thread;
      return typeof id === "string" ? id : null;
    },
  };
}
