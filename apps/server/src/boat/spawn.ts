import * as Redacted from "effect/Redacted";
import { ChildProcess, CommandLine } from "effect/process";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { boatEnabled, remoteSpawnTarget } from "./runtime.ts";

const posixQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const word = (value: CommandLine.Word) =>
  Redacted.isRedacted(value) ? Redacted.value(value) : value;

const pathBasename = (value: string) => {
  const parts = value.split(/[/\\]/);
  return parts[parts.length - 1] || value;
};

const isShell = (command: string) => {
  const name = pathBasename(command);
  return name === "sh" || name === "bash";
};

export interface RemoteLaunch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
}

/** Peel T3's Pi-only launch wrappers so the VM runs the provider binary itself. */
export function unwrapRemoteLaunch(
  command: string,
  args: ReadonlyArray<string>,
  cwd: string | undefined,
): RemoteLaunch {
  if (isShell(command) && args[0] === "-c" && args[2] === "t3-claude" && args[3] && args[4]) {
    return unwrapRemoteLaunch(args[4], args.slice(5), args[3]);
  }
  if (isShell(command) && args[0] === "-c" && args[2] === "t3-agent") {
    const separator = args.indexOf("--");
    if (separator !== -1 && args[separator + 1]) {
      return unwrapRemoteLaunch(args[separator + 1] ?? "", args.slice(separator + 2), cwd);
    }
    if (args[3]) return unwrapRemoteLaunch(args[3], args.slice(4), cwd);
  }
  return {
    command: command.startsWith("/") ? pathBasename(command) : command,
    args,
    cwd,
  };
}

export type BoatRemoteSpawn = NonNullable<ReturnType<typeof remoteSpawnTarget>>;

export function boatRemoteSpawn(cwd: string | undefined): BoatRemoteSpawn | undefined {
  if (!boatEnabled() || cwd === undefined || cwd.length === 0) return undefined;
  return remoteSpawnTarget(cwd);
}

function expandHome(value: string, home: string) {
  if (value === "~") return home;
  if (value.startsWith("~/")) return `${home}/${value.slice(2)}`;
  return value;
}

function envText(
  env: Readonly<Record<string, string | Redacted.Redacted<string> | undefined>> | undefined,
  name: string,
) {
  const value = env?.[name];
  if (typeof value === "string") return value.trim();
  if (value !== undefined && Redacted.isRedacted(value)) return Redacted.value(value).trim();
  return "";
}

function providerHome(
  env: Readonly<Record<string, string | Redacted.Redacted<string> | undefined>> | undefined,
  name: "CLAUDE_CONFIG_DIR" | "CODEX_HOME",
) {
  const home = process.env.HOME?.trim() || "";
  const configured = envText(env, name);
  if (configured) return expandHome(configured, home);
  return `${home}/${name === "CLAUDE_CONFIG_DIR" ? ".claude" : ".codex"}`;
}

export function boatSshArgv(
  target: BoatRemoteSpawn,
  command: string,
  args: ReadonlyArray<string>,
  options?: {
    readonly tty?: boolean;
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string | Redacted.Redacted<string> | undefined>>;
  },
): { readonly command: string; readonly args: Array<string> } {
  const launch = unwrapRemoteLaunch(command, args, options?.cwd);
  const remoteCwd = launch.cwd ?? target.remoteCwd;
  const claudeHome = providerHome(options?.env, "CLAUDE_CONFIG_DIR");
  const codexHome = providerHome(options?.env, "CODEX_HOME");
  const remote = `cd -- ${posixQuote(remoteCwd)} && export CLAUDE_CONFIG_DIR=${posixQuote(claudeHome)} CODEX_HOME=${posixQuote(codexHome)} && exec ${[
    launch.command,
    ...launch.args,
  ]
    .map(posixQuote)
    .join(" ")}`;
  return {
    command: "ssh",
    args: [
      "-i",
      target.keyPath,
      "-p",
      String(target.port),
      "-o",
      "BatchMode=yes",
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      `UserKnownHostsFile=${target.knownHostsFile}`,
      "-o",
      `HostKeyAlias=${pathBasename(target.knownHostsFile)}`,
      ...(options?.tty === true ? ["-t"] : []),
      `${target.user}@${target.host}`,
      remote,
    ],
  };
}

function launchCwd(command: string, args: ReadonlyArray<string>, cwd: string | undefined) {
  return unwrapRemoteLaunch(command, args, cwd).cwd;
}

export function redirectNativeSpawn(
  command: string,
  args: ReadonlyArray<string>,
  cwd: string | undefined,
  env?: Readonly<Record<string, string | Redacted.Redacted<string> | undefined>>,
): {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
  readonly redirected: boolean;
} {
  const remoteCwd = launchCwd(command, args, cwd);
  const target = boatRemoteSpawn(remoteCwd);
  if (target === undefined) return { command, args, cwd, redirected: false };
  const ssh = boatSshArgv(target, command, args, {
    ...(remoteCwd === undefined ? {} : { cwd: remoteCwd }),
    ...(env === undefined ? {} : { env }),
  });
  return { command: ssh.command, args: ssh.args, cwd: undefined, redirected: true };
}

const redirectStandard = (command: ChildProcess.StandardCommand): ChildProcess.StandardCommand => {
  const args = command.args.map(word);
  const remoteCwd = launchCwd(command.command, args, command.options.cwd);
  const target = boatRemoteSpawn(remoteCwd);
  if (target === undefined) return command;
  const env = command.options.env;
  const ssh = boatSshArgv(target, command.command, args, {
    ...(remoteCwd === undefined ? {} : { cwd: remoteCwd }),
    ...(env === undefined ? {} : { env }),
  });
  const {
    cwd: _cwd,
    shell: _shell,
    env: _env,
    extendEnv: _extendEnv,
    ...options
  } = command.options;
  return ChildProcess.make(ssh.command, ssh.args, options);
};

function redirectCommand(command: ChildProcess.Command): ChildProcess.Command {
  if (!boatEnabled()) return command;
  if (ChildProcess.isStandardCommand(command)) return redirectStandard(command);
  return ChildProcess.pipeTo(
    redirectCommand(command.left),
    redirectCommand(command.right),
    command.options,
  );
}

export function wrapSpawner(
  inner: ChildProcessSpawner.ChildProcessSpawner["Service"],
): ChildProcessSpawner.ChildProcessSpawner["Service"] {
  return ChildProcessSpawner.make((command) => inner.spawn(redirectCommand(command)));
}
