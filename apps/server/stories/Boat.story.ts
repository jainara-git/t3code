// oxlint-disable effecttsgo/node-builtin-import -- Fake Boat fixtures use a temp state dir and dummy SSH keys.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import * as BoatRuntime from "../src/boat/runtime.ts";
import type { BoatCommandRunner } from "../src/boat/ssh.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const readSource = (relative: string) =>
  NodeFS.readFileSync(NodeURL.fileURLToPath(new URL(relative, import.meta.url)), "utf8");

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

function configureFakeBoat() {
  const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-boat-story-"));
  const cwd = NodePath.join(stateDir, "project");
  NodeFS.mkdirSync(cwd);
  NodeFS.writeFileSync(NodePath.join(stateDir, "boat_ed25519"), "dummy-private\n", { mode: 0o600 });
  NodeFS.writeFileSync(
    NodePath.join(stateDir, "boat_ed25519.pub"),
    "ssh-ed25519 AAAATEST t3-boat\n",
  );
  const commands: { command: string; args: readonly string[] }[] = [];
  const sandboxes = new Map<string, { id: string; state: string }>();
  let sequence = 0;

  const fetchImpl = async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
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
    if (method === "POST" && action === "sshkey") {
      return json({
        sshUser: "user",
        machineIp: "203.0.113.10",
        hostKey: "ssh-ed25519 AAAHOST",
      });
    }
    if (method === "PATCH" && !action) return json({ sandbox });
    if (method === "DELETE" && !action) {
      sandboxes.delete(id);
      return json({ ok: true }, 202);
    }
    return json({ sandbox });
  };

  const run: BoatCommandRunner = async (command, args) => {
    commands.push({ command, args });
    if (command === "ssh" && args.some((arg) => arg.includes("sudo test -d"))) {
      return { code: 0, stdout: "dir\n", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };

  BoatRuntime.configureBoatRuntime({
    stateDir,
    dbPath: NodePath.join(stateDir, "boat.sqlite"),
    fetch: fetchImpl,
    run,
    sleep: async () => {},
    env: { BOAT_API_KEY: "boat_test", BOAT_ENVIRONMENT: "t3" },
  });

  return { cwd, commands };
}

describe("Spec: Boat execution mode", () => {
  it("runs prepareTurn before a turn's workspace baseline", () => {
    const source = readSource("../src/orchestration-v2/ProviderTurnStartService.ts");
    const prepareAt = source.indexOf("prepareTurn(");
    const baselineAt = source.indexOf("runExecution.forkBaseline(");
    assert.isAbove(prepareAt, -1);
    assert.isAbove(baselineAt, -1);
    assert.isBelow(prepareAt, baselineAt);
  });

  it("runs finishTurn before checkpoint capture reads the workspace", () => {
    const source = readSource("../src/orchestration-v2/CheckpointCaptureService.ts");
    const finishAt = source.indexOf("finishTurn(");
    const captureAt = source.indexOf("checkpoints.capture(");
    assert.isAbove(finishAt, -1);
    assert.isAbove(captureAt, -1);
    assert.isBelow(finishAt, captureAt);
  });

  it.effect("leaves turn start and checkpoint capture unchanged while Boat is disabled", () => {
    vi.stubEnv("BOAT_API_KEY", "");
    const prepare = vi.spyOn(BoatRuntime, "prepareTurn");
    const finish = vi.spyOn(BoatRuntime, "finishTurn");
    const story = Story.make({ name: "boat-disabled" });
    const thread = Thread.ref("boat-disabled");
    return story(
      Story.runningTurn(thread, "hello"),
      Story.projection(thread, (projection) => {
        assert.equal(projection.runs[0]?.status, "running");
      }),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed"]),
      Story.projection(thread, (projection) => {
        const run = projection.runs[0];
        assert.isNotNull(run?.checkpointId ?? null);
      }),
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          try {
            assert.equal(prepare.mock.calls.length, 0);
            assert.equal(finish.mock.calls.length, 0);
          } finally {
            prepare.mockRestore();
            finish.mockRestore();
            vi.unstubAllEnvs();
          }
        }),
      ),
    );
  });

  it.effect("prepares the Boat workspace before the turn starts", () => {
    vi.stubEnv("BOAT_API_KEY", "boat_test");
    const fake = configureFakeBoat();
    const story = Story.make({ name: "boat-prepare" });
    const thread = Thread.ref("boat-prepare");
    return story(
      Story.when(Thread.create(thread, { worktreePath: fake.cwd })),
      Story.when(Thread.send(thread, "hello")),
      Story.turnStarts(thread, "hello"),
      Story.projection(thread, () => {
        const copiedToVm = fake.commands.some(
          (entry) => entry.command === "rsync" && entry.args.at(-1)?.includes(`:${fake.cwd}/`),
        );
        assert.isTrue(copiedToVm);
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
  });

  it.effect("syncs the Boat workspace back before checkpoint capture finishes", () => {
    vi.stubEnv("BOAT_API_KEY", "boat_test");
    const fake = configureFakeBoat();
    const story = Story.make({ name: "boat-finish" });
    const thread = Thread.ref("boat-finish");
    return story(
      Story.when(Thread.create(thread, { worktreePath: fake.cwd })),
      Story.when(Thread.send(thread, "hello")),
      Story.turnStarts(thread, "hello"),
      Story.emit(Provider.turnRunning(thread)),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed"]),
      Story.projection(thread, (projection) => {
        const copiedFromVm = fake.commands.some(
          (entry) => entry.command === "rsync" && entry.args.at(-2)?.includes(`:${fake.cwd}/`),
        );
        assert.isTrue(copiedFromVm);
        const run = projection.runs[0];
        assert.isNotNull(run?.checkpointId ?? null);
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
  });
});
