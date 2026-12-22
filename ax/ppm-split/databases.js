// Maps assigned rows to the stock 1.2.1 schemas (c4 v9, scheduler v4).
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { dispatchedTask, summaryContributors } from './assign.js';
import { bindSpills, movePaths, spillNames } from './spills.js';
import { composeSessionGroup } from '../../skills/comm-bridge/scripts/c4-session-group.js';

const FEISHU_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const CONVERSATION = ['id', 'timestamp', 'direction', 'channel', 'endpoint_id', 'content', 'status', 'delivery_action',
  'priority', 'require_idle', 'retry_count', 'session_group', 'session_id'];
const CHECKPOINT = ['id', 'timestamp', 'summary', 'start_conversation_id', 'end_conversation_id', 'session_group', 'no_content'];
const TASK = ['id', 'name', 'description', 'prompt', 'type', 'cron_expression', 'interval_seconds', 'timezone', 'next_run_at',
  'last_run_at', 'priority', 'status', 'require_idle', 'miss_threshold', 'reply_channel', 'reply_endpoint', 'retry_count',
  'max_retries', 'created_at', 'updated_at', 'last_error', 'failed_at', 'session_component', 'session_group_name', 'command', 'timeout_seconds'];
const HISTORY = ['id', 'task_id', 'executed_at', 'completed_at', 'status', 'duration_ms', 'error'];
// In 1.2.1 an inbound row in any other state blocks Dream and checkpoints for good.
const INBOUND_STATUS = { delivered: 'delivered', failed: 'failed', expired: 'cancelled', rejected: 'cancelled',
  denied: 'cancelled', pending_approval: 'cancelled' };

/** Same rule as sessionGroupFromEndpoint in the Feishu component's session-group.js. */
export function feishuGroupName(endpoint, chatType) {
  const [chat, ...parts] = endpoint.split('|');
  const thread = parts.find(part => part.startsWith('thread:'))?.slice(7);
  if (!FEISHU_ID.test(chat)) throw new Error('Invalid Feishu chat id');
  if (chatType === 'p2p') return `dm-${chat}`;
  if (chatType !== 'group') throw new Error(`Chat ${chat} has no known chat type`);
  if (thread === undefined) return `group-${chat}`;
  if (!FEISHU_ID.test(thread)) throw new Error('Invalid Feishu thread id');
  return `group-${chat}:topic-${thread}`;
}

function sessionGroup(row, owners) {
  if (['system', 'internal', 'void', 'control'].includes(row.channel)) return 'origin';
  if (row.channel !== 'feishu' || !row.endpoint_id) return composeSessionGroup(row.channel);
  return composeSessionGroup('feishu', feishuGroupName(row.endpoint_id, owners.chatType(row.endpoint_id)));
}

// Automatic notices: stock code must not take them for an answer.
const mapAction = row => row.direction === 'out' && row.delivery_action ? 'system_notice' : row.delivery_action;

export function mapConversation(row, owners, targetRoot, ownsSpill) {
  const inbound = row.direction === 'in';
  const status = inbound ? INBOUND_STATUS[row.status] : ['delivered', 'failed'].includes(row.status) ? row.status : undefined;
  if (!status) throw new Error(`Conversation ${row.id} has unfinished or unknown status ${row.status}`);
  return { ...row, status, session_group: sessionGroup(row, owners), session_id: null,
    delivery_action: mapAction(row),
    content: movePaths(row.content, ownsSpill, targetRoot) };
}

export function mapTask(row, owners) {
  const routed = row.reply_channel === 'feishu' && row.reply_endpoint;
  return { ...row, session_component: routed ? 'feishu' : null,
    session_group_name: routed ? feishuGroupName(row.reply_endpoint, owners.chatType(row.reply_endpoint)) : null,
    command: null, timeout_seconds: null };
}

const byId = (db, table) => db.prepare(`SELECT * FROM ${table} WHERE id=?`);
function* assigned(db, table, ids, persona) {
  const read = byId(db, table);
  for (const [id, owner] of ids) if (owner === persona) yield read.get(id);
}

/** Long-message files written for this persona's own rows. */
export const ownSpills = (plan, persona) => new Set([...plan.spills]
  .filter(([, row]) => plan.conversations.get(row) === persona).map(([name]) => name));

/**
 * Where Dream continues: after the last summary of the old instance, imported
 * or withheld. Of two merged instances the earlier point counts, and one that
 * has messages but never wrote a summary starts at 0.
 */
