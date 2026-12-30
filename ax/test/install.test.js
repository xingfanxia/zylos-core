import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyRule, applyTmux, install } from '../install.mjs';

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ax-install-'));
  const root = path.join(home, 'zylos');
  for (const dir of ['.claude', '.zylos', 'memory']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  const core = { hooks: [{ type: 'command', command: 'node hook-auth-prompt.js' }] };
  fs.writeFileSync(path.join(root, '.claude/settings.json'), JSON.stringify({ model: 'm', env: { A: '1' }, hooks: { PermissionRequest: [core] } }), { mode: 0o600 });
  fs.writeFileSync(path.join(root, '.zylos/config.json'), JSON.stringify({ runtime: 'claude', session_mode: 'multi' }));
  fs.writeFileSync(path.join(root, 'memory/ZYLOS.md'), '# Me\n\n## Style\n\nShort.\n');
  return { home, root };
}

test('install keeps existing settings, adds ours, and a second run changes nothing', () => {
  const { home, root } = fixture();
  assert.equal(install({ root, home, log() {} }).length, 4);
  const settings = JSON.parse(fs.readFileSync(path.join(root, '.claude/settings.json')));
  assert.equal(settings.model, 'm');
  assert.equal(settings.env.A, '1');
  assert.equal(settings.env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE, '1');
  assert.equal(settings.hooks.PermissionRequest.length, 2);
  assert.equal(fs.statSync(path.join(root, '.claude/settings.json')).mode & 0o777, 0o600);
  const config = JSON.parse(fs.readFileSync(path.join(root, '.zylos/config.json')));
  assert.deepEqual(config, { memory_dream_hour: 2, runtime: 'claude', session_mode: 'multi', auto_approve_permission: false });
  assert.match(fs.readFileSync(path.join(root, 'memory/ZYLOS.md'), 'utf8'), /## Style\n\nShort\.\n\n## Coordinator and workers/);
  assert.deepEqual(install({ root, home, log() {} }), []);
});

test('an older rule is replaced and the sections around it stay', () => {
  const text = '# Me\n\n## Coordinator and workers\n\nold\n\n### detail\n\nold\n\n## Style\n\nShort.\n';
  assert.equal(applyRule(text, '## Coordinator and workers\n\nnew\n'), '# Me\n\n## Coordinator and workers\n\nnew\n\n## Style\n\nShort.\n');
});

test('an existing tmux size is respected', () => {
  assert.equal(applyTmux('set -g default-size 180x50\n'), 'set -g default-size 180x50\n');
  assert.equal(applyTmux(''), 'set -g default-size 200x60\n');
});

test('the installed hook denies whatever it is given', () => {
  const { home, root } = fixture();
  install({ root, home, log() {} });
  const out = execFileSync('node', [path.join(root, 'ax/hooks/deny-permission-prompt.mjs')], { input: '{"tool_name":"Bash"}', encoding: 'utf8' });
  assert.equal(JSON.parse(out).hookSpecificOutput.decision.behavior, 'deny');
});
