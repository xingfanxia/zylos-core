import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { service } from '../service.mjs';
import { install } from '../install.mjs';
import { tempHome } from '../../test/temp-home.mjs';

function fixture(t, single = false) {
  const home = tempHome('overload'), root = home + '/zylos';
  const name = single ? 'origin' : 'slack:cl';
  const dir = root + '/activity-monitor/session-groups/' + name, file = dir + '/rollout.jsonl';
  for (const path of [dir, root + '/comm-bridge', root + '/pm2']) fs.mkdirSync(path, { recursive: true });
  const db = new DatabaseSync(root + '/comm-bridge/c4.db');
  t.after(() => db.close());
  db.exec(`CREATE TABLE conversations(direction TEXT,status TEXT,session_group TEXT);
    CREATE TABLE session_hosts(source_group TEXT,target_group TEXT);
    CREATE TABLE control_queue(session_group TEXT,raw_content TEXT,created_at INTEGER,status TEXT,
      last_error TEXT,updated_at INTEGER,available_at INTEGER,ack_deadline_at INTEGER);`);
  const row = { sessionGroup: single ? null : name, presence: 'running', runtime: 'codex',
    status: { valid: true, state: 'busy' }, runId: 'run', sessionId: 'sid' };
  const data = { sessionMode: single ? 'single' : 'multi', groups: single ? [] : [row],
    origin: single ? row : { presence: 'not_running' } };
  const f = { home, root, file, dir, db, name, data, row, time: 1800000000000, commands: [] };
  fs.writeFileSync(dir + '/current-session.json', JSON.stringify({ ...row, ts: f.time - 1 }));
  fs.writeFileSync(dir + '/events.jsonl', JSON.stringify({ v: 1, ts: f.time - 1, runtime: 'codex',
    event: 'session_start', session_group: name, run_id: 'run', session_id: 'sid', transcript_path: file }) + '\n');
  f.event = (type = 'task_complete', code = 'server_overloaded', turn_id = String(f.time)) => {
    const payload = { type, turn_id, ...(code && { error: { codex_error_info: code } }) };
    fs.appendFileSync(file, JSON.stringify({ timestamp: new Date(f.time), type: 'event_msg', payload }) + '\n');
  };
  f.advance = seconds => { f.time += seconds * 1000; };
  let reads = 0;
  const execute = (bin, args) => {
    if (bin === 'zylos') {
      assert.deepEqual(args, ['status','--json']);
      f.onStatus?.(++reads);
      return JSON.stringify({ ok: true, data });
    }
    f.commands.push(args);
    const value = flag => args[args.indexOf(flag) + 1];
    db.prepare("INSERT INTO control_queue(session_group,raw_content,created_at,updated_at,status) VALUES(?,?,?,?,'done')")
      .run(value('--group'), value('--content'), f.time / 1000, f.time / 1000);
    if (f.lost) throw Error('lost after commit');
    return '{"ok":true,"data":{"id":1}}';
  };
  f.service = () => service({ home, now: () => f.time, execute });
  f.poll = () => f.service().resume();
  return f;
}

test('no-chain install leaves credentials and runtime selection alone, enqueues one bound control after a lost ACK', t => {
  const f = fixture(t);
  const ecosystem = f.root + '/pm2/ecosystem.config.cjs';
  fs.copyFileSync(new URL('../../../templates/pm2/ecosystem.config.cjs', import.meta.url), ecosystem);
  install(f.home);
  assert.match(fs.readFileSync(ecosystem, 'utf8'), /ax-failover/);
  assert.doesNotMatch(fs.readFileSync(ecosystem, 'utf8'), /codex\/launch.mjs/);
  assert.equal(fs.existsSync(f.root + '/.env'), false);
  assert.equal(f.service().tick(), 'disabled');
  f.db.exec("INSERT INTO conversations VALUES('in','delivered','slack:cl')");
  f.event();
  f.event('token_count', null);
  f.advance(59);
  assert.equal(f.poll(), 0);
  f.advance(1);
  f.lost = true;
  assert.equal(f.poll(), 0);
  f.advance(900);
  assert.equal(f.poll(), 0);
  assert.equal(f.commands.length, 1);
  const args = f.commands[0];
  assert.deepEqual(args.slice(0, 12), [f.root + '/.claude/skills/comm-bridge/scripts/c4-control.js','enqueue',
    '--group','slack:cl','--target-run','run','--expected-runtime','codex','--expected-session','sid',
    '--no-ack-suffix','--content']);
  assert.match(args[12], /^\[ax-overload:[a-f0-9]+:[a-f0-9]+\] Continue the interrupted work and answer unanswered messages\.$/);
  assert.equal(args[13], '--json');
});

