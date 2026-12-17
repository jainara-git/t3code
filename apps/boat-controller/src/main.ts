import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import { controller, tools } from "./controller.ts";
import { directory } from "./directory.ts";
import { createGuest } from "./guest.ts";
import { createMcpServer } from "./http.ts";
import { createBoatDriver } from "./driver.ts";
import { createLifecycle } from "./lifecycle.ts";

function required(key: string) {
  const value = process.env[key]?.trim();
  if (!value) throw new Error(`Missing ${key}`);
  return value;
}

if (import.meta.main) {
  const token = required("BOAT_MCP_TOKEN");
  const apiKey = required("BOAT_API_KEY");
  const environmentName = required("BOAT_ENVIRONMENT");
  if (token.length < 32 || apiKey === token)
    throw new Error("Use an independent MCP token of at least 32 characters.");
  const db = new NodeSqlite.DatabaseSync(required("BOAT_STATE_DB"));
  const store = directory(db);
  const guest = createGuest(apiKey);
  const lifecycle = createLifecycle({
    db,
    driver: createBoatDriver({ apiKey }),
    environmentName,
    async busy(binding: string, id: string) {
      if (await guest.busy(id)) return true;
      const threadId = store.thread(binding);
      if (threadId) {
        const history = await guest.call(id, "t3_thread_read", { threadId });
        store.cache(binding, history);
      }
      return false;
    },
  });
  const call = controller(environmentName, store, {
    run: lifecycle.run.bind(lifecycle),
    call: guest.call,
  });
  const publicHost = process.env.BOAT_PUBLIC_HOST?.trim();
  const server = createMcpServer(
    token,
    tools,
    call,
    publicHost === undefined || publicHost.length === 0 ? undefined : { publicHost },
  );
  server.listen(3774, "127.0.0.1", () => {
    const worker = Effect.tryPromise({
      try: () => lifecycle.sweep(),
      catch: () => "BoatSweepFailed" as const,
    }).pipe(
      Effect.catch(() =>
        Effect.logError("Boat reconciliation failed; check guest availability and VM deadlines."),
      ),
      Effect.repeat(Schedule.spaced("30 seconds")),
      Effect.runFork,
    );
    server.once("close", () => Effect.runFork(Fiber.interrupt(worker)));
  });
}