function dreamStart({ c4, owners }, plan, persona) {
  const last = c4.prepare('SELECT end_conversation_id AS n FROM checkpoints WHERE target_instance=? ORDER BY id DESC LIMIT 1');
  const rows = c4.prepare('SELECT id FROM conversations WHERE target_instance=?');
  const points = owners.sources(persona).flatMap(source => {
    const found = last.get(source);
    if (found) return [found.n ?? 0];
    return rows.all(source).some(({ id }) => plan.conversations.get(id) === persona) ? [0] : [];
  });
  return points.length ? Math.min(...points) : null;
}

/** Every row this persona's new databases must contain, already mapped. */
export function* expectedRows(snapshot, plan, persona, targetRoot) {
  const { c4, scheduler, owners } = snapshot, spills = ownSpills(plan, persona);
  for (const row of assigned(c4, 'conversations', plan.conversations, persona)) {
    yield ['c4', 'conversations', CONVERSATION, mapConversation(row, owners, targetRoot, name => spills.has(name))];
  }
  // '*' is how stock 1.2.1 migrates old summaries: they cover the whole install.
  let end = 0;
  for (const row of assigned(c4, 'checkpoints', plan.checkpoints, persona)) {
    end = row.end_conversation_id ?? 0;
    yield ['c4', 'checkpoints', CHECKPOINT, { ...row, session_group: '*', no_content: 0 }];
  }
  // Dream continues from the last '*' row, so add one when that is another point.
  const start = dreamStart(snapshot, plan, persona);
  if (start !== null && start !== end) {
    const last = c4.prepare('SELECT max(id) AS id, max(timestamp) AS timestamp FROM checkpoints').get();
    yield ['c4', 'checkpoints', CHECKPOINT, { id: last.id + 1, timestamp: last.timestamp, summary: null,
      start_conversation_id: null, end_conversation_id: start, session_group: '*', no_content: 1 }];
  }
  const history = scheduler.prepare('SELECT * FROM task_history WHERE task_id=? ORDER BY id');
  for (const row of assigned(scheduler, 'tasks', plan.tasks, persona)) {
    yield ['scheduler', 'tasks', TASK, mapTask(row, owners)];
    for (const run of history.iterate(row.id)) yield ['scheduler', 'task_history', HISTORY, run];
  }
}

/** Unfinished work of this persona. The lead drains it before the import. */
export function unfinished(snapshot, plan, persona) {
  const { c4, scheduler, owners } = snapshot;
  const count = (db, table, sql, ids) => db.prepare(`SELECT id FROM ${table} WHERE ${sql}`).all()
    .filter(({ id }) => ids.get(id) === persona).length;
  const sources = owners.sources(persona);
  const found = {
    conversations: count(c4, 'conversations', "status IN ('pending','running')", plan.conversations),
    tasks: count(scheduler, 'tasks', "status='running'", plan.tasks),
    task_history: scheduler.prepare("SELECT task_id FROM task_history WHERE status='started'").all()
      .filter(row => plan.tasks.get(row.task_id) === persona).length,
    controls: c4.prepare(`SELECT count(*) AS n FROM control_queue WHERE status IN ('pending','running')
      AND (target_instance IN (${sources.map(() => '?').join(',')})${persona === owners.operator ? ' OR target_instance IS NULL' : ''})`).get(...sources).n,
  };
  return Object.values(found).some(Boolean) ? found : null;
}

// A fresh c4.db has one seeded checkpoint without conversations; ours replace it.
const SEED = 'start_conversation_id IS NULL AND COALESCE(end_conversation_id,0)=0';
const FILES = { c4: ['comm-bridge/c4.db', 9, ['conversations', 'checkpoints', 'control_queue', 'group_heads']],
  scheduler: ['scheduler/scheduler.db', 4, ['tasks', 'task_history']] };

export function openTarget(root, { empty }) {
  const dbs = {};
  try {
    for (const [name, [file, version, tables]] of Object.entries(FILES)) {
      const filename = path.join(root, file);
      if (!fs.existsSync(filename)) throw new Error(`Not an initialized 1.2.1 install: ${filename} is missing`);
      const db = dbs[name] = new DatabaseSync(filename, { readOnly: !empty });
      const found = db.prepare('PRAGMA user_version').get().user_version;
      if (found !== version) throw new Error(`${filename}: schema version ${found}, expected ${version}`);
      if (!empty) continue;
      for (const table of tables) {
        const { n } = db.prepare(`SELECT count(*) AS n FROM ${table}${table === 'checkpoints' ? ` WHERE NOT (${SEED})` : ''}`).get();
        if (n) throw new Error(`Target is not empty: ${filename} ${table} has ${n} rows; recreate the fresh target`);
      }
    }
    return { ...dbs, close() { for (const db of Object.values(dbs)) db.close(); } };
  } catch (error) { for (const db of Object.values(dbs)) db.close(); throw error; }
}