test('consecutive interrupted turns back off per receipt and reset after success even between polls', t => {
  const f = fixture(t, true);
  for (const seconds of [60,120,240,480,600,600]) {
    f.advance(1);
    f.event();
    f.advance(seconds - 1);
    assert.equal(f.poll(), 0);
    f.advance(1);
    assert.equal(f.poll(), 1);
    assert.equal(f.poll(), 0);
  }
  f.advance(1);
  f.event('task_complete', null);
  f.advance(1);
  f.event();
  f.advance(60);
  assert.equal(f.poll(), 1);
  assert.equal(f.commands[0][3], 'origin');
  assert.equal(new Set(f.commands.map(args => args[12])).size, 7);
});

test('an idle session is resumed as well as one Zylos still shows as busy', t => {
  for (const state of ['busy', 'idle']) {
    const f = fixture(t);
    f.row.status.state = state;
    f.event();
    f.advance(60);
    assert.equal(f.poll(), 1);
  }
});

test('later starts, successes, other errors and partial writes supersede an old overload', t => {
  for (const [type, code] of [['task_started',null],['task_complete',null],['task_complete','usage_limit_exceeded'],['partial',null]]) {
    const f = fixture(t);
    f.event();
    f.advance(1);
    if (type === 'partial') fs.appendFileSync(f.file, '{"type":"event_msg"');
    else f.event(type, code);
    f.advance(700);
    assert.equal(f.poll(), 0);
    assert.deepEqual(f.commands, []);
  }
});

test('rechecks status, ready identity, transcript and pending inbound before submission', t => {
  for (const change of [
    f => { f.row.status.valid = false; },
    f => { f.row.runtime = 'claude'; }, f => { f.row.presence = 'starting'; },
    f => { f.row.runId = 'new'; }, f => { f.row.sessionId = 'new'; },
    f => fs.writeFileSync(f.dir + '/current-session.json', '{"runId":"new","sessionId":"sid"}'),
    f => f.event('task_started', null),
    f => f.db.exec("INSERT INTO conversations VALUES('in','pending','slack:cl')"),
    f => f.db.exec("INSERT INTO session_hosts VALUES('slack:source','slack:cl'); INSERT INTO conversations VALUES('in','running','slack:source')"),
  ]) {
    const f = fixture(t);
    f.event();
    f.advance(60);
    f.onStatus = n => { if (n === 2) change(f); };
    assert.equal(f.poll(), 0);
    assert.deepEqual(f.commands, []);
  }
});

test('single mode respects pending work for any address, multi only its effective group', t => {
  for (const single of [true, false]) {
    const f = fixture(t, single);
    f.event();
    f.advance(61);
    f.db.exec("INSERT INTO conversations VALUES('in','pending','slack:other')");
    assert.equal(f.poll(), single ? 0 : 1);
  }
});

test('ignores prior-session errors and mismatched SessionStart identity', t => {
  for (const change of [f => f.advance(-5), f => {
    const path = f.dir + '/events.jsonl';
    fs.writeFileSync(path, fs.readFileSync(path, 'utf8').replace('"run_id":"run"', '"run_id":"different"'));
  }]) {
    const f = fixture(t);
    change(f);
    f.event();
    f.advance(65);
    assert.equal(f.poll(), 0);
    assert.deepEqual(f.commands, []);
  }
});

function settle(f, status, reason) {
  f.db.prepare('UPDATE control_queue SET status=?,last_error=?,updated_at=? WHERE rowid=(SELECT max(rowid) FROM control_queue)')
    .run(status, reason, Math.floor(f.time / 1000));
}

