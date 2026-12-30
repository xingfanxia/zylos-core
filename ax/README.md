# Our additions to stock Zylos

The branch `ax/v<version>` is the upstream release tag plus this directory.
No upstream file is changed, so an upgrade is the upstream one:

```sh
zylos upgrade --self --version <x>     # stock release
node ~/zylos/ax/install.mjs            # put our settings back if needed
```

To move the branch to a new release: `git switch -c ax/v<new> v<new>`, then
cherry-pick the commits of the previous branch. One commit is one feature.
Read the release notes for changes to restarts, `zylos runtime`, `run_endings`,
launch environments and defaults: `failover/` and `install.mjs` depend on them.

Claude Code no longer updates itself inside sessions (Core 1.3.3 sets
`DISABLE_AUTOUPDATER=1`). Each Unix user needs `claude update` from a timer.

| Part | Why it exists | Can go when |
|---|---|---|
| `install.mjs` | Applies the settings below. Repeatable. | |
| `hooks/deny-permission-prompt.mjs` | Core presses Enter on permission prompts, and leaves worker prompts open. Ours refuses both at once, so no menu can freeze a session. | Core can refuse prompts |
| `instructions/coordinator-workers.md` | The main session answers people; background workers do the long work, on the same model. | |
| `failover/` | Moves the install to the next account when the present one is out of quota or logged out, after one real test request, and moves back later. Installed when `.zylos/runtime-profiles.json` exists. Set `AX_CODEX_BIN` and `CLAUDE_BIN` to the native CLIs when wrappers are first on PATH. | Core has several accounts per runtime |
| `failover/codex/overload.mjs` | Continues a Codex turn that ended because the model was overloaded. Runs in the same service. | Core resumes such turns for Codex |
| `gateway/` | Lets several private installs share one Feishu bot. PPM only. | Core or Feishu offers this |
| `ppm-split/` | One-time move of the shared PPM install into one install per person. | The move is done and settled |

Fork branches before 1.2.1 (`deploy/*-v096*` and older) changed core itself.
They are kept as history and for rollback only.
