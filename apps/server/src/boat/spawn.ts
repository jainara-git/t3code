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

const remoteCommandName = (command: string) =>
  command.startsWith("/") ? pathBasename(command) : command;

export type BoatRemoteSpawn = NonNullable<ReturnType<typeof remoteSpawnTarget>>;

export function boatRemoteSpawn(cwd: string | undefined): BoatRemoteSpawn | undefined {
  if (!boatEnabled() || cwd === undefined || cwd.length === 0) return undefined;
  return remoteSpawnTarget(cwd);
}

export function boatSshArgv(
  target: BoatRemoteSpawn,
  command: string,
  args: ReadonlyArray<string>,
  options?: { readonly tty?: boolean },
): { readonly command: string; readonly args: Array<string> } {
  const remote = `cd -- ${posixQuote(target.remoteCwd)} && exec ${[
    remoteCommandName(command),
    ...args,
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
      `bash -lc ${posixQuote(remote)}`,
    ],
  };
}

export function redirectNativeSpawn(
  command: string,
  args: ReadonlyArray<string>,
  cwd: string | undefined,
): {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
  readonly redirected: boolean;
} {
  const target = boatRemoteSpawn(cwd);
  if (target === undefined) return { command, args, cwd, redirected: false };
  const ssh = boatSshArgv(target, command, args);
  return { command: ssh.command, args: ssh.args, cwd: undefined, redirected: true };
}

const redirectStandard = (command: ChildProcess.StandardCommand): ChildProcess.StandardCommand => {
  const target = boatRemoteSpawn(command.options.cwd);
  if (target === undefined) return command;
  const ssh = boatSshArgv(target, command.command, command.args.map(word));
  const {
    cwd: _cwd,
    shell: _shell,
    env: _env,
    extendEnv: _extendEnv,
    ...options
  } = command.options;
  return ChildProcess.make(ssh.command, ssh.args, options);
};

export function redirectCommand(command: ChildProcess.Command): ChildProcess.Command {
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
