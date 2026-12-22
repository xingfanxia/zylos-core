# Our additions to stock Zylos

The branch `ax/v<version>` is the upstream release tag plus this directory.
No upstream file is changed, so an upgrade is the upstream one:

```sh
zylos upgrade --self --version <x>     # stock release
node ~/zylos/ax/install.mjs            # put our settings back if needed
```

To move the branch to a new release: `git switch -c ax/v<new> v<new>`, then
cherry-pick the commits of the previous branch. One commit is one feature.

| Part | Why it exists | Can go when |
|---|---|---|
| `install.mjs` | Applies the settings below. Repeatable. | |
| `hooks/deny-permission-prompt.mjs` | Core presses Enter on permission prompts, and leaves worker prompts open. Ours refuses both at once, so no menu can freeze a session. | Core can refuse prompts |
| `instructions/coordinator-workers.md` | The main session answers people; background workers do the long work, on the same model. | |

Fork branches before 1.2.1 (`deploy/*-v096*` and older) changed core itself.
They are kept as history and for rollback only.
