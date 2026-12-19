// oxlint-disable effecttsgo/node-builtin-import -- Boat runtime state lives on disk beside the server state dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

import { createBoatClient, type BoatClient, type BoatFetch, type BoatSandbox } from "./client.ts";
import {
  boatKeyPaths,
  defaultBoatRunner,
  ensureBoatKey,
  ensureSandboxTools,
  installSandboxCodexAuth,
  PROVIDER_HOME_EXCLUDES,
  scanHostKey,
  startBoatTunnel,
  syncPathFromSandbox,
  syncPathToSandbox,
  waitForBoatTunnel,
  writeKnownHosts,
  type BoatCommandRunner,
  type BoatSshSession,
} from "./ssh.ts";
import { openBoatStore, type BoatThreadRow } from "./store.ts";

const IDLE_MS = 180_000;
const EXTEND_MS = 10 * 60_000;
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
  readonly port?: number;
  readonly fetch?: BoatFetch;
  readonly run?: BoatCommandRunner;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly env?: NodeJS.Dict<string>;
  readonly tunnel?: (
    session: BoatSshSession,
    port: number,
  ) => {
    stop(): void;
    alive?(): boolean;
  };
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
  syncBusy(): Promise<void>;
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
    async syncBusy() {},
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

function expandHome(value: string, home: string) {
  if (value === "~") return home;
  if (value.startsWith("~/")) return NodePath.join(home, value.slice(2));
  return value;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function boatSessionPaths(
  stateDir: string,
  home = NodeOS.homedir(),
  env: NodeJS.Dict<string> = process.env,
) {
  const claude = new Set<string>([NodePath.join(home, ".claude")]);
  const codex = new Set<string>([NodePath.join(home, ".codex")]);
  const claudeEnv = env.CLAUDE_CONFIG_DIR?.trim();
  const codexEnv = env.CODEX_HOME?.trim();
  if (claudeEnv) claude.add(NodePath.resolve(expandHome(claudeEnv, home)));
  if (codexEnv) codex.add(NodePath.resolve(expandHome(codexEnv, home)));
  const claudeJson = NodePath.join(home, ".claude.json");
  try {
    const settings = record(
      JSON.parse(NodeFS.readFileSync(NodePath.join(stateDir, "settings.json"), "utf8")),
    );
    const instances = record(settings?.providerInstances);
    for (const instance of Object.values(instances ?? {})) {
      const config = record(record(instance)?.config);
      const homePath = typeof config?.homePath === "string" ? config.homePath.trim() : "";
      const shadowHomePath =
        typeof config?.shadowHomePath === "string" ? config.shadowHomePath.trim() : "";
      const driver = record(instance)?.driver;
      if (homePath && driver === "claudeAgent") {
        claude.add(NodePath.resolve(expandHome(homePath, home)));
      }
      if (driver === "codex") {
        if (homePath) codex.add(NodePath.resolve(expandHome(homePath, home)));
        if (shadowHomePath) codex.add(NodePath.resolve(expandHome(shadowHomePath, home)));
      }
    }
  } catch {
    // A missing or unreadable settings file still leaves the default provider homes.
  }
  return {
    claude: [...claude],
    codex: [...codex],
    files: NodeFS.existsSync(claudeJson) ? [claudeJson] : [],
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
  const tunnels = new Map<string, { stop(): void; alive?(): boolean }>();
  const startTunnel = options.tunnel ?? startBoatTunnel;
  const extendedAt = new Map<string, number>();
  store.interruptBusy();

  function workspaceRows(cwd: string) {
    const root = NodePath.resolve(cwd);
    return store.list().filter((row) => NodePath.resolve(row.cwd) === root);
  }

  function stopTunnel(sandboxId: string) {
    tunnels.get(sandboxId)?.stop();
    tunnels.delete(sandboxId);
  }

  async function ensureTunnel(session: BoatSshSession) {
    const port = options.port;
    if (port === undefined || port <= 0) return;
    const current = tunnels.get(session.sandboxId);
    if (current === undefined || current.alive?.() === false) {
      current?.stop();
      tunnels.set(session.sandboxId, startTunnel(session, port));
    }
    await waitForBoatTunnel(run, session, port, sleep);
  }

  function rowPatch(
    threadId: string,
    sandboxId: string,
    cwd: string,
    busy: boolean,
    session?: BoatSshSession,
    previous?: BoatThreadRow,
    dirty = false,
  ): BoatThreadRow {
    return {
      threadId,
      sandboxId,
      activityAt: now(),
      cwd,
      busy,
      dirty,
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
    const session = {
      access: { ...access, hostKey },
      identityFile: key.privateKey,
      knownHostsFile: writeKnownHosts(options.stateDir, sandboxId, hostKey),
      sandboxId,
    };
    await ensureSandboxTools(run, session);
    return session;
  }

  function sessionPaths() {
    return boatSessionPaths(options.stateDir, NodeOS.homedir(), env);
  }

  async function syncSessionsToSandbox(session: BoatSshSession, replace: boolean) {
    const paths = sessionPaths();
    for (const sessionPath of [...paths.claude, ...paths.codex, ...paths.files]) {
      if (!NodeFS.existsSync(sessionPath)) {
        if (sessionPath.endsWith(".claude.json")) continue;
        NodeFS.mkdirSync(sessionPath, { recursive: true });
      }
      await syncPathToSandbox(run, session, sessionPath, {
        replace,
        excludes: PROVIDER_HOME_EXCLUDES,
      });
    }
    await installSandboxCodexAuth(run, session, paths.codex);
  }

  async function syncSessionsFromSandbox(session: BoatSshSession) {
    const paths = sessionPaths();
    for (const sessionPath of [...paths.claude, ...paths.codex, ...paths.files]) {
      await syncPathFromSandbox(run, session, sessionPath, {
        optional: true,
        excludes: PROVIDER_HOME_EXCLUDES,
      });
    }
  }

  return {
    prepareTurn(input) {
      const cwd = NodePath.resolve(input.cwd);
      return lock(cwd, async () => {
        const existing = store.get(input.threadId);
        const peer = workspaceRows(cwd).find((row) => row.sandboxId.length > 0);
        const sandboxId = existing?.sandboxId ?? peer?.sandboxId;
        const workspaceBusy = workspaceRows(cwd).some(
          (row) => row.busy && row.threadId !== input.threadId,
        );
        const recover = workspaceRows(cwd).some((row) => row.dirty) || existing?.dirty === true;
        let sandbox: BoatSandbox;
        if (!sandboxId) {
          sandbox = await client.create(environment, input.threadId);
          store.save(rowPatch(input.threadId, sandbox.id, cwd, true));
        } else {
          store.save(rowPatch(input.threadId, sandboxId, cwd, true, undefined, existing ?? peer));
          sandbox = await requireSandbox(client, sandboxId);
        }
        try {
          sandbox = await ensureAwake(client, sandbox, sleep);
          await client.extend(sandbox.id);
          extendedAt.set(sandbox.id, now());
          const session = await connect(sandbox.id);
          if (recover && !workspaceBusy) {
            await syncPathFromSandbox(run, session, cwd, { optional: true });
            await syncSessionsFromSandbox(session);
          }
          if (!workspaceBusy) await syncPathToSandbox(run, session, cwd);
          for (const extraPath of input.extraPaths) {
            if (!NodeFS.existsSync(extraPath)) NodeFS.mkdirSync(extraPath, { recursive: true });
            await syncPathToSandbox(run, session, extraPath, { replace: !workspaceBusy });
          }
          if (!workspaceBusy) await syncSessionsToSandbox(session, true);
          await ensureTunnel(session);
          store.save(rowPatch(input.threadId, sandbox.id, cwd, true, session));
        } catch (error) {
          const current = store.get(input.threadId);
          if (current) store.touch(input.threadId, now(), false);
          throw error;
        }
      });
    },
    finishTurn(input) {
      const existing = store.get(input.threadId);
      if (!existing) return Promise.resolve();
      const cwd = NodePath.resolve(existing.cwd || input.cwd);
      return lock(cwd, async () => {
        const current = store.get(input.threadId);
        if (!current) return;
        const sandbox = await requireSandbox(client, current.sandboxId);
        const awake = await ensureAwake(client, sandbox, sleep);
        const session = await connect(awake.id);
        await syncPathFromSandbox(run, session, cwd);
        await syncSessionsFromSandbox(session);
        store.save(rowPatch(input.threadId, awake.id, cwd, false, session));
      });
    },
    deleteThread(threadId) {
      const existing = store.get(threadId);
      if (!existing) return Promise.resolve();
      return lock(NodePath.resolve(existing.cwd), async () => {
        const current = store.get(threadId);
        if (!current) return;
        store.delete(threadId);
        const shared = store.list().some((row) => row.sandboxId === current.sandboxId);
        if (shared) return;
        stopTunnel(current.sandboxId);
        await client.delete(current.sandboxId);
      });
    },
    async sweepIdle() {
      const cutoff = now() - IDLE_MS;
      const sandboxes = new Map<string, BoatThreadRow[]>();
      for (const row of store.list()) {
        const group = sandboxes.get(row.sandboxId) ?? [];
        group.push(row);
        sandboxes.set(row.sandboxId, group);
      }
      await Promise.all(
        [...sandboxes.entries()].map(([sandboxId, rows]) =>
          lock(NodePath.resolve(rows[0]?.cwd ?? sandboxId), async () => {
            const current = store.list().filter((row) => row.sandboxId === sandboxId);
            if (current.length === 0 || current.some((row) => row.busy)) return;
            if (current.some((row) => row.activityAt > cutoff)) return;
            stopTunnel(sandboxId);
            await client.stop(sandboxId);
          }),
        ),
      );
    },
    async syncBusy() {
      const busy = new Map<string, string>();
      for (const row of store.list()) {
        if (row.busy) busy.set(row.sandboxId, NodePath.resolve(row.cwd));
      }
      await Promise.all(
        [...busy.entries()].map(([sandboxId, cwd]) =>
          lock(cwd, async () => {
            const current = store.list().find((row) => row.sandboxId === sandboxId && row.busy);
            if (!current) return;
            const sandbox = await requireSandbox(client, sandboxId);
            if (!READY.has(sandbox.state)) return;
            const session = await connect(sandboxId);
            await syncPathFromSandbox(run, session, cwd);
            await syncSessionsFromSandbox(session);
            const lastExtend = extendedAt.get(sandboxId) ?? 0;
            if (now() - lastExtend >= EXTEND_MS) {
              await client.extend(sandboxId);
              extendedAt.set(sandboxId, now());
            }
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
      for (const sandboxId of tunnels.keys()) stopTunnel(sandboxId);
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

export function syncBusy() {
  return activeRuntime().syncBusy();
}

export function remoteSpawnTarget(cwd: string) {
  if (!boatEnabled() || !configured) return undefined;
  return configured.remoteSpawnTarget(cwd);
}
