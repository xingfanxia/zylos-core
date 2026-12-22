#!/usr/bin/env node
/**
 * Splits the shared PPM install (0.9.6 fork) into stock 1.2.1 installs.
 *
 *   ppm-split.js snapshot  <old-root> <new-snapshot-dir>
 *   ppm-split.js plan      <snapshot-dir>
 *   ppm-split.js import    <snapshot-dir> <persona> <new-root>
 *   ppm-split.js verify    <snapshot-dir> <persona>=<new-root> ...
 *   ppm-split.js inventory <old-root>
 *
 * Run as root (or as a user who may read every persona's files). Import hands
 * the files it wrote to the owner of <new-root>. The new root must be an
 * initialized, stopped, empty 1.2.1 install. A failed import says in which
 * phase it stopped and whether the fresh target must be recreated.
 * Output has counts, ids, names and paths, never message, memory or task text.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assignAll, openSnapshot } from './assign.js';
import { checkOwnership, checkTarget, expectedRows, lastMessageId, openTarget, ownSpills, startupReply, expectedStartupReply, summary, unfinished,
  writeRows } from './databases.js';
import { inventory } from './inventory.js';
import { assertFreshMemory, listFiles, writeMemory } from './memory.js';
import { spillPaths } from './spills.js';

export function snapshot(oldRoot, dir) {
  fs.mkdirSync(dir, { mode: 0o700 }); // must not exist yet
  for (const [from, to] of [['comm-bridge/c4.db', 'c4.db'], ['scheduler/scheduler.db', 'scheduler.db']]) {
    const db = new DatabaseSync(path.join(oldRoot, from), { readOnly: true });
    try { db.exec('PRAGMA busy_timeout=10000'); db.prepare('VACUUM INTO ?').run(path.join(dir, to)); }
    finally { db.close(); }
  }
  const copy = (from, to = from) => {
    if (!fs.existsSync(path.join(oldRoot, from))) return;
    fs.cpSync(path.join(oldRoot, from), path.join(dir, to), { recursive: true, preserveTimestamps: true, verbatimSymlinks: true,
      filter: file => path.basename(file) !== '.git' });
  };
  for (const item of ['instances.json', 'ZYLOS.md', 'memory']) copy(item);
  for (const entry of fs.readdirSync(path.join(oldRoot, 'instances'))) copy(`instances/${entry}/ZYLOS.md`);
  copy('comm-bridge/attachments', 'attachments');
  const feishu = path.join(oldRoot, 'components/feishu/config.json');
  const ownerOpenId = fs.existsSync(feishu) ? JSON.parse(fs.readFileSync(feishu, 'utf8')).owner?.open_id ?? null : null;
  fs.writeFileSync(path.join(dir, 'snapshot.json'), JSON.stringify({ ownerOpenId, takenAt: new Date().toISOString() }));
  return { snapshot: dir };
}

const tally = values => { const counts = {}; for (const value of values) counts[value] = (counts[value] ?? 0) + 1; return counts; };

/** Sum over personas plus withheld rows must equal the source, table by table. */
function crossCheck(snap, plan) {
  const totals = {};
  for (const [table, db] of [['conversations', snap.c4], ['checkpoints', snap.c4], ['tasks', snap.scheduler],
    ['task_history', snap.scheduler]]) {
    const source = db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
    const withheld = Object.values(plan.withheld[table] ?? {}).reduce((sum, n) => sum + n, 0);
    totals[table] = { source, personas: tally(plan[table].values()), withheld, ok: source === plan[table].size + withheld };
  }
  const chats = new Map();
  const endpoint = snap.c4.prepare('SELECT channel,endpoint_id FROM conversations WHERE id=?');
  for (const [id, persona] of plan.conversations) {
    const row = endpoint.get(id);
    if (row.channel !== 'feishu' || !row.endpoint_id) continue;
    const chat = row.endpoint_id.split('|')[0];
    chats.set(chat, (chats.get(chat) ?? new Set()).add(persona));
  }
  return { totals, chats_in_two_personas: [...chats].filter(([, set]) => set.size > 1).map(([chat]) => chat) };
}

export function planReport(dir) {
  const snap = openSnapshot(dir);
  try {
    const plan = assignAll(snap);
    return { ...crossCheck(snap, plan), withheld: plan.withheld, summaries_withheld: plan.summaries_withheld,
      unassigned_rows_went_to: plan.unassigned, tasks_reaching_others: plan.tasks_reaching_others, task_prompts_rerouted: plan.task_prompts_rerouted,
      startup_reply: Object.fromEntries(snap.owners.personas.map(id => [id, expectedStartupReply(snap, plan, id)])),
      unfinished: Object.fromEntries(snap.owners.personas.map(id => [id, unfinished(snap, plan, id)])) };
  } finally { snap.close(); }
}

function requirePersona(snap, persona) {
  if (!snap.owners.personas.includes(persona)) throw new Error(`Unknown persona ${persona}; use one of ${snap.owners.personas.join(', ')}`);
}

function giveToOwner(root) {
  if (process.getuid() !== 0) return;
  const { uid, gid } = fs.statSync(root);
  const visit = file => {
    fs.lchownSync(file, uid, gid);
    if (fs.lstatSync(file).isDirectory()) for (const name of fs.readdirSync(file)) visit(path.join(file, name));
  };
  for (const name of ['memory', 'comm-bridge', 'scheduler']) visit(path.join(root, name));
}