/** Writes inside open transactions; the caller commits both or neither. */
export function writeRows(target, rows, lastId) {
  const statements = new Map();
  target.c4.exec('DELETE FROM checkpoints');
  for (const [name, table, columns, row] of rows) {
    let insert = statements.get(table);
    if (!insert) statements.set(table, insert = target[name].prepare(
      `INSERT INTO ${table}(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`));
    insert.run(...columns.map(column => row[column]));
  }
  // New messages must get ids above every imported summary, or Dream skips them.
  target.c4.exec("DELETE FROM sqlite_sequence WHERE name='conversations'");
  target.c4.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES('conversations',?)").run(lastId);
  target.c4.exec(`
    INSERT INTO group_heads(session_group,head_id) SELECT session_group,max(id) FROM conversations GROUP BY session_group;
    INSERT OR IGNORE INTO channel_namespaces(namespace,component_name) VALUES('feishu','feishu');`);
  if (target.c4.prepare("SELECT component_name AS name FROM channel_namespaces WHERE namespace='feishu'").get()?.name !== 'feishu') {
    throw new Error('Target binds the feishu namespace to another component');
  }
}

/** Compares the target with the snapshot row by row. Counts only, no text. */
export function checkTarget(target, rows) {
  const problems = {}, expected = {};
  const problem = key => { problems[key] = (problems[key] ?? 0) + 1; };
  const reads = new Map();
  for (const [name, table, columns, row] of rows) {
    expected[table] = (expected[table] ?? 0) + 1;
    let read = reads.get(table);
    if (!read) reads.set(table, read = byId(target[name], table));
    const found = read.get(row.id);
    if (!found) problem(`${table}: missing`);
    else for (const column of columns) if (found[column] !== row[column]) problem(`${table}.${column}: differs`);
  }
  for (const [name, table] of [['c4', 'conversations'], ['c4', 'checkpoints'], ['scheduler', 'tasks'], ['scheduler', 'task_history']]) {
    const { n } = target[name].prepare(`SELECT count(*) AS n FROM ${table}`).get();
    if (n !== (expected[table] ?? 0)) problem(`${table}: ${n} rows, expected ${expected[table] ?? 0}`);
  }
  for (const name of ['c4', 'scheduler']) {
    if (target[name].prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') problem(`${name}: integrity_check`);
    if (target[name].prepare('PRAGMA foreign_key_check').all().length) problem(`${name}: foreign_key_check`);
  }
  if (target.c4.prepare("SELECT 1 FROM conversations WHERE session_group='' OR status IN ('pending','running')").get()) {
    problem('conversations: no session group or not terminal');
  }
  return problems;
}

/** The highest message id the old install ever used or summarised. */
export const lastMessageId = ({ c4 }) => c4.prepare(`SELECT max(
  COALESCE((SELECT seq FROM sqlite_sequence WHERE name='conversations'),0),
  COALESCE((SELECT max(id) FROM conversations),0),
  COALESCE((SELECT max(end_conversation_id) FROM checkpoints),0)) AS n`).get().n;

/**
 * Checks the target against the source without the import plan, so a wrong
 * decision in the plan shows up as well.
 */
export function checkOwnership(snapshot, persona, target, targetRoot) {
  const { c4, scheduler, owners } = snapshot, problems = {};
  const problem = key => { problems[key] = (problems[key] ?? 0) + 1; };
  const own = new Set(target.c4.prepare('SELECT id FROM conversations').all().map(row => row.id));
  const tasks = new Set(target.scheduler.prepare('SELECT id FROM tasks').all().map(row => row.id));
  const source = byId(c4, 'conversations');
  for (const id of own) {
    const row = source.get(id), sent = row && dispatchedTask(row);
    if (row && owners.excluded(row)) problem('conversations: of a retired instance or an unassigned console');
    if (sent && owners.sentToOther(row, persona)) problem('conversations: prompt sent to another persona');
    if (sent && !tasks.has(sent)) problem('conversations: prompt of a task that is not here');
  }
  const contributors = summaryContributors(c4), summary = byId(c4, 'checkpoints');
  for (const { id } of target.c4.prepare('SELECT id FROM checkpoints WHERE no_content=0').iterate()) {
    const row = summary.get(id);
    if (!row || !contributors(row)?.every(item => own.has(item))) problem('checkpoints: covers rows that are not here');
  }
  const task = scheduler.prepare('SELECT * FROM tasks WHERE id=?');
  for (const { id } of target.scheduler.prepare('SELECT id FROM tasks').iterate()) {
    const row = task.get(id), t = row?.target_instance ?? null;
    if (t !== null && owners.personaOf(t) !== persona) problem('tasks: owned by another instance');
    if (row && owners.finishedForOthers(row, persona)) problem('tasks: finished work for another persona');
  }
  const files = new Set(spillNames(path.join(targetRoot, 'comm-bridge/attachments')));
  const bound = bindSpills(snapshot);
  for (const name of files) if (!own.has(bound.get(name))) problem('long messages: written for a row that is not here');
  for (const [name, row] of bound) if (own.has(row) && !files.has(name)) problem('long messages: missing');
  const seq = target.c4.prepare("SELECT seq FROM sqlite_sequence WHERE name='conversations'").get()?.seq ?? 0;
  if (seq < lastMessageId(snapshot)) problem('conversations: new ids would start too low');
  return problems;
}

/**
 * On its first start 1.2.1 asks the agent to answer when the newest message of
 * an endpoint in the last 30 minutes is inbound (hasPendingStartupReply), even
 * if it was a finished job. Null once no imported row can cause that.
 */
export function startupReply(target, now = Date.now()) {
  const found = target.c4.prepare(`SELECT session_group,max(julianday(timestamp)) AS day FROM conversations AS r
    WHERE direction='in' AND julianday(timestamp)>=julianday(?) AND NOT EXISTS(SELECT 1 FROM conversations AS n
      WHERE n.id>r.id AND n.channel=r.channel AND n.endpoint_id IS r.endpoint_id AND julianday(n.timestamp)>=julianday(r.timestamp)
        AND NOT (n.direction='out' AND COALESCE(n.delivery_action,'')='system_notice'))
    GROUP BY session_group`).all(new Date(now - 30 * 60_000).toISOString());
  if (!found.length) return null;
  const last = Math.max(...found.map(row => (row.day - 2440587.5) * 86_400_000));
  return { groups: found.map(row => row.session_group), start_after: new Date(Math.round(last / 1000) * 1000 + 30 * 60_000 + 1000).toISOString() };
}

/** The same answer before anything is imported, from the rows this persona would get. */
export function expectedStartupReply({ c4: old }, plan, persona, now = Date.now()) {
  const c4 = new DatabaseSync(':memory:');
  try {
    c4.exec('CREATE TABLE conversations(id INTEGER,timestamp,direction,channel,endpoint_id,delivery_action,session_group)');
    const add = c4.prepare('INSERT INTO conversations VALUES(?,?,?,?,?,?,?)');
    for (const row of old.prepare('SELECT * FROM conversations WHERE julianday(timestamp)>=julianday(?)').all(new Date(now - 30 * 60_000).toISOString())) {
      if (plan.conversations.get(row.id) === persona) add.run(row.id, row.timestamp, row.direction, row.channel, row.endpoint_id, mapAction(row), persona);
    }
    return startupReply({ c4 }, now);
  } finally { c4.close(); }
}

const OLD_PATHS = /\/home\/(?:x_computelabs_ai|xingfanxia|zylos-\w+)|memory\/instances|--instance\b|c4-query-instance/g;
export function summary(target) {
  const counts = (db, sql) => Object.fromEntries(db.prepare(sql).all().map(row => [row.k, row.n]));
  const now = Math.floor(Date.now() / 1000);
  return {
    conversations: counts(target.c4, "SELECT direction||' '||status AS k,count(*) AS n FROM conversations GROUP BY 1"),
    session_groups: counts(target.c4, 'SELECT session_group AS k,count(*) AS n FROM conversations GROUP BY 1'),
    ...target.c4.prepare('SELECT min(timestamp) AS first,max(timestamp) AS last FROM conversations').get(),
    checkpoints: target.c4.prepare('SELECT count(*) AS n FROM checkpoints').get().n,
    dream_continues_after: target.c4.prepare("SELECT end_conversation_id AS n FROM checkpoints ORDER BY id DESC LIMIT 1").get()?.n ?? 0,
    tasks: counts(target.scheduler, 'SELECT status AS k,count(*) AS n FROM tasks GROUP BY 1'),
    task_history: target.scheduler.prepare('SELECT count(*) AS n FROM task_history').get().n,
    tasks_already_overdue: target.scheduler.prepare("SELECT id FROM tasks WHERE status='pending' AND next_run_at<?").all(now).map(row => row.id),
    tasks_with_old_paths: Object.fromEntries(target.scheduler.prepare("SELECT id,prompt FROM tasks WHERE status IN ('pending','paused')").all()
      .map(row => [row.id, [...new Set(row.prompt.match(OLD_PATHS))].join(' ')]).filter(([, found]) => found)),
  };
}
