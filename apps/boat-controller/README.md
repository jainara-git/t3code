# Boat thread controller (experimental)

This is a separate, single-owner MCP endpoint. One configured Boat environment represents one
project. Each `t3_thread_launch` runs on a private `small` sandbox. Follow-ups reuse its disk.
Nothing changes for normal T3 clients: the controller is not a T3 WebSocket server or an OAuth
replacement, and local composer launches still run on the selected T3 host.

## Run

1. Prepare a [Boat environment](https://docs.boat.dev/environments/access) with a clean checkout,
   the T3 CLI, and an authenticated provider configured as the project's default. Use a separate
   T3 home on each guest. Never include the controller database, management keys, or personal T3
   state in a guest image. Commands start as soon as Boat reports the machine ready, including
   while a setup script is still running, so T3 has to already be running in the image. Check
   `t3 thread list --json` in the project on a fresh and resumed VM.
2. On an always-on host, use the repository's Node version and run `vp i` at the root. Supply
   `BOAT_API_KEY` and an independent random `BOAT_MCP_TOKEN` (at least 32 characters) through the
   service's secret store. Use a dedicated Boat account or environment-scoped key with a spending
   limit. The endpoint's bearer can spend compute and run the configured agent.
3. Set `BOAT_ENVIRONMENT` to that environment's name and `BOAT_STATE_DB` to an absolute SQLite
   path in a private directory. Start one instance:

   ```sh
   umask 077
   node apps/boat-controller/src/main.ts
   ```

4. Connect a Streamable HTTP MCP client to `http://127.0.0.1:3774/mcp` with
   `Authorization: Bearer <BOAT_MCP_TOKEN>`. This endpoint is for one trusted operator. It does
   not implement per-user grants. T3 pairing authenticates clients of a T3 server; it does not
   authenticate this controller.

## Raspberry Pi

Run the controller on the Pi and publish it with a Cloudflare tunnel. The tunnel is only the
pipe. The bearer above is the authentication. Leave Cloudflare Access off.

The process keeps listening on `127.0.0.1`. `cloudflared` on the same Pi is the only client that
should connect, and it must present `BOAT_PUBLIC_HOST` as the request host.

1. Install Node 24 and `cloudflared`. Clone this repo, run `vp i`, and create
   `/etc/boat-controller.env` mode `0600` with `BOAT_API_KEY`, `BOAT_MCP_TOKEN`,
   `BOAT_ENVIRONMENT`, `BOAT_STATE_DB=/var/lib/boat-controller/state.sqlite`, and
   `BOAT_PUBLIC_HOST` (the tunnel hostname, no scheme and no port).
2. Create a `boat` user that owns `/var/lib/boat-controller`. Install
   `deploy/boat-controller.service` and point its paths at this checkout. Start that unit.
3. Point the tunnel at `http://127.0.0.1:3774` for that hostname. A named tunnel ingress:

   ```yaml
   ingress:
     - hostname: threads.example.com
       service: http://127.0.0.1:3774
     - service: http_status:404
   ```

4. Point the MCP client at `https://threads.example.com/mcp` with the same bearer. A client that
   sends `Origin` must use `https://threads.example.com`.

## Exercise a thread

- Call `t3_project_list`, then `t3_thread_launch` with `projectId`, `title`, `message` and a
  unique `clientRequestId`. Use the same request ID and arguments if the reply is lost.
- Use `t3_thread_list`, `t3_thread_read` and `t3_thread_wait` with the returned thread ID where
  needed. Sleeping reads return the most recent cached messages, not a full transcript backup.
- After the guest becomes idle, verify `archived` in Boat. Wait more than ten minutes to exercise
  a cold boot. Call `t3_thread_send` with `threadId`, `message` and a new `clientRequestId`.
  Verify that the same sandbox resumes and earlier files remain.
- When delivery is uncertain, inspect the guest before manually retrying under a different ID.
  Retrying automatically could run the same task twice.

## Operational limits

Keep the controller online. A Boat TTL is an emergency deadline, not an idle detector, and can
interrupt work during a controller outage. Do not rely on detached processes surviving a stop.
For background builds, hold a shared lock for the lifetime of the job:

```sh
flock -s /tmp/t3-boat-build.lock npm run build
```

Back up the private state database (including its conversation cache) and push important work.
Boat [retains stopped disks for at least 14 days](https://docs.boat.dev/snapshots); after expiry
the controller cannot recreate unpushed changes. Stopping is not deletion. Retire unwanted
sandboxes explicitly in Boat. Starts and resumes count against [plan limits](https://docs.boat.dev/pricing).

## Pi as a T3 host

The Pi is a normal T3 server. Boat runs in the background. The Mac uses the regular T3 app and
connects to the Pi the same way it connects to any other T3 host.

Run this repository's server. The stock `t3` install and `t3 update` install official T3 Code,
which does not include Boat.

1. Install `git`, `openssh-client`, `rsync`, and Vite+. Clone this repository to `~/t3code`,
   then run `vp i`, `vp run --filter @t3tools/web build`, and `node apps/server/scripts/cli.ts build`.
2. Install `claude` and `codex` on the Pi and sign them in. T3 checks provider status on the Pi
   even though the turn itself runs on the VM. The VM uses Boat's own Claude and Codex sign-in.
   The Pi login folders stay on the Pi.
3. Write `~/.t3/boat.env` mode `0600` with `BOAT_API_KEY` and `BOAT_ENVIRONMENT=t3`. Leave
   `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` unset so the VM uses the Boat subscriptions.
4. Keep the Boat environment `t3` private: Safe for third parties off, GitHub and agent
   credentials on.
5. Install the user services so the server starts at boot and updates from this fork:

   ```sh
   chmod +x ~/t3code/deploy/t3-boat-start.sh ~/t3code/deploy/t3-boat-update.sh
   mkdir -p ~/.config/systemd/user
   cp ~/t3code/deploy/t3-boat.service ~/t3code/deploy/t3-boat-update.service ~/t3code/deploy/t3-boat-update.timer ~/.config/systemd/user/
   sudo loginctl enable-linger "$USER"
   systemctl --user daemon-reload
   systemctl --user enable --now t3-boat.service t3-boat-update.timer
   ```

6. Pair the Mac app with `node ~/t3code/apps/server/dist/bin.mjs pair`, then send one thread.
   The folder should appear on the VM, and the finished files should come back to the Pi.

The update timer fast-forwards `~/t3code` to this fork's `main`, rebuilds, and restarts the
service. It does not install official T3 releases. Each thread's project folder is copied to its
VM and synced back. Idle VMs sleep. Deleting the thread deletes the VM.
