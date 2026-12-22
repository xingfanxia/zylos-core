import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { json } from '../files.mjs';
import { refusal, transcript } from './index.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
const delays = [60, 120, 240, 480, 600];

// Scan backwards to the most recent success. Only terminal provider events
// count, never error text quoted by a user or a tool.
function interrupted(file, since, proved) {
  const fd = fs.openSync(file, 'r');
  let text;
  try {
    const { size } = fs.fstatSync(fd), bytes = Buffer.alloc(Math.min(size, 512 * 1024));
    if (fs.readSync(fd, bytes, 0, bytes.length, size - bytes.length) !== bytes.length) return;
    text = bytes.toString();
  } finally { fs.closeSync(fd); }
  if (!text.endsWith('\n')) return; // a newer event is still being written
  let latest;
  for (const line of text.split('\n').reverse()) {
    if (!/task_complete|task_started|user_message|response_item/.test(line)) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const { type, error, turn_id, role } = row.payload ?? {};
    if (!latest && row.type === 'response_item' && type === 'message' && role === 'user') return;
    if (row.type !== 'event_msg') continue;
    if (!latest && (type === 'task_started' || type === 'user_message')) return;
    if (type !== 'task_complete') continue;
    const at = Date.parse(row.timestamp);
    if (!(at >= since)) break;
    if (!latest) {
      // A refused turn continues here only when the account then passed its proof.
      if (error?.codex_error_info !== 'server_overloaded' && !(at === proved && refusal(error?.codex_error_info))) return;
      latest = { at, turn: turn_id || at, reset: since };
    } else if (!error?.codex_error_info) { latest.reset = at; break; }
  }
  return latest;
}

// Codex fires no Stop hook for a turn that ends in an error, so Zylos keeps
// showing "busy". The transcript in due() is what proves the turn has ended.
function live(data) {
  if (data.supervisorPaused || data.groupListError || !['single','multi'].includes(data.sessionMode) ||
      ![null, undefined, 'ok'].includes(data.runtimeHealth?.codex?.health)) return [];
  return [data.origin, ...data.groups].filter(row => row.runtime === 'codex' && row.presence === 'running'
    && row.runId && row.sessionId && row.status?.valid);
}

function retryable({ status, last_error }) {
  if (status === 'timeout') return last_error === 'ORPHAN_EXPIRED';
  return status === 'failed' && !['STALE_TARGET','SESSION_ENDED','MANUAL_EXPIRED','QUEUE_CANCELLED','ACK_DEADLINE_EXCEEDED'].includes(last_error);
}

function due(ctx, row, now) {
  const name = row.sessionGroup ?? 'origin', dir = ctx.monitor + '/session-groups/' + name;
  const { runId, sessionId, ts } = json(dir + '/current-session.json', {});
  if (runId !== row.runId || sessionId !== row.sessionId) return;
  const file = transcript({ name, dir, runId, sessionId });
  const failed = file && interrupted(file, ts, json(ctx.root + '/.zylos/ax-failover.json', {}).provedAt);
  if (!failed || now - failed.at < 60000) return;
  const prefix = '[ax-overload:' + digest([name, runId, sessionId]) + ':';
  const marker = prefix + digest(failed.turn) + ']';
  const db = new DatabaseSync(ctx.root + '/comm-bridge/c4.db', { readOnly: true });
  try {
    const prior = db.prepare('SELECT raw_content,created_at,updated_at,status,last_error FROM control_queue WHERE session_group=? AND raw_content LIKE ?')
      .all(name, prefix + '%');
    const matches = prior.filter(r => r.raw_content.startsWith(marker));
    if (matches.some(r => !retryable(r))) return;
    const since = Math.max(failed.at, ...matches.map(r => (r.updated_at ?? r.created_at) * 1000));
    const attempts = prior.filter(r => r.created_at * 1000 >= failed.reset).length;
    if (now - since >= 1000 * delays[Math.min(attempts, 4)]) return marker;
  } finally { db.close(); }
}

function pending(ctx, group, mode, seconds) {
  const db = new DatabaseSync(ctx.root + '/comm-bridge/c4.db', { readOnly: true });
  try {
    return db.prepare(`SELECT 1 FROM conversations c LEFT JOIN session_hosts h ON h.source_group=c.session_group
      WHERE c.direction='in' AND c.status IN ('pending','running')
      AND (?='single' OR coalesce(h.target_group,c.session_group)=?)
      UNION ALL SELECT 1 FROM control_queue WHERE session_group=? AND
        (status='running' OR (status='pending' AND (available_at IS NULL OR available_at<=?)
          AND (ack_deadline_at IS NULL OR ack_deadline_at>=?)))
      LIMIT 1`).get(mode, group, group, seconds, seconds);
  } finally { db.close(); }
}

export function resumeOverloads(ctx, command, now) {
  const status = () => command('zylos', ['status']);
  let sent = 0;
  for (const row of live(status())) {
    try {
      const marker = due(ctx, row, now());
      if (!marker) continue;
      const fresh = status(), group = row.sessionGroup ?? 'origin';
      const same = live(fresh).find(r => r.sessionGroup === row.sessionGroup && r.runId === row.runId && r.sessionId === row.sessionId);
      if (!same || due(ctx, same, now()) !== marker ||
          pending(ctx, group, fresh.sessionMode, Math.floor(now() / 1000))) continue;
      command(process.execPath, [ctx.root + '/.claude/skills/comm-bridge/scripts/c4-control.js', 'enqueue',
        '--group', group, '--target-run', row.runId, '--expected-runtime', 'codex', '--expected-session', row.sessionId,
        '--no-ack-suffix', '--content', marker + ' Continue the interrupted work and answer unanswered messages.']);
      sent++;
    } catch { /* A lost receipt is reconciled by its exact marker on the next poll. */ }
  }
  return sent;
}
