#!/usr/bin/env node
// Claude Code PermissionRequest hook. Nobody watches the agent's terminal, so a
// permission menu would freeze the session (it cost one persona ten hours on
// 2026-12-21). Refuse at once, for the main session and for workers, and say
// how to rewrite the command.
const response = {
  hookSpecificOutput: {
    hookEventName: 'PermissionRequest',
    decision: {
      behavior: 'deny',
      message: 'This command needs a confirmation that nobody can give here, so it was refused and did not run. '
        + 'Do not repeat it unchanged. To delete files, name each one by its full literal path '
        + '(no wildcard, no variable) in a command of its own.',
    },
  },
};

process.stdin.resume();
process.stdin.on('end', () => process.stdout.write(JSON.stringify(response)));
