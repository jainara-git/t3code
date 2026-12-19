import { describe, expect, it } from "vite-plus/test";

import { boatSshArgv, unwrapRemoteLaunch } from "./spawn.ts";

const target = {
  host: "203.0.113.10",
  port: 22,
  user: "user",
  keyPath: "/tmp/boat_ed25519",
  knownHostsFile: "/tmp/boat-known-hosts/bx_123",
  remoteCwd: "/home/pi/project",
};

describe("boat spawn", () => {
  it("unwraps the Claude watcher and the Pi agent scope", () => {
    const launch = unwrapRemoteLaunch(
      "/bin/sh",
      [
        "-c",
        "watch",
        "t3-claude",
        "/home/pi/project",
        "/bin/sh",
        "-c",
        "scope",
        "t3-agent",
        "/run/user/1000",
        "/usr/bin/systemd-run",
        "--",
        "/home/pi/.local/bin/claude",
        "--print",
      ],
      undefined,
    );
    expect(launch).toEqual({
      command: "claude",
      args: ["--print"],
      cwd: "/home/pi/project",
    });
  });

  it("runs the unwrapped provider in the thread folder over pinned SSH", () => {
    const ssh = boatSshArgv(target, "/home/pi/.local/bin/codex", ["app-server"], {
      cwd: "/home/pi/project/src",
    });
    const remote = ssh.args.at(-1) ?? "";
    expect(ssh.command).toBe("ssh");
    expect(ssh.args).toContain("StrictHostKeyChecking=yes");
    expect(ssh.args).toContain("UserKnownHostsFile=/tmp/boat-known-hosts/bx_123");
    expect(ssh.args).toContain("HostKeyAlias=bx_123");
    expect(remote).toContain("cd -- '/home/pi/project/src'");
    expect(remote).toContain("export CLAUDE_CONFIG_DIR=");
    expect(remote).toContain("CODEX_HOME=");
    expect(remote).toContain("exec 'codex' 'app-server'");
    expect(remote).not.toContain("/home/pi/.local/bin/codex");
    expect(remote).not.toContain("bash -lc");
  });

  it("keeps the Pi Claude and Codex homes on the VM", () => {
    const ssh = boatSshArgv(target, "claude", ["--print"], {
      cwd: "/home/pi/project",
      env: {
        CLAUDE_CONFIG_DIR: "/home/pi/.t3/claude",
        CODEX_HOME: "/home/pi/.t3/codex",
      },
    });
    const remote = ssh.args.at(-1) ?? "";
    expect(remote).toContain("CLAUDE_CONFIG_DIR='/home/pi/.t3/claude'");
    expect(remote).toContain("CODEX_HOME='/home/pi/.t3/codex'");
  });
});
