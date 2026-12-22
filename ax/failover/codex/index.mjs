import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { atomic, expand, json, sessions, windows } from '../files.mjs';

export function account({ home }, profile) {
  const dir = fs.realpathSync(expand(profile.codex_home, home));
  if (dir === home + '/.codex' || (fs.existsSync(home + '/.codex') &&
      dir === fs.realpathSync(home + '/.codex'))) throw Error();
  return dir;
}

export function credentials(dir, p) {
  const auth = json(dir + '/auth.json');
  const env = { CODEX_HOME: dir };
  if (p.provider_env_key) {
    if (p.provider_env_key !== 'AZURE_FOUNDRY_KEY') throw Error();
    env.AZURE_FOUNDRY_KEY = auth.OPENAI_API_KEY || auth.apiKey;
    if (!env.AZURE_FOUNDRY_KEY) throw Error();
  }
  return env;
}

export function flags(p) {
  if (p.model === 'gpt-reserve') throw Error();
  return [...(p.model ? ['-m', p.model] : []),
    ...(p.reasoning_effort ? ['-c', 'model_reasoning_effort=' + JSON.stringify(p.reasoning_effort)] : [])];
}

export function accountKey(ctx, p) {
  try {
    const id = json(account(ctx, p) + '/auth.json').tokens?.account_id;
    return id ? createHash('sha256').update(id).digest('hex').slice(0, 16) : null;
  } catch { return null; }
}
function stamp(dir) {
  const { ino, mtimeMs } = fs.statSync(dir + '/auth.json');
  return [ino, mtimeMs].join('/');
}
export function selected(ctx, p, version) {
  return fs.realpathSync(ctx.link) === account(ctx, p) && (accountKey(ctx, p) ?? stamp(ctx.link)) === version;
}
export function prepare(ctx, p, proof) {
  if (proof && (proof.dir !== account(ctx, p) || (accountKey(ctx, p) ?? stamp(proof.dir)) !== proof.version)) throw Error();
  // Stock API-key health reads only openai_base_url, even for named providers.
  if (p.provider_env_key) {
    const file = account(ctx, p) + '/config.toml', text = fs.readFileSync(file, 'utf8');
    const provider = text.match(/^model_provider\s*=\s*"([\w-]+)"/m)?.[1];
    const section = text.split('[model_providers.' + provider + ']')[1]?.split('[')[0];
    const url = section?.match(/^base_url\s*=\s*"([^"]+)"/m)?.[1]?.replace(/\/+$/, '');
    const current = text.match(/^\s*openai_base_url\s*=\s*"([^"]+)"\s*$/m)?.[1];
    if (!url || (current && current.replace(/\/+$/, '') !== url)) throw Error();
    if (!current) atomic(file, 'openai_base_url = ' + JSON.stringify(url) + '\n' + text);
  }
  const tmp = ctx.link + '.' + randomUUID();
  fs.symlinkSync(account(ctx, p), tmp);
  try { fs.renameSync(tmp, ctx.link); } finally { fs.rmSync(tmp, { force: true }); }
  return { HOME: ctx.shadow, AX_PROFILE_HOME: ctx.home };
}
export function prove(ctx, p) {
  const dir = account(ctx, p);
  const initial = accountKey(ctx, p);
  const output = ctx.run('codex', ['-a', 'never', 'exec', ...flags(p), '--sandbox', 'read-only',
    '--disable', 'hooks', '--disable', 'shell_tool', '--disable', 'multi_agent',
    '--ignore-rules', '-c', 'project_doc_max_bytes=0', '--skip-git-repo-check', '--json', 'Reply only OK'], credentials(dir, p));
  const events = output.trim().split('\n').map(line => JSON.parse(line));
  const id = events.find(e => e.type === 'thread.started')?.thread_id;
  if (!id || !events.some(e => e.type === 'turn.completed') ||
      !events.some(e => e.type === 'item.completed' && e.item?.type === 'agent_message' && e.item.text.trim() === 'OK')) throw Error();
  const sample = proofSample(dir, id);
  if (!sample?.model || sample.model === 'gpt-reserve' || accountKey(ctx, p) !== initial) throw Error();
  return { dir, version: initial ?? stamp(dir), quota: sample.quota };
}

