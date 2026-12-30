#!/usr/bin/env node
// Apply our settings to a stock Zylos 1.3.x install. Safe to run again, and
// meant to be run after every `zylos upgrade --self`.
//   node install.mjs [--dry-run]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SOURCE = path.dirname(fileURLToPath(import.meta.url));
export const WORKER_MODEL = 'claude-opus-5-6[1m]';
const RULE_HEADING = '## Coordinator and workers';

export function applySettings(settings, { hookFile }) {
  const next = structuredClone(settings);
  next.effortLevel ??= 'high'; // without it Claude Code starts at medium
  next.env = { ...next.env, CLAUDE_CODE_SUBAGENT_MODEL: WORKER_MODEL, CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' };
  next.hooks ??= {};
  const groups = next.hooks.PermissionRequest ??= [];
  const present = groups.some(g => g.hooks?.some(h => h.command?.includes('deny-permission-prompt.mjs')));
  if (!present) groups.push({ hooks: [{ type: 'command', command: `node ${hookFile}`, timeout: 10 }] });
  return next;
}

// Core's own hook would press Enter on a prompt; ours refuses it instead.
// Core moved nightly dreaming from 02:00 to 08:00 in 1.3.2. Our memory backups run
// after 02:00 and would miss a day, so keep the old hour unless one is set.
export const applyConfig = config => ({ memory_dream_hour: 2, ...config, auto_approve_permission: false });

// Replace the section if it is there, up to the next heading of its level.
export function applyRule(text, rule) {
  const lines = text.split('\n');
  const start = lines.findIndex(line => line.trim() === RULE_HEADING);
  if (start < 0) return `${text.trimEnd()}\n\n${rule.trim()}\n`;
  let end = lines.findIndex((line, i) => i > start && /^##? /.test(line));
  if (end < 0) end = lines.length;
  const after = lines.slice(end).join('\n').trimEnd();
  return `${lines.slice(0, start).join('\n').trimEnd()}\n\n${rule.trim()}\n${after ? `\n${after}\n` : ''}`;
}

// tmux's 80x24 default hides most of a dialog or long prompt from Core's screen checks.
export function applyTmux(text) {
  return /^\s*set(-option)?\s+-g\s+default-size\s/m.test(text) ? text : `${text.trimEnd()}\nset -g default-size 200x60\n`.trimStart();
}

const read = (file, fallback) => { try { return fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return fallback; throw error; } };

export function install({ root = process.env.ZYLOS_DIR || path.join(os.homedir(), 'zylos'), home = os.homedir(), dryRun = false, log = console.log } = {}) {
  const target = path.join(root, 'ax');
  const json = text => JSON.stringify(text, null, 2) + '\n';
  const edits = [
    [path.join(root, '.claude/settings.json'), '{}', text => json(applySettings(JSON.parse(text), { hookFile: path.join(target, 'hooks/deny-permission-prompt.mjs') }))],
    [path.join(root, '.zylos/config.json'), '{}', text => json(applyConfig(JSON.parse(text)))],
    [path.join(root, 'memory/ZYLOS.md'), '', text => applyRule(text, fs.readFileSync(path.join(SOURCE, 'instructions/coordinator-workers.md'), 'utf8'))],
    [path.join(home, '.tmux.conf'), '', applyTmux],
  ].map(([file, fallback, edit]) => { const before = read(file, fallback); return { file, before, after: edit(before) }; });
  const changed = edits.filter(e => e.before !== e.after);
  if (!dryRun) {
    if (fs.realpathSync(SOURCE) !== path.resolve(target)) {
      fs.cpSync(SOURCE, target, { recursive: true, filter: file => !['test', '__tests__'].includes(path.basename(file)) });
    }
    for (const { file, after } of changed) {
      const mode = fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o600;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporary = `${file}.ax-${process.pid}`;
      fs.writeFileSync(temporary, after, { mode });
      fs.renameSync(temporary, file);
    }
  }
  if (!dryRun && fs.existsSync(path.join(root, '.zylos/runtime-profiles.json'))) {
    execFileSync(process.execPath, [path.join(target, 'failover/install.mjs')], { env: { ...process.env, HOME: home, ZYLOS_DIR: root }, stdio: 'inherit' });
    log('account failover installed; apply with: pm2 startOrRestart <root>/pm2/ecosystem.config.cjs --update-env && pm2 save');
  }
  for (const { file } of changed) log(`${dryRun ? 'would update' : 'updated'} ${file}`);
  if (!changed.length) log('settings already applied');
  return changed.map(e => e.file);
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  install({ dryRun: process.argv.includes('--dry-run') });
}
