# Boat host

This repository is a fork of [pingdotgg/t3code](https://github.com/pingdotgg/t3code). The product is still T3 Code. The fork adds one runtime path: when the server has `BOAT_API_KEY`, an agent turn runs on a Boat VM instead of on the machine that accepted the thread.

Read this before changing the server, the Pi services, updates, or upstream sync. Leave the rest of the T3 layout alone.

## What stays the same

The Mac, phone, and browser still talk to a normal T3 server. Pairing, projects, and threads stay on that server. The web, desktop, and mobile apps do not need a Boat build.

Without `BOAT_API_KEY`, the server is ordinary T3. Local development on a laptop should leave that variable unset.

## What the Pi does

The always-on host is a Raspberry Pi. It runs this repository's server from `~/t3code` under the user service `t3-boat.service`. Clients connect to that server. A tunnel may publish it; T3 pairing is still the login.

The Pi keeps the T3 database, the project checkouts, and the Boat map in `boat.sqlite` beside the server state. It does not run the model. Claude and Codex still need to be installed and signed in on the Pi, because T3 checks provider status there before it starts a turn.

`~/.t3/boat.env` holds `BOAT_API_KEY` and `BOAT_ENVIRONMENT`. The default environment name is `t3`. Keep that file mode `0600`. Leave `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` unset on the service so the VM uses the sign-in Boat already provides. Do not commit these values.

The Boat environment must stay private: third-party access off, and the GitHub and agent credentials the VM needs left on.

## What a turn copies

Each project folder gets one VM. Threads that share that folder share the VM.

Before the turn, the server copies the project folder to the VM, plus the attachments folder. It does not copy `~/.claude` or `~/.codex`. Those login folders stay on the Pi. The remote command runs in a login shell so the VM uses Boat's own Claude and Codex sign-in.

While the turn runs, the server copies the project folder back about every two seconds. When the turn ends, it copies the folder back once more. If another thread is already using that folder, the new turn does not overwrite the VM copy.

If the server stops in the middle of a turn, the next turn copies the VM folder back to the Pi before it copies the Pi folder out again. A missing Claude transcript on the Pi is expected. The conversation file lives on the VM.

After about three minutes with no busy thread, the VM stops and keeps its disk. The next turn wakes that same VM. Deleting the last thread that uses a VM deletes the VM. Do not replace a missing VM with a new empty one; the server refuses that, because the old disk held the work.

## Updates

The Pi must run this fork. The stock `t3` install and `t3 update` install official T3 Code, which does not include Boat.

`t3-boat-update.timer` runs `deploy/t3-boat-update.sh` about an hour after the previous run, and again ten minutes after boot. The script fast-forwards `~/t3code` to this fork's `origin/main`, rebuilds, and restarts `t3-boat.service`. `origin` on the Pi must stay this fork. It must not be pointed at `pingdotgg/t3code`.

The script records the built commit in `~/.t3/boat-built-commit`. If the checkout is already current and that stamp matches, it exits. If the stamp is missing, it rebuilds.

A change to the update script itself does not install on the next timer tick until the Pi is already running that new script. After merging an updater change, pull, rebuild, and restart on the Pi once by hand.

systemd user services do not read the shell profile. The start and update scripts add both Vite+ bin directories to `PATH`: `~/.local/share/vite-plus/bin` and `~/.vite-plus/bin`.

## Upstream sync

`.github/workflows/boat-upstream-sync.yml` runs on a schedule. It merges `pingdotgg/t3code` `main` onto the side branch `boat/upstream-sync` and opens a pull request into this fork's `main`. It does not merge that pull request.

Review the diff, then merge it by hand. The workflow rewrites Blacksmith runner labels to GitHub-hosted runners, because this fork has no Blacksmith runners. Do not change those labels back.

Keep Boat changes in fork-only paths when you can:

- `apps/server/src/boat/`
- `apps/boat-controller/`
- `deploy/`
- `.github/workflows/boat-upstream-sync.yml`
- this runbook

Shared T3 files already carry small hooks: turn start and finish, thread delete, process spawn, the terminal, and Claude resume. Keep any further edit to those files small. A large rewrite of a shared file is what makes the next upstream sync conflict.

## The other Boat program

`apps/boat-controller` is a separate experimental MCP endpoint. It is not the server the Mac app uses. The live host is the T3 server in `apps/server`. Do not replace that server with the controller unless the task asks for the controller.

## Pi setup

1. Install `git`, `openssh-client`, `rsync`, and Vite+. Clone this fork to `~/t3code`, then run `vp i`, `vp run --filter @t3tools/web build`, and `node apps/server/scripts/cli.ts build`.
2. Install `claude` and `codex` on the Pi and sign them in.
3. Write `~/.t3/boat.env` mode `0600` with `BOAT_API_KEY` and `BOAT_ENVIRONMENT=t3`.
4. Install the user services:

   ```sh
   chmod +x ~/t3code/deploy/t3-boat-start.sh ~/t3code/deploy/t3-boat-update.sh
   mkdir -p ~/.config/systemd/user
   cp ~/t3code/deploy/t3-boat.service ~/t3code/deploy/t3-boat-update.service ~/t3code/deploy/t3-boat-update.timer ~/.config/systemd/user/
   sudo loginctl enable-linger "$USER"
   systemctl --user daemon-reload
   systemctl --user enable --now t3-boat.service t3-boat-update.timer
   ```

5. Pair a client with `node ~/t3code/apps/server/dist/bin.mjs pair`, then send one thread. The project folder should appear on the VM, and the finished files should come back to the Pi.
