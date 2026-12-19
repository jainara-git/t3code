// oxlint-disable effecttsgo/node-builtin-import -- SSH key files and rsync run through Node fs and child_process.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { BoatSshAccess } from "./client.ts";

export interface BoatCommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type BoatCommandRunner = (
  command: string,
  args: readonly string[],
) => Promise<BoatCommandResult>;

export interface BoatSshSession {
  readonly access: BoatSshAccess;
  readonly identityFile: string;
  readonly knownHostsFile: string;
  readonly sandboxId: string;
}

const KEY_NAME = "boat_ed25519";

export function boatKeyPaths(stateDir: string) {
  const privateKey = NodePath.join(stateDir, KEY_NAME);
  return { privateKey, publicKey: `${privateKey}.pub` };
}

export function defaultBoatRunner(
  command: string,
  args: readonly string[],
): Promise<BoatCommandResult> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function runChecked(
  run: BoatCommandRunner,
  command: string,
  args: readonly string[],
  failure: string,
) {
  const result = await run(command, args);
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim();
    throw new Error(detail ? `${failure}: ${detail}` : failure);
  }
  return result;
}

function hostKeyFromScan(stdout: string) {
  const keys: string[] = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length >= 3 && parts[1] && parts[2]) keys.push(`${parts[1]} ${parts[2]}`);
  }
  return keys.find((key) => key.startsWith("ssh-ed25519 ")) ?? keys[0];
}

export async function scanHostKey(
  run: BoatCommandRunner,
  host: string,
  port: number,
): Promise<string> {
  const result = await runChecked(
    run,
    "ssh-keyscan",
    ["-p", String(port), "-T", "5", host],
    "Could not scan the Boat SSH host key",
  );
  const hostKey = hostKeyFromScan(result.stdout);
  if (!hostKey) throw new Error("ssh-keyscan returned no Boat host key");
  return hostKey;
}

export async function ensureBoatKey(stateDir: string, run: BoatCommandRunner) {
  NodeFS.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const paths = boatKeyPaths(stateDir);
  if (!NodeFS.existsSync(paths.privateKey) || !NodeFS.existsSync(paths.publicKey)) {
    await runChecked(
      run,
      "ssh-keygen",
      ["-t", "ed25519", "-f", paths.privateKey, "-N", "", "-C", "t3-boat", "-q"],
      "Could not generate the Boat SSH key",
    );
  }
  NodeFS.chmodSync(paths.privateKey, 0o600);
  const publicKey = NodeFS.readFileSync(paths.publicKey, "utf8").trim();
  if (!publicKey) throw new Error("Boat SSH public key is empty");
  return { ...paths, publicKey };
}

function shellQuote(value: string) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function sshArgs(session: BoatSshSession) {
  return [
    "-i",
    session.identityFile,
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    `UserKnownHostsFile=${session.knownHostsFile}`,
    "-o",
    `HostKeyAlias=${session.sandboxId}`,
    "-p",
    String(session.access.port),
    `${session.access.sshUser}@${session.access.host}`,
  ];
}

export function writeKnownHosts(stateDir: string, sandboxId: string, hostKey: string) {
  const directory = NodePath.join(stateDir, "boat-known-hosts");
  NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const knownHostsFile = NodePath.join(directory, sandboxId);
  NodeFS.writeFileSync(knownHostsFile, `${sandboxId} ${hostKey}\n`, { mode: 0o600 });
  return knownHostsFile;
}

function rsyncRemote(session: BoatSshSession, remotePath: string) {
  return `${session.access.sshUser}@${session.access.host}:${remotePath}`;
}

function rsyncSsh(session: BoatSshSession) {
  return ["ssh", ...sshArgs(session)].map(shellQuote).join(" ");
}

async function remotePathKind(run: BoatCommandRunner, session: BoatSshSession, remotePath: string) {
  const result = await run("ssh", [
    ...sshArgs(session),
    "--",
    `if sudo test -d ${shellQuote(remotePath)}; then echo dir; elif sudo test -e ${shellQuote(remotePath)}; then echo file; else echo missing; fi`,
  ]);
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim();
    throw new Error(
      detail ? `Could not inspect the Boat path: ${detail}` : "Could not inspect the Boat path",
    );
  }
  return result.stdout.trim();
}

export async function syncPathToSandbox(
  run: BoatCommandRunner,
  session: BoatSshSession,
  localPath: string,
  options?: { readonly replace?: boolean },
) {
  const stat = NodeFS.statSync(localPath);
  await runChecked(
    run,
    "ssh",
    [
      ...sshArgs(session),
      "--",
      stat.isDirectory()
        ? `sudo mkdir -p -- ${shellQuote(localPath)}`
        : `sudo mkdir -p -- ${shellQuote(NodePath.dirname(localPath))}`,
    ],
    `Could not create ${localPath} on the Boat sandbox`,
  );
  const source = stat.isDirectory() ? `${localPath}/` : localPath;
  const destination = stat.isDirectory()
    ? `${rsyncRemote(session, localPath)}/`
    : rsyncRemote(session, localPath);
  const replace = options?.replace !== false;
  await runChecked(
    run,
    "rsync",
    [
      "-az",
      ...(replace ? ["--delete"] : []),
      "--rsync-path",
      "sudo rsync",
      "-e",
      rsyncSsh(session),
      source,
      destination,
    ],
    `Could not sync ${localPath} to the Boat sandbox`,
  );
}

function boatTunnelArgv(session: BoatSshSession, port: number) {
  return [
    ...sshArgs(session),
    "-N",
    "-o",
    "ExitOnForwardFailure=yes",
    "-R",
    `127.0.0.1:${port}:127.0.0.1:${port}`,
  ];
}

export function startBoatTunnel(session: BoatSshSession, port: number) {
  const child = NodeChildProcess.spawn("ssh", boatTunnelArgv(session, port), {
    stdio: "ignore",
  });
  return {
    stop() {
      child.kill("SIGTERM");
    },
  };
}

export async function syncPathFromSandbox(
  run: BoatCommandRunner,
  session: BoatSshSession,
  localPath: string,
) {
  NodeFS.mkdirSync(localPath, { recursive: true });
  const kind = await remotePathKind(run, session, localPath);
  if (kind === "missing") throw new Error(`Boat sandbox is missing ${localPath}`);
  const source =
    kind === "dir" ? `${rsyncRemote(session, localPath)}/` : rsyncRemote(session, localPath);
  const destination = kind === "dir" ? `${localPath}/` : localPath;
  await runChecked(
    run,
    "rsync",
    ["-az", "--delete", "--rsync-path", "sudo rsync", "-e", rsyncSsh(session), source, destination],
    `Could not sync ${localPath} from the Boat sandbox`,
  );
}
