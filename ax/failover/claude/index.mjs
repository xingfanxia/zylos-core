import fs from 'node:fs';
import { parseEnv } from 'node:util';
import { expand, json, sessions, windows } from '../files.mjs';

// Core only confirms a rejected login from wording that Claude Code no longer
// uses, so the raw hook event is the signal. The caller confirms it with a proof.
export function rejected({ monitor }) {
  const hook = json(monitor + '/runtime-health/claude.json', {}).hook?.lastHook;
  return hook?.event === 'stop_failure' && hook.error === 'authentication_failed' ? hook.observedAt : 0;
}

export function observe(ctx, profile, since) {
  let at = since, quota = [];
  for (const { dir, runId, sessionId } of sessions(ctx, since)) {
    const sample = json(dir + '/statusline.json', {});
    if (sample.zylos?.runId !== runId || sample.session_id !== sessionId) continue;
    if (sample.zylos?.capturedAt > at && sample.rate_limits) {
      at = sample.zylos.capturedAt;
      quota = windows(sample.rate_limits);
    }
  }
  return { quota };
}

const refuse = reason => { throw Object.assign(Error(), { reason }); };
const keys = ['ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','CLAUDE_CODE_OAUTH_TOKEN','ANTHROPIC_BASE_URL','CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'];

function tokenFor({ home, root }, p) {
  const settings = fs.readFileSync(root + '/.env', 'utf8');
  const base = parseEnv(settings).ANTHROPIC_BASE_URL;
  if (/^\s*(?:export\s+)?ANTHROPIC_BASE_URL\s*:/m.test(settings) ||
      (base && !/^https:\/\/api\.anthropic\.com\/?$/.test(base))) refuse('relay address in .env');
  const token = json(expand(p.claude_settings_file, home)).env?.CLAUDE_CODE_OAUTH_TOKEN;
  if (typeof token !== 'string' || !token || /\s/.test(token)) refuse('no usable token in the profile');
  // Claude reads settings.local.json from the project only, never from the home.
  // Same rule as Core's override warning, which would stop the switch halfway.
  for (const file of [home + '/.claude/settings.json', root + '/.claude/settings.json', root + '/.claude/settings.local.json']) {
    const env = json(file, {}).env ?? {};
    if (keys.some(k => Object.hasOwn(env, k) && String(env[k] ?? '') !== (k === 'CLAUDE_CODE_OAUTH_TOKEN' ? token : ''))) {
      refuse('login override in ' + file);
    }
  }
  return token;
}
export function prove(ctx, p) {
  const token = tokenFor(ctx, p);
  const reply = JSON.parse(ctx.run('claude', ['-p', 'Reply only OK', '--max-turns', '1',
    '--tools', '', '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence',
    '--output-format', 'json', ...(p.model ? ['--model', p.model] : [])], { CLAUDE_CODE_OAUTH_TOKEN: token }));
  if (reply.subtype !== 'success' || reply.is_error !== false || reply.result?.trim() !== 'OK') refuse('account did not answer the check');
  return { input: token + '\n', flags: ['--save-setup-token-stdin'] };
}
export function prepare(ctx, p, proof) {
  if (tokenFor(ctx, p) !== proof.input.trim()) throw Error();
  return {};
}
export function selected(ctx, p) {
  const env = parseEnv(fs.readFileSync(ctx.root + '/.env', 'utf8'));
  return !env.ANTHROPIC_AUTH_TOKEN && !env.ANTHROPIC_API_KEY && env.CLAUDE_CODE_OAUTH_TOKEN === tokenFor(ctx, p);
}
