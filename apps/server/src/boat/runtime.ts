// oxlint-disable effecttsgo/node-builtin-import -- Boat runtime state lives on disk beside the server state dir.
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

import { createBoatClient, type BoatClient, type BoatFetch, type BoatSandbox } from "./client.ts";
import {
  boatKeyPaths,
  defaultBoatRunner,
  ensureBoatKey,
  scanHostKey,
  syncPathFromSandbox,
  syncPathToSandbox,
  writeKnownHosts,
  type BoatCommandRunner,
  type BoatSshSession,
} from "./ssh.ts";
import { openBoatStore, type BoatThreadRow } from "./store.ts";

const IDLE_MS = 180_000;
const READY = new Set(["ready", "idle", "running"]);
const ASLEEP = new Set(["archived", "stopped", "error"]);
const GONE = new Set(["cancelled", "deleted"]);
const WAIT_ATTEMPTS = 90;

export interface PrepareTurnInput {
  readonly threadId: string;
  readonly cwd: string;
  readonly extraPaths: readonly string[];
}

export interface FinishTurnInput {
  readonly threadId: string;
  readonly cwd: string;
}

export interface BoatRuntimeOptions {
  readonly stateDir: string;
  readonly dbPath?: string;
  readonly fetch?: BoatFetch;
  readonly run?: BoatCommandRunner;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly env?: NodeJS.Dict<string>;
}

export interface RemoteSpawnTarget {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly keyPath: string;
  readonly knownHostsFile: string;
  readonly remoteCwd: string;
}

export interface BoatRuntime {
  prepareTurn(input: PrepareTurnInput): Promise<void>;
  finishTurn(input: FinishTurnInput): Promise<void>;
  deleteThread(threadId: string): Promise<void>;
  sweepIdle(): Promise<void>;
  remoteSpawnTarget(cwd: string): RemoteSpawnTarget | undefined;
  close(): void;
}

let configured: BoatRuntime | undefined;

export function boatEnabled(env: NodeJS.Dict<string> = process.env) {
  return Boolean(env.BOAT_API_KEY?.trim());
}

function environmentName(env: NodeJS.Dict<string>) {
  const value = env.BOAT_ENVIRONMENT?.trim();
  return value ? value : "t3";
}

function disabledRuntime(): BoatRuntime {
  return {
    async prepareTurn() {},
    async finishTurn() {},
    async deleteThread() {},
    async sweepIdle() {},
    remoteSpawnTarget() {
      return undefined;
    },
    close() {},
  };
}

function withLock() {
  const tails = new Map<string, Promise<void>>();
  return function lock<T>(threadId: string, task: () => Promise<T>): Promise<T> {
    const previous = tails.get(threadId) ?? Promise.resolve();
    const current = previous.then(task, task);
    const settled = current.then(
      () => undefined,
      () => undefined,
    );
    tails.set(threadId, settled);
    void settled.then(() => {
      if (tails.get(threadId) === settled) tails.delete(threadId);
    });
    return current;
  };
}

function cwdInside(workspace: string, cwd: string) {
  if (!workspace) return false;
  const root = NodePath.resolve(workspace);
  const target = NodePath.resolve(cwd);
  return target === root || target.startsWith(`${root}${NodePath.sep}`);
}

async function waitUntilReady(
  client: BoatClient,
  sandbox: BoatSandbox,
  sleep: (ms: number) => Promise<void>,
) {
  let current: BoatSandbox | undefined = sandbox;
  for (let attempt = 0; attempt < WAIT_ATTEMPTS && current; attempt++) {
    if (GONE.has(current.state)) break;
    if (READY.has(current.state)) return current;
    await sleep(2000);
    current = await client.get(sandbox.id);
  }
  throw new Error("Boat sandbox did not become ready");
}

async function requireSandbox(client: BoatClient, sandboxId: string) {
  const sandbox = await client.get(sandboxId);
  if (!sandbox || GONE.has(sandbox.state)) {
    throw new Error("Original sandbox unavailable; refusing to replace its disk");
  }
  return sandbox;
}

async function ensureAwake(
  client: BoatClient,
  sandbox: BoatSandbox,
  sleep: (ms: number) => Promise<void>,
) {
  let current = sandbox;
  for (let attempt = 0; current.state === "archiving" && attempt < WAIT_ATTEMPTS; attempt++) {
    await sleep(2000);
    current = await requireSandbox(client, sandbox.id);
  }
  if (current.state === "archiving") throw new Error("Boat sandbox is still stopping");
  if (ASLEEP.has(current.state)) current = await client.resume(current.id);
  return waitUntilReady(client, current, sleep);
}

