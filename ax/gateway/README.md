# PPM Feishu gateway

Run **one** copy of Feishu ax/v0.5.0 (tested against 2b798eb) in WebSocket
mode as the trusted operator. Apply `patches/feishu.patch` to that component
with `git apply`. Core stays stock. The component still controls DM/group
access, mentions, history, typing, downloads and outbound recording. Its
sender runs as an operator child. Keep its internal loopback port free.

## Host setup

- Use the same system Node 22.21+ binary for the gateway and C4. Install this
  directory at e.g. `/opt/ax/gateway`, readable by all target users, writable
  only by the operator or root. No additional npm dependencies. Install the
  real Feishu component with its usual dependencies separately.
- In the operator's `~/zylos/pm2/ecosystem.config.cjs`, run the real component's
  `src/index.js` once, with `AX_FEISHU_GATEWAY=/opt/ax/gateway/gateway.js`
  and a **separate** absolute `ZYLOS_DIR`, e.g. `/home/operator/feishu-service`.
  Give this root, its `gateway/` directory and PM2 logs private permissions
  (directories 0700, files 0600). Move the bot credentials into its `.env`
  only. Keep the existing `components/feishu/` data, permissions, pre-bound
  owner with open_id, policy and config under this root. Stop the old bot
  before switching. The operator and its admin processes share a trusted UID.
- Initialize each destination's C4 database first. Install just `feishu/`
  here as `<root>/.claude/skills/feishu/` in **every** C4 install, including
  admin and the old pilot broker. Run this channel on the host. Put one line
  `/run/ax-feishu/<install>/gateway.sock` in each install's
  `<root>/components/feishu/gateway`. No bot service or secrets in the shim.
  Keep each install's data private to its UID. The receiver writes mode 0600
  files as that UID under `<root>/components/feishu/media/inbox` (0700).
  Keep the media directory at its canonical path so Core accepts replies
  with `--attach`.
- Adapt `ax-feishu.conf` to the actual operator, install IDs and groups.
  Install it as `/etc/tmpfiles.d/ax-feishu.conf`, then run
  `systemd-tmpfiles --create /etc/tmpfiles.d/ax-feishu.conf` as root.
  This recreates the 0711 parent and 2710 socket directories at boot.
  Each group includes only that install's user and optionally the operator.
  The setgid bit supplies the socket group. The gateway verifies the GID
  and sets mode 0660. Keep admin and legacy groups operator-only.
- Existing operator sudo suffices. The only command needed as each other
  Unix user is the exact absolute Node binary plus the installed helper.
  Example sudoers entry (substitute the actual names and paths)

      operator ALL=(zylos-sean) NOPASSWD: /usr/bin/node /opt/ax/gateway/receive.js

  Keep sudo environment reset enabled and the helper path accessible to
  those users. The invocation uses `sudo -n -u USER -H --` with message data
  on stdin. The helper builds C4's argv in memory to keep text out of ps.

## Routing and pilot

Write `$ZYLOS_DIR/gateway/routes.json` in the service root. Sample IDs,
paths and numeric GIDs below are placeholders.

```json
{
  "installs": {
    "admin":  { "root": "/home/operator/zylos-new", "gid": 2100 },
    "sean":   { "root": "/home/zylos-sean/zylos", "user": "zylos-sean", "gid": 2101 },
    "pan":    { "root": "/home/zylos-pan/zylos", "user": "zylos-pan", "gid": 2102 },
    "legacy": { "root": "/home/operator/zylos", "gid": 2103 }
  },
  "chats": {
    "oc_owner": { "install": "admin", "grants": ["sean", "pan", "legacy"] },
    "oc_sean":  { "install": "sean", "grants": ["admin"] },
    "oc_pan":   { "install": "pan", "legacy": "pan", "grants": ["admin"] }
  }
}
```

