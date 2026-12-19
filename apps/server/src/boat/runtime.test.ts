// oxlint-disable effecttsgo/node-builtin-import -- Fixtures write a temp state dir and dummy SSH keys.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { boatEnabled, createBoatRuntime, type BoatRuntime } from "./runtime.ts";
import type { BoatCommandRunner } from "./ssh.ts";

interface Call {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body: unknown;
}

interface FakeSandbox {
  id: string;
  state: string;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

function tempDir() {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-boat-"));
}

function writeDummyKey(stateDir: string) {
  NodeFS.mkdirSync(stateDir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(stateDir, "boat_ed25519"), "dummy-private\n", { mode: 0o600 });
  NodeFS.writeFileSync(
    NodePath.join(stateDir, "boat_ed25519.pub"),
    "ssh-ed25519 AAAATEST t3-boat\n",
  );
}

function harness(options?: { enabled?: boolean; now?: () => number; hostKey?: string }) {
  const stateDir = tempDir();
  const cwd = NodePath.join(stateDir, "project");
  NodeFS.mkdirSync(cwd);
  writeDummyKey(stateDir);
  const calls: Call[] = [];
  const commands: { command: string; args: readonly string[] }[] = [];
  const sandboxes = new Map<string, FakeSandbox>();
  let sequence = 0;
  const enabled = options?.enabled ?? true;

  const fetchImpl = async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ method, url, headers, body });
    const path = url.replace("https://boat.dev/api/v1", "");
    if (method === "POST" && path === "/sandboxes") {
      const sandbox = { id: `bx_2345678${sequence++}`, state: "ready" };
      sandboxes.set(sandbox.id, sandbox);
      return json({ sandbox });
    }
    const match = /^\/sandboxes\/([^/]+)(?:\/(.*))?$/.exec(path);
    const id = match?.[1] ? decodeURIComponent(match[1]) : undefined;
    const action = match?.[2];
    const sandbox = id ? sandboxes.get(id) : undefined;
    if (!id) return json({ message: "missing" }, 404);
    if (method === "GET" && !action) {
      return sandbox ? json({ sandbox }) : json({ message: "gone" }, 404);
    }
    if (!sandbox) return json({ message: "gone" }, 404);
    if (method === "POST" && action === "resume") {
      sandbox.state = "ready";
      return json({ sandbox });
    }
    if (method === "POST" && action === "stop") {
      sandbox.state = "archived";
      return json({ sandbox });
    }
    if (method === "PATCH" && !action) return json({ sandbox });
    if (method === "POST" && action === "sshkey") {
      return json({
        ok: true,
        type: "ssh_key.configured",
        success: true,
        sshUser: "user",
        machineIp: "203.0.113.10",
        ...(options?.hostKey ? { hostKey: options.hostKey } : {}),
      });
    }
    if (method === "DELETE" && !action) {
      sandboxes.delete(id);
      return json({ ok: true }, 202);
    }
    return json({ message: "unexpected" }, 500);
  };

  const run: BoatCommandRunner = async (command, args) => {
    commands.push({ command, args });
    if (command === "ssh" && args.some((arg) => arg.includes("sudo test -d"))) {
      return { code: 0, stdout: "dir\n", stderr: "" };
    }
    if (command === "ssh-keyscan") {
      return { code: 0, stdout: "203.0.113.10 ssh-ed25519 AAASCAN\n", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };

  const runtime = createBoatRuntime({
    stateDir,
    fetch: fetchImpl,
    run,
    sleep: async () => {},
    ...(options?.now ? { now: options.now } : {}),
    env: enabled ? { BOAT_API_KEY: "boat_test" } : {},
  });

  return { stateDir, cwd, calls, commands, sandboxes, runtime };
}

const opened: BoatRuntime[] = [];

afterEach(() => {
  while (opened.length > 0) opened.pop()?.close();
});

function track(runtime: BoatRuntime) {
  opened.push(runtime);
  return runtime;
}

describe("boat runtime", () => {
  it("is a no-op when BOAT_API_KEY is unset", async () => {
    expect(boatEnabled({})).toBe(false);
    const box = harness({ enabled: false });
    const runtime = track(box.runtime);
    await runtime.prepareTurn({ threadId: "thread-1", cwd: box.cwd, extraPaths: [] });
    await runtime.finishTurn({ threadId: "thread-1", cwd: box.cwd });
    await runtime.deleteThread("thread-1");
    await runtime.sweepIdle();
    expect(box.calls).toEqual([]);
    expect(box.commands).toEqual([]);
  });

  it("creates a sandbox once on the first turn", async () => {
    const box = harness();
    const runtime = track(box.runtime);
    await runtime.prepareTurn({ threadId: "thread-1", cwd: box.cwd, extraPaths: [] });
    const creates = box.calls.filter(
      (call) => call.method === "POST" && call.url.endsWith("/sandboxes"),
    );
    expect(creates).toHaveLength(1);
    expect(creates[0]?.headers.get("idempotency-key")).toBe("thread-1");
    expect(creates[0]?.headers.get("authorization")).toBe("Bearer boat_test");
    expect(creates[0]?.body).toEqual({
      type: "small",
      ttlSeconds: 3600,
      environment: "t3",
      visibility: "private",
    });
    expect(box.calls.some((call) => call.url.endsWith("/sshkey"))).toBe(true);
    expect(box.commands.some((entry) => entry.command === "ssh-keyscan")).toBe(true);
    expect(box.commands.some((entry) => entry.command === "rsync")).toBe(true);
    const rsync = box.commands.find((entry) => entry.command === "rsync");
    const remoteShell = rsync?.args[rsync.args.indexOf("-e") + 1] ?? "";
    expect(remoteShell.startsWith("ssh ")).toBe(true);
    expect(remoteShell).not.toContain("user@");
    const codexHome = `${NodeOS.homedir()}/.codex/`;
    const codexSync = box.commands.find(
      (entry) => entry.command === "rsync" && entry.args.some((arg) => arg.endsWith(codexHome)),
    );
    expect(codexSync?.args).toContain("--exclude");
    expect(codexSync?.args).toContain("sessions/");
    const claudeHome = `${NodeOS.homedir()}/.claude/`;
    const claudeSync = box.commands.find(
      (entry) => entry.command === "rsync" && entry.args.some((arg) => arg.endsWith(claudeHome)),
    );
    expect(claudeSync?.args.includes("projects/")).toBe(false);
    const projectSync = box.commands.find(
      (entry) => entry.command === "rsync" && entry.args.includes(`${box.cwd}/`),
    );
    expect(projectSync?.args.includes("sessions/")).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(box.stateDir, "boat.sqlite"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(box.stateDir, "statev2.sqlite"))).toBe(false);
  });

  it("resumes the same sandbox id on the second turn", async () => {
    let now = 1_000_000;
    const box = harness({ now: () => now });
    const runtime = track(box.runtime);
    await runtime.prepareTurn({ threadId: "thread-1", cwd: box.cwd, extraPaths: [] });
    await runtime.finishTurn({ threadId: "thread-1", cwd: box.cwd });
    const created = [...box.sandboxes.values()][0];
    if (!created) throw new Error("missing sandbox");
    now += 180_000;
    await runtime.sweepIdle();
    expect(created.state).toBe("archived");
    await runtime.prepareTurn({ threadId: "thread-1", cwd: box.cwd, extraPaths: [] });
    const creates = box.calls.filter(
      (call) => call.method === "POST" && call.url.endsWith("/sandboxes"),
    );
    const resumes = box.calls.filter((call) => call.url.endsWith("/resume"));
    expect(creates).toHaveLength(1);
    expect(resumes).toHaveLength(1);
    expect(resumes[0]?.url).toContain(`/sandboxes/${created.id}/resume`);
    expect(resumes[0]?.body).toEqual({ ttlSeconds: 3600 });
  });

  it("syncs the VM path back on finishTurn", async () => {
    const box = harness();
    const runtime = track(box.runtime);
    await runtime.prepareTurn({ threadId: "thread-1", cwd: box.cwd, extraPaths: [] });
    box.commands.length = 0;
    await runtime.finishTurn({ threadId: "thread-1", cwd: box.cwd });
    const rsync = box.commands.find(
      (entry) => entry.command === "rsync" && entry.args.at(-1) === `${box.cwd}/`,
    );
    expect(rsync?.args).toContain("-az");
    expect(rsync?.args).toContain("--delete");
    expect(rsync?.args.at(-2)).toContain(`:${box.cwd}/`);
    expect(rsync?.args.at(-1)).toBe(`${box.cwd}/`);
    expect(box.calls.some((call) => call.url.endsWith("/stop"))).toBe(false);
  });

  it("sends the confirm header when deleting a thread", async () => {
    const box = harness();
    const runtime = track(box.runtime);
    await runtime.prepareTurn({ threadId: "thread-1", cwd: box.cwd, extraPaths: [] });
    const created = [...box.sandboxes.values()][0];
    if (!created) throw new Error("missing sandbox");
    await runtime.deleteThread("thread-1");
    const deleted = box.calls.find((call) => call.method === "DELETE");
    expect(deleted?.url).toBe(`https://boat.dev/api/v1/sandboxes/${created.id}`);
    expect(deleted?.headers.get("x-ascii-confirm-delete")).toBe(created.id);
    await runtime.deleteThread("thread-1");
  });

  it("does not replace a cancelled sandbox", async () => {
    const box = harness();
    const runtime = track(box.runtime);
    await runtime.prepareTurn({ threadId: "thread-1", cwd: box.cwd, extraPaths: [] });
    const created = [...box.sandboxes.values()][0];
    if (!created) throw new Error("missing sandbox");
    created.state = "cancelled";
    await expect(
      runtime.prepareTurn({ threadId: "thread-1", cwd: box.cwd, extraPaths: [] }),
    ).rejects.toThrow(/refusing to replace/);
    const creates = box.calls.filter(
      (call) => call.method === "POST" && call.url.endsWith("/sandboxes"),
    );
    expect(creates).toHaveLength(1);
    expect(box.sandboxes.get(created.id)?.state).toBe("cancelled");
  });

  it("pins a scanned host key when Boat omits hostKey", async () => {
    const box = harness();
    const runtime = track(box.runtime);
    await runtime.prepareTurn({ threadId: "thread-1", cwd: box.cwd, extraPaths: [] });
    const scan = box.commands.find((entry) => entry.command === "ssh-keyscan");
    expect(scan?.args).toEqual(["-p", "22", "-T", "5", "203.0.113.10"]);
    const knownHosts = NodeFS.readFileSync(
      NodePath.join(box.stateDir, "boat-known-hosts", [...box.sandboxes.keys()][0] ?? ""),
      "utf8",
    );
    expect(knownHosts).toContain("ssh-ed25519 AAASCAN");
  });

  it("pins the Boat host key when the SSH response includes one", async () => {
    const box = harness({ hostKey: "ssh-ed25519 AAAHOST" });
    const runtime = track(box.runtime);
    await runtime.prepareTurn({ threadId: "thread-1", cwd: box.cwd, extraPaths: [] });
    expect(box.commands.some((entry) => entry.command === "ssh-keyscan")).toBe(false);
    const knownHosts = NodeFS.readFileSync(
      NodePath.join(box.stateDir, "boat-known-hosts", [...box.sandboxes.keys()][0] ?? ""),
      "utf8",
    );
    expect(knownHosts).toContain("ssh-ed25519 AAAHOST");
  });

  it("returns a remote spawn target only while the turn is active", async () => {
    const box = harness();
    const runtime = track(box.runtime);
    const nested = NodePath.join(box.cwd, "src");
    expect(runtime.remoteSpawnTarget(box.cwd)).toBeUndefined();
    await runtime.prepareTurn({ threadId: "thread-1", cwd: box.cwd, extraPaths: [] });
    expect(runtime.remoteSpawnTarget(nested)).toEqual({
      host: "203.0.113.10",
      port: 22,
      user: "user",
      keyPath: NodePath.join(box.stateDir, "boat_ed25519"),
      knownHostsFile: NodePath.join(
        box.stateDir,
        "boat-known-hosts",
        [...box.sandboxes.keys()][0] ?? "",
      ),
      remoteCwd: box.cwd,
    });
    await runtime.finishTurn({ threadId: "thread-1", cwd: box.cwd });
    expect(runtime.remoteSpawnTarget(box.cwd)).toBeUndefined();
  });

  it("does not stop a sandbox while its turn is active", async () => {
    let now = 1_000_000;
    const box = harness({ now: () => now });
    const runtime = track(box.runtime);
    await runtime.prepareTurn({ threadId: "thread-1", cwd: box.cwd, extraPaths: [] });
    const created = [...box.sandboxes.values()][0];
    if (!created) throw new Error("missing sandbox");
    now += 180_000;
    await runtime.sweepIdle();
    expect(created.state).toBe("ready");
    expect(box.calls.some((call) => call.url.endsWith("/stop"))).toBe(false);
    await runtime.finishTurn({ threadId: "thread-1", cwd: box.cwd });
    now += 180_000;
    await runtime.sweepIdle();
    expect(created.state).toBe("archived");
  });

  it("reuses one sandbox for threads that share a folder", async () => {
    const box = harness();
    const runtime = track(box.runtime);
    await runtime.prepareTurn({ threadId: "thread-1", cwd: box.cwd, extraPaths: [] });
    const uploads = box.commands.filter((entry) => entry.command === "rsync").length;
    await runtime.prepareTurn({ threadId: "thread-2", cwd: box.cwd, extraPaths: [] });
    const creates = box.calls.filter(
      (call) => call.method === "POST" && call.url.endsWith("/sandboxes"),
    );
    expect(creates).toHaveLength(1);
    expect(box.commands.filter((entry) => entry.command === "rsync")).toHaveLength(uploads);
    expect(runtime.remoteSpawnTarget(box.cwd)?.host).toBe("203.0.113.10");
    await runtime.finishTurn({ threadId: "thread-1", cwd: box.cwd });
    expect(runtime.remoteSpawnTarget(box.cwd)?.host).toBe("203.0.113.10");
    await runtime.deleteThread("thread-1");
    expect(box.calls.some((call) => call.method === "DELETE")).toBe(false);
    await runtime.finishTurn({ threadId: "thread-2", cwd: box.cwd });
    await runtime.deleteThread("thread-2");
    expect(box.calls.some((call) => call.method === "DELETE")).toBe(true);
  });

  it("copies a busy workspace back before the turn finishes", async () => {
    const box = harness();
    const runtime = track(box.runtime);
    await runtime.prepareTurn({ threadId: "thread-1", cwd: box.cwd, extraPaths: [] });
    box.commands.length = 0;
    await runtime.syncBusy();
    const rsync = box.commands.find(
      (entry) => entry.command === "rsync" && entry.args.at(-1) === `${box.cwd}/`,
    );
    expect(rsync?.args.at(-2)).toContain(`:${box.cwd}/`);
    expect(rsync?.args.at(-1)).toBe(`${box.cwd}/`);
  });

  it("pulls an interrupted workspace back before the next turn", async () => {
    const box = harness();
    const runtime = track(box.runtime);
    await runtime.prepareTurn({ threadId: "thread-1", cwd: box.cwd, extraPaths: [] });
    const resumed = track(
      createBoatRuntime({
        stateDir: box.stateDir,
        fetch: async (url, init) => {
          const path = url.replace("https://boat.dev/api/v1", "");
          if ((init?.method ?? "GET") === "GET" && path.startsWith("/sandboxes/")) {
            const id = decodeURIComponent(path.slice("/sandboxes/".length));
            return new Response(JSON.stringify({ sandbox: { id, state: "ready" } }), {
              status: 200,
            });
          }
          if (init?.method === "POST" && path.endsWith("/sshkey")) {
            return new Response(
              JSON.stringify({
                sshUser: "user",
                machineIp: "203.0.113.10",
                hostKey: "ssh-ed25519 AAAHOST",
              }),
              { status: 200 },
            );
          }
          if (init?.method === "PATCH") {
            return new Response(JSON.stringify({ sandbox: { id: "bx", state: "ready" } }), {
              status: 200,
            });
          }
          return new Response(JSON.stringify({ message: "unexpected" }), { status: 500 });
        },
        run: async (command, args) => {
          box.commands.push({ command, args });
          if (command === "ssh" && args.some((arg) => arg.includes("sudo test -d"))) {
            return { code: 0, stdout: "dir\n", stderr: "" };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
        sleep: async () => {},
        env: { BOAT_API_KEY: "boat_test" },
      }),
    );
    box.commands.length = 0;
    await resumed.prepareTurn({ threadId: "thread-1", cwd: box.cwd, extraPaths: [] });
    const workspaceSyncs = box.commands.filter(
      (entry) =>
        entry.command === "rsync" &&
        (entry.args.at(-1) === `${box.cwd}/` || entry.args.at(-2) === `${box.cwd}/`),
    );
    expect(workspaceSyncs[0]?.args.at(-2)).toContain(`:${box.cwd}/`);
    expect(workspaceSyncs[1]?.args.at(-1)).toContain(`:${box.cwd}/`);
  });

  it("treats finishTurn as a no-op when the thread has no sandbox row", async () => {
    const box = harness();
    const runtime = track(box.runtime);
    await expect(
      runtime.finishTurn({ threadId: "missing-thread", cwd: box.cwd }),
    ).resolves.toBeUndefined();
    expect(box.calls).toEqual([]);
    expect(box.commands).toEqual([]);
  });
});