export function createBoatRuntime(options: BoatRuntimeOptions): BoatRuntime {
  const env = options.env ?? process.env;
  if (!boatEnabled(env)) return disabledRuntime();

  const apiKey = env.BOAT_API_KEY?.trim();
  if (!apiKey) return disabledRuntime();

  const sleep = options.sleep ?? ((ms: number) => Effect.runPromise(Effect.sleep(ms)));
  const now = options.now ?? Date.now;
  const run = options.run ?? defaultBoatRunner;
  const client = createBoatClient({
    apiKey,
    sleep,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  // Keep Boat's map out of the T3 server database (`statev2.sqlite`).
  const store = openBoatStore(options.dbPath ?? NodePath.join(options.stateDir, "boat.sqlite"));
  const lock = withLock();
  const environment = environmentName(env);
  const keyPath = boatKeyPaths(options.stateDir).privateKey;

  function rowPatch(
    threadId: string,
    sandboxId: string,
    cwd: string,
    busy: boolean,
    session?: BoatSshSession,
    previous?: BoatThreadRow,
  ): BoatThreadRow {
    return {
      threadId,
      sandboxId,
      activityAt: now(),
      cwd,
      busy,
      sshHost: session?.access.host ?? previous?.sshHost,
      sshPort: session?.access.port ?? previous?.sshPort,
      sshUser: session?.access.sshUser ?? previous?.sshUser,
      knownHostsFile: session?.knownHostsFile ?? previous?.knownHostsFile,
    };
  }

  async function connect(sandboxId: string): Promise<BoatSshSession> {
    const key = await ensureBoatKey(options.stateDir, run);
    const access = await client.sshKey(sandboxId, key.publicKey);
    const hostKey = access.hostKey ?? (await scanHostKey(run, access.host, access.port));
    return {
      access: { ...access, hostKey },
      identityFile: key.privateKey,
      knownHostsFile: writeKnownHosts(options.stateDir, sandboxId, hostKey),
      sandboxId,
    };
  }

  return {
    prepareTurn(input) {
      return lock(input.threadId, async () => {
        const existing = store.get(input.threadId);
        let sandbox: BoatSandbox;
        if (!existing) {
          sandbox = await client.create(environment, input.threadId);
          store.save(rowPatch(input.threadId, sandbox.id, input.cwd, true));
        } else {
          store.save(
            rowPatch(input.threadId, existing.sandboxId, input.cwd, true, undefined, existing),
          );
          sandbox = await requireSandbox(client, existing.sandboxId);
        }
        try {
          sandbox = await ensureAwake(client, sandbox, sleep);
          await client.extend(sandbox.id);
          const session = await connect(sandbox.id);
          await syncPathToSandbox(run, session, input.cwd);
          for (const extraPath of input.extraPaths) {
            await syncPathToSandbox(run, session, extraPath);
          }
          store.save(rowPatch(input.threadId, sandbox.id, input.cwd, true, session));
        } catch (error) {
          const current = store.get(input.threadId);
          if (current) store.touch(input.threadId, now(), false);
          throw error;
        }
      });
    },
    finishTurn(input) {
      return lock(input.threadId, async () => {
        const existing = store.get(input.threadId);
        if (!existing) return;
        const sandbox = await requireSandbox(client, existing.sandboxId);
        const awake = await ensureAwake(client, sandbox, sleep);
        const session = await connect(awake.id);
        await syncPathFromSandbox(run, session, input.cwd);
        store.save(rowPatch(input.threadId, awake.id, existing.cwd || input.cwd, false, session));
      });
    },
    deleteThread(threadId) {
      return lock(threadId, async () => {
        const existing = store.get(threadId);
        if (!existing) return;
        await client.delete(existing.sandboxId);
        store.delete(threadId);
      });
    },
    async sweepIdle() {
      const cutoff = now() - IDLE_MS;
      const rows = store.list();
      await Promise.all(
        rows.map((row) =>
          lock(row.threadId, async () => {
            const current = store.get(row.threadId);
            if (!current || current.busy || current.activityAt > cutoff) return;
            await client.stop(current.sandboxId);
          }),
        ),
      );
    },
    remoteSpawnTarget(cwd) {
      const match = store
        .list()
        .filter((row) => row.busy && cwdInside(row.cwd, cwd))
        .sort((left, right) => right.cwd.length - left.cwd.length)[0];
      if (
        !match?.sshHost ||
        match.sshPort === undefined ||
        !match.sshUser ||
        !match.knownHostsFile
      ) {
        return undefined;
      }
      return {
        host: match.sshHost,
        port: match.sshPort,
        user: match.sshUser,
        keyPath,
        knownHostsFile: match.knownHostsFile,
        remoteCwd: NodePath.resolve(match.cwd),
      };
    },
    close() {
      store.close();
    },
  };
}

export function configureBoatRuntime(options: BoatRuntimeOptions) {
  configured?.close();
  configured = createBoatRuntime(options);
}

function activeRuntime() {
  if (!boatEnabled()) return disabledRuntime();
  if (!configured) throw new Error("Boat runtime is not configured");
  return configured;
}

export function prepareTurn(input: PrepareTurnInput) {
  return activeRuntime().prepareTurn(input);
}

export function finishTurn(input: FinishTurnInput) {
  return activeRuntime().finishTurn(input);
}

export function deleteThread(threadId: string) {
  return activeRuntime().deleteThread(threadId);
}

export function sweepIdle() {
  return activeRuntime().sweepIdle();
}

export function remoteSpawnTarget(cwd: string) {
  if (!boatEnabled() || !configured) return undefined;
  return configured.remoteSpawnTarget(cwd);
}
