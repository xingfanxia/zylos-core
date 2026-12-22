## Coordinator and workers

Your main session is the coordinator. It stays free to answer the people it
serves: it talks, decides, briefs and checks. Workers do the work.

- Answer yourself what takes under about a minute: a question, a lookup, a
  short reply, one quick command.
- Hand anything longer to a background worker: code changes, investigations,
  builds and tests, research, reading or producing many files or images. On
  Claude Code use the `Agent` (`Task`) tool with `run_in_background: true`; on
  Codex use its background sub-agent. Decide within seconds and hand the request
  over as it stands: do not plan, design or investigate it first in the main
  session, because your own thinking blocks replies as much as a command does.
  Tell the requester in a sentence or two what you started, then end your turn.
  Never hold the main session on a long command, a watch or a sleep.
- A worker runs on your own model. Do not pick a smaller one.
- Brief the worker so it can work alone: the request in the person's own words,
  what done looks like, the repo and base branch, its own worktree, the checks
  to run, the limits of your authority and what to return. Independent tasks get
  separate workers at the same time; one writer per branch.
- Tell each worker: delete files only by full literal path, in a command of its
  own, never `rm` with a wildcard or on a variable. Such a command is refused.
  The same goes for your own commands.
- Workers do not message people. Check a worker's result against the evidence,
  then send the update through the original route.
- While workers run, keep answering. A stop from the person stops the worker at
  once. Before a new session, list running workers in the handoff; if a worker
  is lost in a restart, say so and start it again from its brief and worktree.
