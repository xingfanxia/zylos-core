# Account failover for stock Zylos 1.3.3

Run one daemon per installation with Node 22.21+ and the installed Zylos, PM2,
tmux, Claude Code and Codex CLIs. No extra npm packages are needed.

## Install

Keep this directory at a stable absolute path. Start from a provisioned
`~/zylos` install with the existing `.zylos/runtime-profiles.json` and an
active account matching the configured runtime. For Claude, provision the
initial setup token through `zylos runtime claude --save-setup-token-stdin`.
Each Claude settings file supplies `env.CLAUDE_CODE_OAUTH_TOKEN`. Remove any
competing login overrides or relay before using direct subscriptions.

Use dedicated, provisioned Codex homes with file-backed auth, project trust
and normal session recording. Keep the interactive `~/.codex` separate.
Set `AX_CODEX_BIN` and `CLAUDE_BIN` to absolute native CLI paths when the
old profile wrappers are still on PATH. The installer records these paths
in the PM2 ecosystem. Remove legacy wrappers from the managed PATH otherwise.
Run as the installation user during cutover, before starting services.

```sh
node ax/failover/install.mjs
pm2 startOrRestart "${ZYLOS_DIR:-$HOME/zylos}/pm2/ecosystem.config.cjs" --update-env
pm2 save
```

The installer adds one entry to the installed stock ecosystem. Run it again
after an upgrade regenerates that file. It does not start services or contact
a provider. The daemon makes real, billable proof requests when switching.

## CL agents on a shared Unix account

Use the matching `<agent>-env` wrapper for installation, PM2 commands and
workers. It must supply that agent's HOME, ZYLOS_DIR, PM2_HOME and PATH,
including its `$HOME/.local/bin/tmux` wrapper with the agent's own `-L` label.
Run the installer with the absolute native Codex path in `AX_CODEX_BIN`.
Each agent needs its own ecosystem, C4 database and profile directory.
Retire the old CL `~/.codex` subscription alias before installing. Leave
Bohe's interactive home intact.

For detached workers the per-agent `codex` PATH shim can be as small as

```sh
#!/bin/sh
export AX_CODEX_BIN=/absolute/path/to/native/codex
exec /absolute/path/to/ax/failover/codex/launch.mjs "$@"
```

The shim must preserve stdin and the worker's `ZYLOS_WORKER_ID`. New
workers inherit the selected model, effort and resolved home. Existing
detached workers finish on the original account. Keep the worker runner's
`--disable hooks` option so workers stay separate from the C4 session.

## Codex overload recovery

The same daemon polls running Codex groups every 30 seconds. It also works
without a failover chain. In that case the installer only registers the
daemon and leaves the runtime settings alone.

Only a foreground turn ending in `server_overloaded` is eligible. Codex fires
no Stop hook for such a turn, so Zylos keeps showing the session as busy. The
linked transcript decides: the overload must be its last event. The daemon
rechecks the current run and session, that transcript and both queues before
submitting a target-bound C4 control. Runnable or
in-flight controls in that group take precedence. The next poll reads the
transcript again. The watcher never resends the original input.

C4 records a marker for the interrupted turn. A failed delivery or
`ORPHAN_EXPIRED` may retry with that marker after backoff from the failure,
provided no newer input or turn appeared. Pending, running, completed,
cancelled, deliberately expired and stale controls suppress retries.
Consecutive attempts wait 60, 120, 240, 480 and then 600 seconds. A
successful turn resets the delay.
Run one daemon per install and retire the old overload watcher at cutover.

## Selection and recovery

- Keep the existing profile format. The daemon reads the chain, percentages,
  dwell, auto-recovery, holds and plan exclusions on each poll. A hold prevents
  entry. An ineligible active tier also triggers departure. Hard failures and
  high usage take priority over recovery dwell. Rotation and publication use
  the same PID hard-link lock. No lock spans a proof or restart.
- Core confirms a rejected login only from wording that current Claude
  Code no longer prints, and Codex reports a refused turn through no hook at
  all. The daemon reads Claude's raw hook event and Codex's transcript itself,
  then proves the same account once. Only a failed proof counts as a hard
  failure. A refused Codex session cannot write its handoff, so only that
  run is stopped once another account has passed its proof. The group's new
  session is told to answer what is still open.