Add group and Elaine the same way. Include dynamically discovered groups.
The old broker allowed isolated users their own chats, primary escalation
and replies to prior inbound chats. Primary senders could send directly.
Here each chat has one active install plus explicit send grants. List the
merged admin/scheduler on each broadcast destination, and list escalators
on the owner chat. Grants do not supply history. Use bare chat IDs for
proactive sends. Full replies and structured scheduled addresses must
match a stored inbound endpoint exactly, including Feishu message IDs.

After the final database split and before starting the agents, run this
as the operator against the trusted C4 snapshots and final route table

```sh
ZYLOS_DIR=/home/operator/feishu-service node /opt/ax/gateway/seed.js
```

The command reads only inbound Feishu endpoint metadata under each routed
install's UID. It checks the chat owner and legacy target instance, ignores
send grants and inserts completed receipts. Running it again is safe.
Addresses absent from inbound history still require a bare chat ID.

A chat's optional `legacy` value is its old `--target-instance`. While set,
the legacy receiver and socket serve it, with the old broker still enforcing
persona identity behind that socket. Media still goes to the named install's
Unix user. Avoid granting the shared legacy socket access to migrated chats
unless all callers admitted by the old broker should retain that access.

Unknown chats are held on disk with a log and one best-effort owner notice
per chat. Add the binding and restart the gateway to release them. Drain
a chat before adding/removing `legacy` and restarting. For rollback reverse
that change. Pending messages stay pinned to the original route. Restore
it to drain if it changed too soon. Check outstanding work without content

```sql
SELECT chat, target, count(*) FROM inbox WHERE raw IS NOT NULL AND failures<5 AND legacy_notified=0 GROUP BY chat, target;
SELECT id, chat, target FROM inbox WHERE failures>=5;
SELECT id, chat, target FROM inbox WHERE legacy_notified=1;
```

## Delivery boundaries

The service commits events in `gateway/inbox.db` before WebSocket ACK.
A per-target FIFO retries failures with backoff up to 60 seconds. A busy
or missing C4 database leaves the message queued. Once C4 owns a pending
row, its dispatcher and recovery policy take over. A separate SQLite lock
serializes target-side check and CLI execution. After ambiguous exits the
helper checks the original inbound endpoint in C4 before replay. Preserve
both databases during recovery. Pilot delivery first sends a v1 route
query to the target's `am.sock` to trigger recovery. An unreachable or
unhealthy monitor keeps the message queued. Only a positive recovery
decision proceeds to the old CLI, which rechecks health independently.
If that check fails and the CLI reports `action=delivered`, the user has
already been asked to resend. The gateway retains the original for inspection
with `legacy_notified=1`, skips replay and leaves the history cursor unchanged.
A suppressed or unconfirmed notice leaves the original queued.

Transport errors, busy databases and ambiguous results retry indefinitely.
After five message-specific failures with a responsive receiver, the
gateway keeps the original row and files, sends one best-effort alert to
the owner and continues the queue. To retry a retained message, stop the
gateway, correct the cause, check the target and C4 receipt, then reset
that row's `failures` to 0. Clear its `packet` to NULL if it needs to be
rebuilt from the raw event. Restart the gateway.

A file named `hold` in the state directory stops the hand-over: messages
are still taken in and prepared, and replies still go out. Remove it to
release them. A reply that is already being sent when the gateway stops has
an unknown result; only one that has not connected yet waits for the restart.
With the service stopped, one run with `AX_FEISHU_PREPARE=1` prepares the
messages that have no packet yet, without intake or hand-over, and exits.

Completed rows retain the message ID and endpoint for deduplication and
reply authorization. Keep this database private across restarts. The
gateway never automatically retries outbound sends. Inspect unknown
results before retrying. After a hard kill clear any orphaned `send-*`
stages only while the service and its senders are stopped. Retain pending
`in-*` directories. Host UID isolation, sudoers and real Feishu delivery
need a host rehearsal.

Run the local fake suite with `node --test ax/gateway/__tests__/gateway.test.js`.