test('orphaned and failed controls retry the same turn with backoff from the latest failure', t => {
  const f = fixture(t);
  f.event();
  f.advance(60);
  assert.equal(f.poll(), 1);
  for (const [status, reason, wait] of [['timeout','ORPHAN_EXPIRED',120], ['failed','ENTER_UNVERIFIED',240]]) {
    f.advance(180);
    settle(f, status, reason);
    f.advance(wait - 1);
    assert.equal(f.poll(), 0);
    f.advance(1);
    assert.equal(f.poll(), 1);
    assert.equal(f.commands.at(-1)[13], f.commands[0][13]);
  }
  f.advance(900);
  assert.equal(f.poll(), 0);
  assert.equal(f.commands.length, 3);
});

test('pending, running, delivered, stale and deliberately expired controls are never replayed', t => {
  for (const [status, reason] of [['pending',null], ['running',null], ['done',null], ['superseded',null],
    ['timeout','MANUAL_EXPIRED'], ['timeout','QUEUE_CANCELLED'], ['timeout','SESSION_ENDED'],
    ['timeout','ACK_DEADLINE_EXCEEDED'], ['timeout','STALE_TARGET'], ['failed','STALE_TARGET']]) {
    const f = fixture(t);
    f.event();
    f.advance(60);
    assert.equal(f.poll(), 1);
    settle(f, status, reason);
    f.advance(1000);
    assert.equal(f.poll(), 0, String(reason ?? status));
    assert.equal(f.commands.length, 1);
  }
});

test('new input or a replaced session prevents an orphan retry, even if the control had already pasted', t => {
  for (const change of [
    f => f.event('task_started', null),
    f => f.event('user_message', null),
    f => fs.appendFileSync(f.file, '{"type":"response_item","payload":{"type":"message","role":"user"}}\n'),
    f => f.event('task_complete', null),
    f => { f.row.sessionId = 'replacement'; },
  ]) {
    const f = fixture(t);
    f.event();
    f.advance(60);
    assert.equal(f.poll(), 1);
    settle(f, 'timeout', 'ORPHAN_EXPIRED');
    f.advance(121);
    change(f);
    assert.equal(f.poll(), 0);
    assert.equal(f.commands.length, 1);
  }
});

function work(f, status, { group = f.name, available = null, deadline = null } = {}) {
  f.db.prepare('INSERT INTO control_queue(session_group,raw_content,created_at,status,available_at,ack_deadline_at) VALUES(?,?,?,?,?,?)')
    .run(group, '[Workflow Dispatch: sample]', Math.floor(f.time / 1000), status, available, deadline);
}

test('runnable or claimed work on the same target defers the resume until a fresh transcript check', t => {
  for (const status of ['pending','running']) {
    const f = fixture(t, status === 'running');
    f.event();
    f.advance(60);
    f.onStatus = n => { if (n === 2) work(f, status, { available: f.time / 1000 }); };
    assert.equal(f.poll(), 0);
    settle(f, 'done', null);
    f.event('task_started', null);
    f.advance(30);
    assert.equal(f.poll(), 0);
    assert.deepEqual(f.commands, []);
  }
});

test('work deferral is temporary and respects group, availability and deadline', t => {
  const f = fixture(t);
  f.event();
  f.advance(60);
  const now = f.time / 1000;
  work(f, 'pending', { deadline: now });
  assert.equal(f.poll(), 0);
  f.advance(30);
  work(f, 'pending', { available: now + 600 });
  work(f, 'running', { group: 'other' });
  work(f, 'done');
  assert.equal(f.poll(), 1);
});

test('a refused turn continues only after the account passed its proof', t => {
  const f = fixture(t);
  f.event('task_complete', 'usage_limit_exceeded');
  const failed = f.time;
  f.advance(61);
  assert.equal(f.poll(), 0);
  fs.mkdirSync(f.root + '/.zylos', { recursive: true });
  fs.writeFileSync(f.root + '/.zylos/ax-failover.json', JSON.stringify({ provedAt: failed }));
  assert.equal(f.poll(), 1);
  assert.equal(f.poll(), 0);
});