- Anthropic can hold an account until its owner verifies their identity (HTTP
  403, `verification_required`). Core records such a turn as `unknown`, so any
  `unknown` failure is checked with one proof. An answer of 401, 403 or 429
  counts against the account. A timeout, server fault or unreadable result is
  checked again after a minute, and counts after the third in a row. A held
  account is left at once and tried again every 30 minutes. As long as it stays
  in the chain, other Claude accounts are skipped: moving to one would be a way
  around the demand. A held backup closes only the Claude accounts behind it;
  the first account may still be used again. Take the held account out of the
  chain to use another one.
- The owner is told once per held account, and once when no account has been
  usable for two minutes. The message goes to Core's `alert_target`, or to
  Dashboard Origin if that is not set. `runtime_failover.notifications` may hold
  a `name`, for owners who receive alerts from several installs, and a
  `mention`, for channels where someone must be called.
- Known cooldowns and reset times survive restarts in `.zylos/ax-failover.json`.
  The earliest exhausted live window determines when to probe again. A
  threshold-only switch uses the windows that crossed the switch threshold.
  If no window explains a hard limit, use the earliest future health hint.
  `lastLimit` records the profile, source and deadline in epoch milliseconds.
  With no usable reset time, retry after five minutes and require a fresh
  response. Failed probes wait one minute. Codex proofs check their own
  recorded model and quota. Recovery also waits for all previously observed
  windows at or above `recover_threshold` to reset. Each partial update
  replaces only the windows it reports.
- Keep codex-rotation's credential writes and disable its old session reload
  command when this daemon takes over. The first poll records a 16-digit
  hexadecimal hash of `tokens.account_id`. A changed account on the active
  profile triggers stock `restart.js`. Refreshing credentials for that same
  account does not interrupt sessions. An inactive account change discards
  the old account's wait and usage before a fresh proof.
- A stable `.zylos/ax-home/.codex` link is the only link replaced. The installer
  assigns it to PM2 and exports it via `.env` and `.zylos/runtime-env.manifest`.
  Clean launches and hook trust use the manifest. PM2 auth reads process
  environment. The runtime switch command also gets a private HOME because
  Core's hook readiness check uses `os.homedir()`. The launcher resolves the
  link before exec, so old processes keep their own token refresh destination.
  The launcher injects Azure's key from that home's auth file. For a named
  Azure provider, setup mirrors its double-quoted TOML `base_url` into a
  missing root `openai_base_url` so Core checks the same provider's models API.
- A successful CLI exit does not publish the new profile. The daemon waits
  for fresh running IDs from `zylos status --json`, excluding runtime overrides.
  It wakes an empty Origin via C4. Same-runtime changes use the stock restart
  script. An uncertain restart gets 90 seconds for observation. Two failures
  temporarily skip that tier. A detected reserve model stops the monitor and
  dispatcher and ends managed tmux sessions until a tier passes proof.
- Core refuses `zylos runtime` while it upgrades (`.zylos/upgrade/active.json`)
  or while a whole restart is open (an `upgrade` row in
  `activity-monitor/restart-requests.json`), and refuses a whole restart while a
  single one is open. The daemon then waits, without a
  switch and without counting an attempt. During a restart it still stops Codex
  runs that were refused: they never look idle, and the restart would wait for
  them forever. A suspended install removes the restart rows itself, because
  its supervisor is stopped.
- Since 1.3.0 a whole restart leaves idle groups stopped until their next message
  and records that in `run_endings` (`continuation_pending=0`). Such a group does
  not hold up a switch. If every group was idle, Origin is woken once so that a
  session still proves the account.
- Live usage must match the group's current run and session IDs. Claude
  reports both on its status line. Codex links them to a transcript via
  SessionStart in current or rotated event logs. Only proof requests search
  the three newest dated directories by thread ID. Rollout tails are limited
  to 512 KiB per file. Reserve detection is polling-based. No
  guarantee is possible before the CLI records the model. Stock Core
  builds its own transient `env -i` launch arguments from runtime variables
  (`cli/lib/runtime/session-command.js`). Keep the Unix account isolated.
  The daemon never logs subprocess output or writes credentials to its journal.
  Core has no account-reset command. Health replacement preserves group
  cursors and notices but cannot serialize against a simultaneous Core write.

## Local fake tests

The stock runner discovers a fixed set of roots. Run it in a disposable
directory with a link to these tests. This keeps the checkout unchanged.

```sh
REPO="$PWD" ~/.agents/scripts/agent-space run zylos failover -- sh -c '
  cd "$AGENT_TEMP" &&
  ln -s "$REPO/ax/failover/__tests__" test &&
  node "$REPO/scripts/run-node-tests.js" test/*.test.js'
```