// Codex 0.179 writes a plain name, or for an HTTP failure an object such as
// {"http_connection_failed":{"http_status_code":401}}.
export const refusal = info => typeof info === 'string' ? /^(unauthorized|usage_limit_exceeded|rate_limit_exceeded|\w+_spend_limit_exceeded)$/.test(info)
  : Object.values(info ?? {}).some(v => [401, 403, 429].includes(v?.http_status_code));

const cache = new Map();
function tail(file) {
  const stat = fs.statSync(file);
  const cached = cache.get(file);
  if (cached?.time === stat.mtimeMs && cached.size === stat.size) return cached;
  const buf = Buffer.alloc(Math.min(stat.size, 512 * 1024)), fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, buf, 0, buf.length, stat.size - buf.length); } finally { fs.closeSync(fd); }
  const sample = { time: stat.mtimeMs, size: stat.size };
  for (const line of buf.toString().split('\n')) {
    if (!/thread_settings_applied|turn_context|token_count|task_complete|task_started/.test(line)) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const { payload: data, type } = event, at = Date.parse(event.timestamp);
    const model = type === 'turn_context' ? data?.model :
      data?.type === 'thread_settings_applied' ? data.thread_settings?.model : null;
    if (model) Object.assign(sample, { model, modelAt: at });
    if (data?.type === 'task_started') sample.rejectedAt = 0;
    if (data?.type === 'task_complete') sample.rejectedAt = refusal(data.error?.codex_error_info) ? at : 0;
    if (data?.type === 'token_count' && data.rate_limits) Object.assign(sample, { quota: windows(data.rate_limits), at });
  }
  if (cache.size >= 256) cache.clear();
  cache.set(file, sample);
  return sample;
}

function proofSample(dir, id) {
  const root = dir + '/sessions';
  if (!fs.existsSync(root)) return;
  const days = (path, depth) => depth ? fs.readdirSync(path).filter(n => /^\d+$/.test(n))
    .sort().reverse().slice(0, 3).flatMap(n => days(path + '/' + n, depth - 1)) : [path];
  for (const day of days(root, 3).slice(0, 3)) for (const name of fs.readdirSync(day)) {
    if (name.startsWith('rollout-') && name.endsWith('-' + id + '.jsonl')) return tail(day + '/' + name);
  }
}

// Follow the same SessionStart link as Core. A late write to another run's
// transcript, including an exec proof, is not evidence for this account.
const transcripts = new Map();
export function transcript({ dir, name, runId, sessionId }) {
  const key = [dir, runId, sessionId].join('\0');
  if (transcripts.has(key)) return transcripts.get(key);
  const logs = fs.readdirSync(dir).filter(f => /^events(?:\.\d+)?\.jsonl$/.test(f)).sort().reverse();
  for (const log of logs) {
    for (const line of fs.readFileSync(dir + '/' + log, 'utf8').split('\n').reverse()) {
      if (!line.includes('"session_start"')) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (e.runtime !== 'codex' || e.event !== 'session_start' || e.session_group !== name ||
          e.run_id !== runId || e.session_id !== sessionId || !e.transcript_path) continue;
      const file = fs.realpathSync(e.transcript_path);
      if (transcripts.size >= 256) transcripts.clear();
      transcripts.set(key, file);
      return file;
    }
  }
}

export function observe(ctx, p, since) {
  const root = account(ctx, p) + '/sessions/', out = { quota: [], at: since };
  for (const session of sessions(ctx, since)) {
    try {
      const file = transcript(session);
      if (!file?.startsWith(root)) continue;
      const s = tail(file);
      if (s.modelAt >= since && s.model === 'gpt-reserve') out.reserve = true;
      if (s.at > out.at) Object.assign(out, { quota: s.quota, at: s.at });
    } catch { /* Other groups can still provide evidence. */ }
  }
  return out;
}

// Codex fires no hook for a turn that ends in an error. Its transcript has it.
export function refusedRuns(ctx, p, since) {
  const root = account(ctx, p) + '/sessions/', runs = [];
  for (const session of sessions(ctx, since)) {
    try {
      const file = transcript(session), at = file?.startsWith(root) ? tail(file).rejectedAt : 0;
      if (at > since) runs.push({ runId: session.runId, at });
    } catch { /* Other groups can still provide evidence. */ }
  }
  return runs;
}

export const rejected = (...args) => Math.max(0, ...refusedRuns(...args).map(r => r.at));