/** Copies this persona's long-message files; paths in its rows that are not its own are only reported. */
function copySpills(snap, plan, persona, targetRoot) {
  const own = ownSpills(plan, persona), missing = new Set(), unbound = new Set();
  const files = path.join(targetRoot, 'comm-bridge/attachments');
  for (const name of own) {
    fs.mkdirSync(path.join(files, name), { recursive: true, mode: 0o700 });
    fs.copyFileSync(path.join(snap.dir, 'attachments', name, 'message.txt'), path.join(files, name, 'message.txt'));
  }
  for (const { id, content } of snap.c4.prepare("SELECT id,content FROM conversations WHERE content LIKE '%/comm-bridge/attachments/%'").iterate()) {
    if (plan.conversations.get(id) !== persona) continue;
    for (const name of spillPaths(content)) {
      if (own.has(name)) continue;
      (fs.existsSync(path.join(snap.dir, 'attachments', name, 'message.txt')) ? unbound : missing).add(name);
    }
  }
  return { copied: own.size, missing: [...missing], unbound: [...unbound] };
}

export function importPersona(dir, persona, targetRoot) {
  targetRoot = path.resolve(targetRoot);
  const snap = openSnapshot(dir);
  let target, phase = 'checks';
  try {
    requirePersona(snap, persona);
    const plan = assignAll(snap);
    const busy = unfinished(snap, plan, persona);
    if (busy) throw new Error(`Drain ${persona} first, unfinished rows: ${JSON.stringify(busy)}`);
    target = openTarget(targetRoot, { empty: true });
    assertFreshMemory(targetRoot);
    phase = 'writing rows and files';
    target.c4.exec('BEGIN EXCLUSIVE'); target.scheduler.exec('BEGIN EXCLUSIVE');
    writeRows(target, expectedRows(snap, plan, persona, targetRoot), lastMessageId(snap));
    const longMessages = copySpills(snap, plan, persona, targetRoot);
    const memory = writeMemory(snap, persona, targetRoot);
    const problems = { ...checkTarget(target, expectedRows(snap, plan, persona, targetRoot)),
      ...checkOwnership(snap, persona, target, targetRoot) };
    if (Object.keys(problems).length) throw new Error(`Import check failed: ${JSON.stringify(problems)}`);
    phase = 'commit';
    target.c4.exec('COMMIT'); target.scheduler.exec('COMMIT');
    const report = { persona, ...summary(target), long_messages: longMessages, memory,
      startup_reply: startupReply(target),
      onboarding_pending: fs.existsSync(path.join(targetRoot, '.zylos/onboarding-pending')) };
    target.close(); target = null;
    phase = 'handing files to the owner';
    giveToOwner(targetRoot);
    return report;
  } catch (error) {
    throw new Error(`Import of ${persona} stopped during ${phase}: ${error.message}. ${phase === 'checks' ? 'This run wrote nothing.'
      : `${targetRoot} is incomplete: do not start or reuse it. Recreate the fresh target, then rerun the import.`}`, { cause: error });
  } finally { target?.close(); snap.close(); }
}

/**
 * Run before the new installs start: any later message counts as a difference.
 * It also fails while an imported message could still cause a start-up reply;
 * wait until startup_reply.start_after and run it again.
 */
export function verify(dir, targets) {
  const snap = openSnapshot(dir);
  try {
    const plan = assignAll(snap), personas = {};
    for (const [persona, root] of Object.entries(targets)) {
      requirePersona(snap, persona);
      const target = openTarget(root, { empty: false });
      try {
        const foreign = new Set();
        for (const { endpoint_id: endpoint } of target.c4.prepare(
          "SELECT DISTINCT endpoint_id FROM conversations WHERE channel='feishu' AND endpoint_id<>''").iterate()) {
          const chat = endpoint.split('|')[0];
          if (snap.owners.ownerOfChat(chat) !== persona) foreign.add(chat);
        }
        personas[persona] = { ...summary(target), problems: {
          ...checkTarget(target, expectedRows(snap, plan, persona, path.resolve(root))), ...checkOwnership(snap, persona, target, path.resolve(root)) },
          startup_reply: startupReply(target),
          foreign_chats: [...foreign], memory_files: listFiles(path.join(root, 'memory')).length };
      } finally { target.close(); }
    }
    const cross = crossCheck(snap, plan);
    const ok = Object.values(cross.totals).every(item => item.ok) && !cross.chats_in_two_personas.length &&
      Object.values(personas).every(item => !Object.keys(item.problems).length && !item.foreign_chats.length && !item.startup_reply);
    return { ok, not_checked: snap.owners.personas.filter(id => !personas[id]), ...cross, withheld: plan.withheld, personas };
  } finally { snap.close(); }
}

function main([command, ...args]) {
  const need = n => { if (args.length < n) throw new Error('Missing arguments; usage is at the top of ppm-split.js'); };
  switch (command) {
    case 'snapshot': need(2); return snapshot(args[0], args[1]);
    case 'plan': need(1); return planReport(args[0]);
    case 'import': need(3); return importPersona(args[0], args[1], args[2]);
    case 'verify': need(2); return verify(args[0], Object.fromEntries(args.slice(1).map(item => item.split('='))));
    case 'inventory': need(1); return inventory(args[0]);
    default: throw new Error('Usage: ppm-split.js snapshot|plan|import|verify|inventory');
  }
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  try {
    const result = main(process.argv.slice(2));
    console.log(JSON.stringify(result, null, 2));
    if (result.ok === false) process.exitCode = 1;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
