import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, mock, test } from 'node:test';
import { importPersona, planReport, snapshot, verify } from '../ppm-split.js';
import { feishuGroupName } from '../databases.js';
import { inventory } from '../inventory.js';
import { listFiles } from '../memory.js';

const REPO = path.join(import.meta.dirname, '../../..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ppm-split-'));
after(() => fs.rmSync(work, { recursive: true, force: true }));
const [AX, PAN, ELAINE, GONE, GROUP] = ['a', 'b', 'c', 'd', 'e'].map(letter => `oc_${letter.repeat(32)}`);
const OPEN_ID = `ou_${'1'.repeat(32)}`;
const at = n => `2026-12-01 00:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
const SPILL = `${Date.parse('2026-12-01T00:00:05.400Z')}-5`; // written for row 5
const spillPath = name => `/home/x/zylos/comm-bridge/attachments/${name}/message.txt`;
const notice = (preview, name) => `${preview}...\n\n[C4] Full message (2.0KB) at: ${spillPath(name)}`;
let count = 0;

function put(root, file, text) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
}

function oldInstall({ extra = () => {} } = {}) {
  const root = path.join(work, `old-${++count}`);
  put(root, 'instances.json', JSON.stringify({ default_instance: 'admin', scheduler_instance: 'scheduler', instances: {
    admin: { primary: true, chat_ids: [AX] }, scheduler: {}, group: { type: 'group' },
    'user-pan': { type: 'user', chat_ids: [PAN] }, 'user-elaine': { type: 'user', chat_ids: [ELAINE] },
  }, routing: { [PAN]: 'user-pan' } }));
  put(root, 'components/feishu/config.json', JSON.stringify({ owner: { open_id: OPEN_ID } }));
  put(root, 'ZYLOS.md', 'ROLE-TEXT');
  for (const id of ['admin', 'scheduler', 'group', 'user-pan', 'user-elaine']) {
    put(root, `instances/${id}/ZYLOS.md`, `PERSONA ${id}`);
    put(root, `memory/instances/${id}/state.md`, `STATE ${id}`);
    put(root, `memory/instances/${id}/rules.md`, `RULES ${id}`);
    put(root, `memory/instances/${id}/deep/note.md`, `SECRET ${id}`);
  }
  put(root, 'memory/instances/user-gone/state.md', 'SECRET gone');
  for (const [chat, id] of [[PAN, 'user-pan'], [ELAINE, 'user-elaine'], [GONE, 'gone']]) {
    put(root, `memory/users/${chat}/profile.md`, `SECRET ${id}`);
  }
  put(root, `memory/groups/${GROUP}/note.md`, 'SECRET group');
  put(root, `memory/shared/archive/profile-history-${ELAINE.slice(0, 7)}-2026-07.md`, 'SECRET user-elaine');
  put(root, 'memory/shared/sessions/current.md', 'OPERATOR LOG');
  for (const name of ['identity', 'references', 'reference/preferences', 'reference/decisions', 'products/app']) {
    put(root, `memory/shared/${name}.md`, `SHARED ${name}`);
  }
  put(root, 'memory/.git/config', 'SECRET history');
  fs.symlinkSync('instances/admin/state.md', path.join(root, 'memory/state.md'));

  put(root, `comm-bridge/attachments/${SPILL}/message.txt`, 'SECRET user-pan LONG text');
  const c4 = new DatabaseSync(path.join(root, 'comm-bridge/c4.db'));
  c4.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE conversations(id INTEGER PRIMARY KEY AUTOINCREMENT,timestamp DATETIME,direction TEXT NOT NULL,channel TEXT NOT NULL,
      endpoint_id TEXT,content TEXT NOT NULL,status TEXT,priority INTEGER DEFAULT 3,require_idle INTEGER DEFAULT 0,
      retry_count INTEGER DEFAULT 0,target_instance TEXT,delivery_action TEXT);
    CREATE TABLE checkpoints(id INTEGER PRIMARY KEY AUTOINCREMENT,timestamp DATETIME,summary TEXT,start_conversation_id INTEGER,
      end_conversation_id INTEGER,target_instance TEXT);
    CREATE TABLE control_queue(id INTEGER PRIMARY KEY,content TEXT,status TEXT,target_instance TEXT);`);
  const add = (target, direction, channel, endpoint, content, status = 'delivered', action = null) => c4.prepare(
    `INSERT INTO conversations(timestamp,direction,channel,endpoint_id,content,status,target_instance,delivery_action)
     VALUES(?,?,?,?,?,?,?,?)`).run(at(++add.n), direction, channel, endpoint, content, status, target, action).lastInsertRowid;
  add.n = 0;
  const dm = (chat, message) => `${chat}|type:p2p|msg:om_${message}`;
  add(null, 'in', 'system', null, 'boot');                                              // 1 operator
  add(null, 'in', 'feishu', dm(AX, 1), 'hi from ax');                                   // 2 operator
  add(null, 'out', 'feishu', dm(PAN, 1), 'SECRET user-pan old reply');                  // 3 pan
  add('admin', 'in', 'feishu', dm(ELAINE, 1), 'SECRET user-elaine before routing');     // 4 elaine
  add('user-pan', 'in', 'feishu', dm(PAN, 2),
    notice('SECRET user-pan LONG', SPILL));                                             // 5 pan
  add('user-pan', 'out', 'feishu', PAN, 'SECRET user-pan bare');                        // 6 pan
  add('user-pan', 'out', 'feishu', AX, 'question to ax');                               // 7 operator
  add('user-elaine', 'in', 'system', null, 'SECRET user-elaine job', 'expired');        // 8 elaine
  add('scheduler', 'in', 'system', null, `SECRET user-elaine send to ${ELAINE}`);       // 9 elaine
  add('scheduler', 'in', 'system', null, 'repo sync');                                  // 10 operator
  add('scheduler', 'out', 'feishu', `${GROUP}|type:group`, 'digest');                   // 11 group
  add('user-gone', 'in', 'feishu', dm(GONE, 1), 'SECRET gone');                         // 12 withheld
  add('admin', 'in', 'feishu', dm(GONE, 2), 'SECRET gone too');                         // 13 withheld
  add('user-gone', 'in', 'system', null, 'SECRET gone job', 'rejected');                // 14 withheld
  add(null, 'out', 'void', 'session-handoff', 'SECRET user-elaine handoff');            // 15 withheld
  add(null, 'in', 'system', null, `SECRET both ${PAN} ${ELAINE}`);                      // 16 withheld
  add('admin', 'out', 'feishu', OPEN_ID + '|type:p2p', 'usage high', 'delivered', 'usage-alert'); // 17 operator
  add('admin', 'in', 'system', null, 'approve?', 'pending_approval');                   // 18 operator
  add('group', 'in', 'feishu', `${GROUP}|type:group|thread:omt_9|msg:om_9`, 'topic');   // 19 group
  add('scheduler', 'in', 'system', null, 'late job');                                   // 20 operator
  const mark = (target, start, end) => c4.prepare(`INSERT INTO checkpoints(timestamp,summary,start_conversation_id,end_conversation_id,target_instance)
    VALUES(?,?,?,?,?)`).run(at(30), `SECRET ${target}`, start, end, target);
  mark(null, 1, 2); mark(null, 1, 3); mark('scheduler', 9, 11); mark('user-pan', 5, 6); mark('admin', 7, 18); mark('user-gone', 12, 14);

  fs.mkdirSync(path.join(root, 'scheduler'));
  const scheduler = new DatabaseSync(path.join(root, 'scheduler/scheduler.db'));
  scheduler.exec(`CREATE TABLE tasks(id TEXT PRIMARY KEY,name TEXT NOT NULL,description TEXT,prompt TEXT NOT NULL,type TEXT NOT NULL,
      cron_expression TEXT,interval_seconds INTEGER,timezone TEXT,next_run_at INTEGER NOT NULL,last_run_at INTEGER,priority INTEGER DEFAULT 3,
      status TEXT,require_idle INTEGER DEFAULT 0,miss_threshold INTEGER DEFAULT 300,reply_channel TEXT,reply_endpoint TEXT,
      retry_count INTEGER DEFAULT 0,max_retries INTEGER DEFAULT 3,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,last_error TEXT,
      failed_at INTEGER,target_instance TEXT);
    CREATE TABLE task_history(id INTEGER PRIMARY KEY AUTOINCREMENT,task_id TEXT NOT NULL,executed_at INTEGER NOT NULL,completed_at INTEGER,
      status TEXT NOT NULL,duration_ms INTEGER,error TEXT);`);
  const task = (id, target, prompt, { status = 'pending', channel = null, endpoint = null, type = 'recurring' } = {}) => {
    scheduler.prepare(`INSERT INTO tasks(id,name,prompt,type,cron_expression,timezone,next_run_at,status,reply_channel,reply_endpoint,
      created_at,updated_at,target_instance) VALUES(?,?,?,?,'0 9 * * *','Asia/Shanghai',4102444800,?,?,?,1,2,?)`)
      .run(id, id, prompt, type, status, channel, endpoint, target);
    scheduler.prepare("INSERT INTO task_history(task_id,executed_at,status) VALUES(?,100,'success')").run(id);
  };
  task('task-digest', 'scheduler', 'digest');
  task('task-quarter', null, `SECRET user-elaine report to ${ELAINE}`);
  task('task-pan', 'user-pan', 'SECRET user-pan see memory/instances/user-pan/deep/note.md', { channel: 'feishu', endpoint: PAN });
  task('task-gone', 'user-gone', 'SECRET gone', { status: 'paused' });
  extra({ c4, scheduler, add, mark, task, put: (file, text) => put(root, file, text) });
  c4.close(); scheduler.close();
  return root;
}

const stock = (root, script, ...args) => execFileSync(process.execPath, [path.join(root, '.claude/skills', script), ...args],
  { env: { PATH: process.env.PATH, HOME: root, ZYLOS_DIR: root, TZ: 'UTC' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** An empty install made by the real 1.2.1 scripts and templates. */
function newInstall(mode = 'multi') {
  const root = path.join(work, `new-${++count}`);
  fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
  fs.symlinkSync(path.join(REPO, 'skills'), path.join(root, '.claude/skills'));
  put(root, '.zylos/config.json', JSON.stringify({ session_mode: mode }));
  put(root, '.zylos/installation.json', JSON.stringify({ v: 1, packageRoot: REPO }));
  fs.cpSync(path.join(REPO, 'templates/memory'), path.join(root, 'memory'), { recursive: true });
  stock(root, 'comm-bridge/scripts/c4-db.js', 'init');
  stock(root, 'scheduler/scripts/cli.js', 'list');
  return root;
}
function snap(options) {
  const dir = path.join(work, `snap-${++count}`);
  snapshot(oldInstall(options), dir);
  return dir;
}
const rows = (root, sql, file = 'comm-bridge/c4.db') => {
  const db = new DatabaseSync(path.join(root, file), { readOnly: true });
  try { return db.prepare(sql).all().map(row => ({ ...row })); } finally { db.close(); }
};
const ids = root => rows(root, 'SELECT id FROM conversations ORDER BY id').map(row => row.id);
function everything(root) {
  const text = [rows(root, 'SELECT * FROM conversations'), rows(root, 'SELECT * FROM checkpoints'),
    rows(root, 'SELECT * FROM tasks', 'scheduler/scheduler.db')].map(item => JSON.stringify(item));
  for (const file of listFiles(path.join(root, 'memory'))) {
    if (fs.lstatSync(path.join(root, 'memory', file)).isFile()) text.push(fs.readFileSync(path.join(root, 'memory', file), 'utf8'));
  }
  return text.join('\n');
}

test('splits every row once and keeps each persona private', () => {
  const dir = snap(), targets = {};
  for (const persona of ['admin', 'group', 'user-pan', 'user-elaine']) {
    targets[persona] = newInstall();
    importPersona(dir, persona, targets[persona]);
  }
  assert.deepEqual(ids(targets.admin), [1, 2, 7, 10, 17, 18, 20]);
  assert.deepEqual(ids(targets['user-pan']), [3, 5, 6]);
  assert.deepEqual(ids(targets['user-elaine']), [4, 8, 9]);
  assert.deepEqual(ids(targets.group), [11, 19]);
  for (const [persona, root] of Object.entries(targets)) {
    const secrets = new Set(everything(root).match(/SECRET [\w-]+/g));
    const allowed = persona === 'admin' ? ['admin', 'scheduler', 'null'] : [persona];
    assert.deepEqual([...secrets].filter(item => !allowed.includes(item.slice(7))), [], persona);
  }
  const report = verify(dir, targets);
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.deepEqual(report.not_checked, []);
  assert.deepEqual(report.totals.conversations, { source: 20, personas: { admin: 7, group: 2, 'user-pan': 3, 'user-elaine': 3 }, withheld: 5, ok: true });
  assert.deepEqual(report.totals.tasks, { source: 4, personas: { admin: 1, 'user-elaine': 1, 'user-pan': 1 }, withheld: 1, ok: true });
  assert.deepEqual(report.totals.task_history, { source: 4, personas: { admin: 1, 'user-elaine': 1, 'user-pan': 1 }, withheld: 1, ok: true });
  // A row that belongs to somebody else is reported.
  const db = new DatabaseSync(path.join(targets.admin, 'comm-bridge/c4.db'));
  db.prepare("INSERT INTO conversations(id,direction,channel,endpoint_id,content,session_group) VALUES(900,'out','feishu',?,'x','origin')").run(PAN);
  db.close();
  assert.equal(verify(dir, targets).ok, false);
  assert.deepEqual(verify(dir, targets).personas.admin.foreign_chats, [PAN]);
});

test('maps groups, statuses, notices, long messages, summaries and tasks', () => {
  const dir = snap(), admin = newInstall(), pan = newInstall(), group = newInstall(), elaine = newInstall();
  importPersona(dir, 'admin', admin); importPersona(dir, 'group', group); importPersona(dir, 'user-elaine', elaine);
  const report = importPersona(dir, 'user-pan', pan);
  assert.deepEqual(rows(pan, 'SELECT DISTINCT session_group AS g FROM conversations'), [{ g: `feishu:dm-${PAN}` }]);
  assert.deepEqual(rows(group, 'SELECT session_group AS g FROM conversations ORDER BY id'),
    [{ g: `feishu:group-${GROUP}` }, { g: `feishu:group-${GROUP}:topic-omt_9` }]);
  assert.deepEqual(rows(pan, 'SELECT * FROM group_heads'), [{ session_group: `feishu:dm-${PAN}`, head_id: 6 }]);
  assert.deepEqual(rows(elaine, 'SELECT status FROM conversations WHERE id=8'), [{ status: 'cancelled' }]);
  assert.deepEqual(rows(admin, 'SELECT id,status,delivery_action AS a FROM conversations WHERE id IN (17,18)'),
    [{ id: 17, status: 'delivered', a: 'system_notice' }, { id: 18, status: 'cancelled', a: null }]);
  const long = path.join(pan, `comm-bridge/attachments/${SPILL}/message.txt`);
  assert.ok(rows(pan, 'SELECT content FROM conversations WHERE id=5')[0].content.endsWith(long));
  assert.equal(fs.readFileSync(long, 'utf8'), 'SECRET user-pan LONG text');
  // Only the first summary has no row that went elsewhere. Dream still continues
  // from the earlier of the two merged instances, admin 18 and scheduler 11.
  assert.deepEqual(rows(admin, 'SELECT session_group AS g,end_conversation_id AS e,no_content AS n FROM checkpoints ORDER BY id'),
    [{ g: '*', e: 2, n: 0 }, { g: '*', e: 11, n: 1 }]);
  assert.deepEqual(planReport(dir).summaries_withheld, { admin: 3 });
  assert.deepEqual(rows(pan, 'SELECT id,timezone,next_run_at,cron_expression AS c,reply_endpoint AS r,session_component AS sc,session_group_name AS sg FROM tasks',
    'scheduler/scheduler.db'), [{ id: 'task-pan', timezone: 'Asia/Shanghai', next_run_at: 4102444800, c: '0 9 * * *', r: PAN, sc: 'feishu', sg: `dm-${PAN}` }]);
  assert.equal(rows(pan, 'SELECT * FROM task_history', 'scheduler/scheduler.db').length, 1);
  assert.deepEqual(report.tasks_with_old_paths, { 'task-pan': 'memory/instances' });
});

test('converts memory to the 1.2.1 layout and keeps old paths readable', () => {
  const dir = snap(), pan = newInstall('multi'), admin = newInstall('single');
  importPersona(dir, 'user-pan', pan);
  const { memory } = importPersona(dir, 'admin', admin);
  const read = (root, file) => fs.readFileSync(path.join(root, 'memory', file), 'utf8');
  assert.equal(read(pan, 'ZYLOS.md'), 'ROLE-TEXT\n\nPERSONA user-pan\n\nRULES user-pan\n');
  assert.equal(read(pan, 'identity.md'), 'SHARED identity');
  assert.equal(read(pan, 'reference/preferences.md'), 'SHARED reference/preferences');
  assert.equal(read(pan, 'shared/reference/decisions.md'), read(pan, 'reference/legacy/decisions.md'));
  assert.equal(read(pan, 'instances/user-pan/deep/note.md'), 'SECRET user-pan');
  const handoff = `session-groups/feishu:dm-${PAN}/handoff.md`;
  assert.match(read(pan, handoff), /STATE user-pan/);
  assert.equal(Math.floor(fs.statSync(path.join(pan, 'memory', handoff)).mtimeMs / 1000),
    Math.floor(fs.statSync(path.join(dir, 'memory/instances/user-pan/state.md')).mtimeMs / 1000));
  assert.match(read(admin, 'handoff.md'), /STATE admin[\s\S]*STATE scheduler/);
  assert.equal(read(admin, 'archive/shared/sessions/current.md'), 'OPERATOR LOG');
  assert.equal(fs.existsSync(path.join(pan, 'memory/archive/shared')), false);
  assert.deepEqual(memory.not_mapped, { 'profile of no current persona': [`users/${GONE}/profile.md`], 'retired instance': ['instances/user-gone/state.md'] });
});

test('stock 1.2.1 scripts read the imported databases', () => {
  const dir = snap({ extra: ({ add }) => add('user-pan', 'in', 'feishu', `${PAN}|type:p2p|msg:om_new`, 'tail for dream') });
  const pan = newInstall();
  importPersona(dir, 'user-pan', pan);
  stock(pan, 'comm-bridge/scripts/c4-db.js', 'init');
  assert.match(stock(pan, 'scheduler/scripts/cli.js', 'list'), /task-pan/);
  assert.match(stock(pan, 'comm-bridge/scripts/c4-fetch.js', '--begin', '1', '--end', '30', '--group', `feishu:dm-${PAN}`), /old reply/);
  const script = path.join(pan, 'read.mjs');
  fs.writeFileSync(script, `const db=await import(${JSON.stringify(path.join(pan, '.claude/skills/comm-bridge/scripts/c4-db.js'))});
    console.log(JSON.stringify({pending:db.getPendingCount(),groups:db.listPendingSessionGroups(),
      dream:db.getDreamConversations().map(({group,rows})=>[group,rows.map(row=>row.id)]),
      startup:db.hasPendingStartupReply('*',{since:'2026-12-22T00:00:00Z'})}))`);
  const out = JSON.parse(execFileSync(process.execPath, [script], { env: { PATH: process.env.PATH, HOME: pan, ZYLOS_DIR: pan }, encoding: 'utf8' }));
  assert.deepEqual(out, { pending: 0, groups: [], dream: [[`feishu:dm-${PAN}`, [21]]], startup: false });
});

test('refuses unfinished work of that persona only', () => {
  const dir = snap({ extra: ({ add, c4, scheduler }) => {
    add('user-pan', 'in', 'feishu', `${PAN}|type:p2p|msg:om_x`, 'waiting', 'pending');
    c4.exec("INSERT INTO control_queue(content,status,target_instance) VALUES('x','pending','user-pan')");
    scheduler.exec("UPDATE tasks SET status='running' WHERE id='task-pan'");
  } });
  const target = newInstall();
  assert.throws(() => importPersona(dir, 'user-pan', target),
    /Drain user-pan first.*"conversations":1,"tasks":1,"task_history":0,"controls":1/);
  assert.deepEqual(ids(target), []);
  assert.equal(planReport(dir).unfinished['user-elaine'], null);
  importPersona(dir, 'user-elaine', target);
});

test('refuses a target that is not empty and an unknown persona', () => {
  const dir = snap(), target = newInstall();
  assert.throws(() => importPersona(dir, 'user-gone', target), /Unknown persona/);
  importPersona(dir, 'user-pan', target);
  assert.throws(() => importPersona(dir, 'user-pan', target), /Target is not empty/);
  const edited = newInstall();
  put(edited, 'memory/identity.md', 'mine');
  assert.throws(() => importPersona(dir, 'user-pan', edited), /memory\/identity.md differs/);
  assert.deepEqual(ids(edited), []);
});

test('a retired instance keeps its rows out and a task stays with its explicit owner', () => {
  const dir = snap({ extra: ({ add, task, scheduler }) => {
    add('user-gone', 'in', 'feishu', `${PAN}|type:p2p|msg:om_g`, 'SECRET gone in a current chat'); // 21
    task('task-cross', 'user-elaine', 'SECRET user-elaine job', { channel: 'feishu', endpoint: PAN });
    task('task-service', 'scheduler', `post to ${ELAINE}`);
    task('task-gone-reply', 'user-gone', 'SECRET gone', { channel: 'feishu', endpoint: PAN });
    scheduler.exec("INSERT INTO task_history(task_id,executed_at,status) VALUES('task-deleted',1,'success')");
  } });
  const pan = newInstall(), elaine = newInstall(), admin = newInstall();
  importPersona(dir, 'user-pan', pan); importPersona(dir, 'user-elaine', elaine); importPersona(dir, 'admin', admin);
  const tasks = root => rows(root, 'SELECT id FROM tasks ORDER BY id', 'scheduler/scheduler.db').map(row => row.id);
  assert.deepEqual(ids(pan), [3, 5, 6]);
  assert.deepEqual([tasks(pan), tasks(elaine), tasks(admin)],
    [['task-pan'], ['task-cross', 'task-quarter'], ['task-digest', 'task-service']]);
  const plan = planReport(dir);
  assert.deepEqual(plan.tasks_reaching_others, [
    { id: 'task-cross', status: 'pending', persona: 'user-elaine', reply_to: ['user-pan'], prompt_names_chat_of: [] },
    { id: 'task-service', status: 'pending', persona: 'admin', reply_to: [], prompt_names_chat_of: ['user-elaine'] }]);
  assert.deepEqual(plan.withheld.task_history, { 'retired instance': 2, 'history of a task that no longer exists': 1 });
  assert.equal(plan.totals.task_history.source, 8);
  assert.equal(plan.totals.task_history.ok, true);
});

test('withholds finished operator tasks that name another chat, keeps live ones', () => {
  const dir = snap({ extra: ({ task }) => {
    task('done-service', 'scheduler', `SECRET user-elaine ${ELAINE}`, { status: 'completed', type: 'one-time' });
    task('failed-admin', 'admin', `SECRET gone ${GONE}`, { status: 'failed', type: 'one-time' });
    task('done-reply', 'admin', 'SECRET user-pan', { status: 'completed', type: 'one-time', channel: 'feishu', endpoint: PAN });
    task('done-null', null, `about ${ELAINE}`, { status: 'completed', type: 'one-time', channel: 'feishu', endpoint: AX });
    task('between-runs', 'scheduler', `post to ${ELAINE}`, { status: 'completed', type: 'interval' });
    task('done-own', 'admin', `report to ${AX}`, { status: 'completed', type: 'one-time' });
    task('paused-service', 'scheduler', `post to ${ELAINE}`, { status: 'paused' });
    task('done-elaine', 'user-elaine', `SECRET user-elaine for ${PAN}`, { status: 'completed', type: 'one-time' });
  } });
  const admin = newInstall(), elaine = newInstall();
  importPersona(dir, 'admin', admin); importPersona(dir, 'user-elaine', elaine);
  const tasks = root => rows(root, 'SELECT id FROM tasks ORDER BY id', 'scheduler/scheduler.db').map(row => row.id);
  assert.deepEqual([tasks(admin), tasks(elaine)], [['between-runs', 'done-own', 'paused-service', 'task-digest'], ['done-elaine', 'task-quarter']]);
  assert.equal(rows(admin, 'SELECT * FROM task_history', 'scheduler/scheduler.db').length, 4);
  const plan = planReport(dir), reason = 'finished operator task that names another persona\'s chat';
  assert.deepEqual([plan.withheld.tasks[reason], plan.withheld.task_history[reason]], [4, 4]);
  assert.deepEqual(plan.tasks_reaching_others.map(item => item.id).sort(), ['between-runs', 'paused-service']);
  assert.ok(plan.totals.tasks.ok && plan.totals.task_history.ok);
  const db = new DatabaseSync(path.join(admin, 'scheduler/scheduler.db'));
  db.exec("PRAGMA foreign_keys=OFF; UPDATE tasks SET id='done-service' WHERE id='done-own'"); db.close();
  assert.equal(verify(dir, { admin }).personas.admin.problems['tasks: finished work for another persona'], 1);
});

test('a task prompt goes with its task, not with the chat for its output', () => {
  const sent = (id, text) => `[Scheduled Task: ${id}] ${text}\n\n---- After completing this task, run: ~/zylos/.claude/skills/scheduler/scripts/cli.js done ${id}`;
  const cut = Date.parse('2026-12-01T00:00:27.100Z') + '-9';
  const dir = snap({ extra: ({ add, task, put, c4 }) => {
    c4.exec("DELETE FROM checkpoints");
    task('task-cross', 'user-elaine', 'x', { channel: 'feishu', endpoint: PAN });
    task('task-done', 'scheduler', `x ${ELAINE}`, { status: 'completed', type: 'one-time' });
    const dm = chat => `${chat}|type:p2p`;
    add('user-elaine', 'in', 'feishu', dm(PAN), sent('task-cross', 'SECRET user-elaine prompt'));                      // 21 withheld
    add('user-elaine', 'in', 'feishu', dm(PAN), sent('task-cross', 'SECRET user-elaine') + '\n\n[C4] Status notification suppressed', 'failed'); // 22 withheld
    add('user-pan', 'in', 'feishu', dm(PAN), sent('task-pan', 'SECRET user-pan own prompt'));                          // 23 pan
    add('scheduler', 'in', 'system', null, sent('task-quarter', 'SECRET user-elaine without a chat id'));             // 24 elaine
    add('scheduler', 'in', 'system', null, sent('task-done', 'SECRET user-elaine without a chat id'));                // 25 withheld
    add('admin', 'in', 'system', null, sent('task-deleted', 'SECRET nobody'));                                        // 26 withheld
    add('user-elaine', 'in', 'feishu', dm(PAN), notice('[Scheduled Task: task-cross] SECRET user-elaine', cut));      // 27 withheld
    add('user-elaine', 'out', 'feishu', dm(PAN), 'the result');                                                       // 28 pan
    add('user-pan', 'in', 'feishu', dm(PAN), `[Feishu DM] P said: ${sent('task-cross', 'quoted')}`);                 // 29 pan
    add(null, 'out', 'web-console', 'default', 'SECRET handoff of somebody');                                         // 30 withheld
    put('comm-bridge/attachments/conv-21/message.txt', sent('task-cross', 'SECRET user-elaine prompt'));
    put(`comm-bridge/attachments/${cut}/message.txt`, '[Scheduled Task: task-cross] SECRET user-elaine long');
  } });
  const roots = {};
  for (const persona of ['admin', 'user-pan', 'user-elaine']) importPersona(dir, persona, roots[persona] = newInstall());
  assert.deepEqual(Object.values(roots).map(root => ids(root).filter(id => id > 20)), [[], [23, 28, 29], [24]]);
  assert.deepEqual(fs.readdirSync(path.join(roots['user-pan'], 'comm-bridge/attachments')), [SPILL]);
  assert.deepEqual(planReport(dir).task_prompts_rerouted,
    { 'feishu: user-pan -> withheld': 3, 'system: admin -> user-elaine': 1, 'system: admin -> withheld': 2 });
  assert.equal(verify(dir, roots).ok, true);
  const db = new DatabaseSync(path.join(roots['user-pan'], 'comm-bridge/c4.db'));
  db.exec('UPDATE conversations SET id=21 WHERE id=28'); db.close();
  assert.equal(verify(dir, roots).personas['user-pan'].problems['conversations: prompt of a task that is not here'], 1);
});

test('withholds prompts from before a task changed hands and unassigned console questions', () => {
  const sent = id => `[Scheduled Task: ${id}] SECRET old\n\n---- After completing this task, run: ~/x/cli.js done ${id}`;
  const dir = snap({ extra: ({ add, task, c4 }) => {
    c4.exec('DELETE FROM checkpoints');
    task('task-moved', 'user-elaine', 'now of elaine');
    add('user-pan', 'in', 'system', null, sent('task-moved'));             // 21 withheld
    add('user-elaine', 'in', 'system', null, sent('task-moved'));          // 22 elaine
    add('scheduler', 'in', 'system', null, sent('task-moved'));            // 23 elaine
    add(null, 'in', 'web-console', 'console', `SECRET what about ${PAN}`); // 24 withheld
    add(null, 'in', 'web-console', 'console', sent('task-pan'));           // 25 withheld
    add('admin', 'in', 'web-console', 'console', 'check');                 // 26 operator
  } });
  const roots = {};
  for (const persona of ['admin', 'user-pan', 'user-elaine']) importPersona(dir, persona, roots[persona] = newInstall());
  assert.deepEqual(Object.values(roots).map(root => ids(root).filter(id => id > 20)), [[26], [], [22, 23]]);
  assert.equal(verify(dir, roots).ok, true);
  const db = new DatabaseSync(path.join(roots['user-elaine'], 'comm-bridge/c4.db'));
  db.exec('UPDATE conversations SET id=21 WHERE id=22; UPDATE conversations SET id=24 WHERE id=23'); db.close();
  const { problems } = verify(dir, roots).personas['user-elaine'];
  assert.equal(problems['conversations: prompt sent to another persona'], 1);
  assert.equal(problems['conversations: of a retired instance or an unassigned console'], 1);
});

test('unassigned control commands must be drained before the operator import', () => {
  const dir = snap({ extra: ({ c4 }) => c4.exec("INSERT INTO control_queue(content,status) VALUES('x','running')") });
  assert.throws(() => importPersona(dir, 'admin', newInstall()), /Drain admin first.*"controls":1/);
  assert.equal(planReport(dir).unfinished['user-pan'], null);
});

test('withholds a tagged summary when one of its rows went elsewhere', () => {
  // Row 7 was written by Pan's instance into AX's chat.
  const dir = snap({ extra: ({ mark }) => mark('user-pan', 7, 7) }), pan = newInstall();
  importPersona(dir, 'user-pan', pan);
  assert.deepEqual(rows(pan, 'SELECT id,end_conversation_id AS e,no_content AS n FROM checkpoints ORDER BY id'),
    [{ id: 4, e: 6, n: 0 }, { id: 8, e: 7, n: 1 }]);
  assert.equal(planReport(dir).summaries_withheld['user-pan'], 1);
  // Verify finds one that slipped in.
  const db = new DatabaseSync(path.join(pan, 'comm-bridge/c4.db'));
  db.exec("UPDATE checkpoints SET id=7,no_content=0,summary='x' WHERE id=8"); db.close();
  assert.equal(verify(dir, { 'user-pan': pan }).personas['user-pan'].problems['checkpoints: covers rows that are not here'], 1);
});

test('copies a long message only to the owner of the row it was written for', () => {
  const dir = snap({ extra: ({ add, put }) => {
    add('user-elaine', 'in', 'feishu', `${ELAINE}|type:p2p|msg:om_a`, `see ${spillPath(SPILL)}`);            // 21
    add('user-elaine', 'in', 'feishu', `${ELAINE}|type:p2p|msg:om_b`, notice('SECRET user-pan LONG', SPILL)); // 22, a full quote
    add('user-elaine', 'in', 'feishu', `${ELAINE}|type:p2p|msg:om_c`, `${spillPath('conv-6')} ${spillPath('1-2')} ${spillPath('conv-24')}`); // 23
    add('user-elaine', 'in', 'feishu', `${ELAINE}|type:p2p|msg:om_d`, 'SECRET user-elaine whole');           // 24
    put('comm-bridge/attachments/conv-6/message.txt', 'SECRET user-pan bare and more');
    put('comm-bridge/attachments/conv-24/message.txt', 'SECRET user-elaine whole ---- reply via: x');
    put('comm-bridge/attachments/conv-4/message.txt', 'not the text of row 4');
  } });
  const pan = newInstall(), elaine = newInstall();
  const files = root => fs.readdirSync(path.join(root, 'comm-bridge/attachments')).sort();
  assert.deepEqual(importPersona(dir, 'user-elaine', elaine).long_messages, { copied: 1, missing: ['1-2'], unbound: [SPILL, 'conv-6'] });
  assert.deepEqual(importPersona(dir, 'user-pan', pan).long_messages, { copied: 2, missing: [], unbound: [] });
  assert.deepEqual([files(elaine), files(pan)], [['conv-24'], [SPILL, 'conv-6'].sort()]);
  const text = rows(elaine, 'SELECT content FROM conversations WHERE id=23')[0].content;
  assert.equal(text, `${spillPath('conv-6')} ${spillPath('1-2')} ${path.join(elaine, 'comm-bridge/attachments/conv-24/message.txt')}`);
  put(elaine, 'comm-bridge/attachments/conv-6/message.txt', 'x');
  assert.equal(verify(dir, { 'user-elaine': elaine }).personas['user-elaine'].problems['long messages: written for a row that is not here'], 1);
});

test('Dream sees new messages after a checkpoint beyond the last kept row', () => {
  const dir = snap({ extra: ({ mark }) => mark('user-pan', 7, 20) }), pan = newInstall();
  importPersona(dir, 'user-pan', pan);
  const db = new DatabaseSync(path.join(pan, 'comm-bridge/c4.db'));
  const { lastInsertRowid } = db.prepare("INSERT INTO conversations(direction,channel,endpoint_id,content,session_group) VALUES('in','feishu',?,'new','origin')").run(PAN);
  assert.equal(lastInsertRowid, 21);
  db.exec('DELETE FROM conversations WHERE id=21'); db.exec("UPDATE sqlite_sequence SET seq=6 WHERE name='conversations'"); db.close();
  assert.equal(verify(dir, { 'user-pan': pan }).personas['user-pan'].problems['conversations: new ids would start too low'], 1);
});

test('a merged instance that never wrote a summary makes Dream start at 0', () => {
  const dir = snap({ extra: ({ c4 }) => c4.exec("DELETE FROM checkpoints WHERE target_instance='scheduler'") }), admin = newInstall();
  assert.equal(importPersona(dir, 'admin', admin).dream_continues_after, 0);
});

test('reports a start-up reply that an imported message could still cause', () => {
  const stamp = minutes => new Date(Date.now() - minutes * 60_000).toISOString().slice(0, 19).replace('T', ' ');
  const recent = answered => snap({ extra: ({ add, c4 }) => {
    const set = (id, minutes) => c4.prepare('UPDATE conversations SET timestamp=? WHERE id=?').run(stamp(minutes), id);
    set(add('user-pan', 'in', 'feishu', PAN, 'hello'), 20);
    if (answered) set(add('user-pan', 'out', 'feishu', PAN, 'hi'), 19);
    else c4.prepare("UPDATE conversations SET timestamp=?,delivery_action='status-notice' WHERE id=?").run(stamp(18), add('user-pan', 'out', 'feishu', PAN, 'busy')); // no answer
  } });
  const waiting = newInstall(), dir = recent(false), { startup_reply: reply } = importPersona(dir, 'user-pan', waiting);
  assert.deepEqual(reply.groups, [`feishu:dm-${PAN}`]);
  assert.deepEqual(Object.entries(planReport(dir).startup_reply).filter(([, v]) => v).map(([k, v]) => [k, v.start_after]), [['user-pan', reply.start_after]]);
  const minutes = (Date.parse(reply.start_after) - Date.now()) / 60_000;
  assert.ok(minutes > 9 && minutes < 10.5, String(minutes));
  assert.equal(verify(dir, { 'user-pan': waiting }).ok, false);
  // The stock check agrees before and after that time, and the row is unchanged.
  const stockSays = now => {
    const script = path.join(waiting, 'startup.mjs');
    fs.writeFileSync(script, `const m=await import(${JSON.stringify(path.join(REPO, 'skills/activity-monitor/scripts/session-start-prompt.js'))});
      console.log(await m.readStartupPendingReply({},${now}))`);
    return execFileSync(process.execPath, [script], { env: { PATH: process.env.PATH, HOME: waiting, ZYLOS_DIR: waiting }, encoding: 'utf8' }).trim();
  };
  assert.deepEqual([stockSays(Date.parse(reply.start_after) - 5000), stockSays(Date.parse(reply.start_after))], ['true', 'false']);
  const answered = recent(true), target = newInstall();
  assert.equal(importPersona(answered, 'user-pan', target).startup_reply, null);
  assert.equal(verify(answered, { 'user-pan': target }).ok, true);
  assert.equal(planReport(answered).startup_reply['user-pan'], null);
});

test('a failed import names its phase and the recovery', () => {
  const dir = snap(), exec = DatabaseSync.prototype.exec;
  let commits = 0;
  mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql === 'COMMIT' && ++commits === 2) throw new Error('disk full');
    return exec.call(this, sql);
  });
  const half = newInstall();
  try { assert.throws(() => importPersona(dir, 'user-pan', half), /stopped during commit: disk full\..*Recreate the fresh target/); }
  finally { mock.restoreAll(); }
  assert.throws(() => importPersona(dir, 'user-pan', half), /stopped during checks: Target is not empty.*recreate the fresh target\. This run wrote nothing/);

  const root = newInstall();
  mock.method(process, 'getuid', () => 0);
  mock.method(fs, 'lchownSync', () => { throw new Error('EPERM'); });
  try { assert.throws(() => importPersona(dir, 'user-pan', root), /stopped during handing files to the owner: EPERM\..*Recreate the fresh target/); }
  finally { mock.restoreAll(); }
});

test('group names follow the Feishu component rule', () => {
  assert.equal(feishuGroupName(`${PAN}|msg:om_1`, 'p2p'), `dm-${PAN}`);
  assert.throws(() => feishuGroupName(PAN, undefined), /no known chat type/);
  assert.throws(() => feishuGroupName('oc bad', 'group'), /Invalid Feishu chat id/);
});

test('inventory prints names, never values', () => {
  const root = oldInstall();
  put(root, '.env', 'FEISHU_APP_SECRET=hunter2\nTZ=UTC\n');
  put(root, '.claude/settings.json', JSON.stringify({ env: { A_TOKEN: 'hunter2' },
    hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'node /x/guard.js --key hunter2' }] }] } }));
  const report = inventory(root);
  assert.deepEqual([report.shared.env, report.shared.hooks, report.shared.settings_env],
    [['FEISHU_APP_SECRET', 'TZ'], ['PreToolUse guard.js'], ['A_TOKEN']]);
  assert.doesNotMatch(JSON.stringify(report), /hunter2/);
});
