import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { inbox, invoke, openInbox } from '../inbound.js';
import { mediaSourceRoots, openMediaSource } from '../../../skills/comm-bridge/scripts/c4-outbound-media.js';
import { listen } from '../outbound.js';

const scripts = path.resolve(import.meta.dirname, '../feishu/scripts');
const event = (message_id, chat_id = 'oc_dm', content = 'hello') => ({ message: { chat_id, message_id, content } });
const endpoint = (chat, id) => chat + '|type:group|msg:' + id + '|thread:omt_1|req:ou_asker';
const packet = (endpoint_id = 'oc_dm', content = 'hello') => ({
  version: 1, c4_id: 12, channel: 'feishu', session_group: 'origin', endpoint_id, content,
});

function fixture(t) {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-'));
  const cursors = [];
  const installs = { sean: { user: 'sean', root: path.join(state, 'sean') },
    legacy: { root: path.join(state, 'old') }, admin: { root: path.join(state, 'admin') } };
  const chats = { oc_dm: { install: 'sean', grants: ['admin'] }, oc_other: { install: 'admin' } };
  const oldPath = process.env.PATH;
  process.env.PATH = state + ':' + oldPath;
  t.after(() => {
    process.env.PATH = oldPath;
    fs.rmSync(state, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(state, 'sudo'), `#!/bin/sh
[ "$1 $2 $3 $4 $5" = "-n -u sean -H --" ] && [ "$#" = 7 ] || exit 9
[ -z "$FEISHU_APP_SECRET" ] || exit 10
echo "$@" >> "$(dirname "$0")/sudo-log"
shift 5
exec "$@"
`, { mode: 0o700 });
  const makeQueue = (overrides = {}) => {
    const queue = inbox({ state, installs, chats, sessionGroupFromEndpoint: e => 'group-' + e.split('|')[0] + ':topic-omt_1',
      updateCursor: (...args) => cursors.push(args),
      handleMessage: async ({ message: { chat_id, message_id, content } }, submit, dir) => {
        const file = content === 'photo' ? path.join(dir, 'photo.png') : null;
        if (file) {
          fs.writeFileSync(file, 'private photo');
          fs.writeFileSync(file + '.2.png', 'second');
        }
        submit('feishu', endpoint(chat_id, message_id), file ? 'photo ---- file: ' + file : content, null, null, file ? [file, file + '.2.png'] : []);
      }, ...overrides });
    return queue;
  };
  const setup = ({ root }) => {
    const dir = path.join(root, '.claude/skills/comm-bridge/scripts');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(root, 'comm-bridge'));
    fs.mkdirSync(path.join(root, '.claude/skills/multi-session'));
    fs.mkdirSync(path.join(root, '.claude/skills/feishu/scripts'), { recursive: true });
    fs.writeFileSync(path.join(root, '.claude/skills/feishu/scripts/send.js'), '');
    fs.writeFileSync(path.join(root, '.claude/skills/multi-session/instance-config.js'),
      "export const getMonitorDir = id => id;");
    const db = new DatabaseSync(path.join(root, 'comm-bridge/c4.db'));
    db.exec('CREATE TABLE conversations(direction, channel, endpoint_id, content, target_instance, status, delivery_action, session_group)');
    t.after(() => db.close());
    fs.writeFileSync(path.join(dir, 'c4-receive.js'), `
      import { DatabaseSync } from 'node:sqlite';
      import net from 'node:net';
      const args = process.argv.slice(2);
      const get = name => args.includes(name) ? args[args.indexOf(name)+1] : null;
      if (!args.includes('--json') || get('--channel') !== 'feishu' || process.env.FEISHU_APP_SECRET) process.exit(3);
      const db = new DatabaseSync('comm-bridge/c4.db');
      const content = get('--content');
      if (content === 'invalid' || content === 'busy') {
        console.log(JSON.stringify({ok:false,error:{code:content === 'invalid' ? 'INVALID_ARGS' : 'DB_BUSY',persisted:[]}}));
        process.exit(1);
      }
      const target = get('--target-instance');
      if (target) {
        // Like the fork, make a second decision independently of gateway preflight.
        const socket = net.connect(target + '/am.sock');
        socket.write(JSON.stringify({version:1, type:'route', requestId:'cli', channel:'feishu',
          endpoint:get('--endpoint'), noReply:false}) + '\\n');
        let data = '';
        for await (const chunk of socket) data += chunk;
        if (!JSON.parse(data).recovered) {
          const suppressed = content === 'suppressed';
          db.prepare("INSERT INTO conversations VALUES('in','feishu',?,?,?,'failed',?,null)")
            .run(get('--endpoint'),content,target,suppressed ? 'suppressed' : null);
          if (content === 'ambiguous') {
            console.log(JSON.stringify({ok:false,error:{code:'UNHEALTHY_NOTIFY_UNCERTAIN'}}));
            process.exit(1);
          }
          console.log(JSON.stringify({ok:true,action:suppressed ? 'suppressed' : 'delivered'}));
          process.exit(0);
        }
      }
      db.prepare("INSERT INTO conversations VALUES('in','feishu',?,?,?,'pending',null,?)")
        .run(get('--endpoint'),content,get('--target-instance'),get('--session-group'));
      if (content === 'lost-ack') process.exit(4);
      if (content === 'stored') {
        console.log(JSON.stringify({ok:false,error:{persisted:['D1']}}));
        process.exitCode = 1;
      } else console.log(JSON.stringify({ok:true,action:'queued'}));
    `);
    return () => db.prepare('SELECT * FROM conversations ORDER BY rowid').all();
  };
  return { state, chats, installs, cursors, makeQueue, setup };
}

test('offline user, another live install, FIFO recovery and restart dedupe', async t => {
  const { makeQueue, setup, installs, cursors, state } = fixture(t);
  const admin = setup(installs.admin);
  let q = makeQueue();
  const first = event('om_1', 'oc_dm', '--json\n$() 照片');
  q.enqueue(first);
  q.enqueue(event('om_2'));
  q.enqueue(event('om_3', 'oc_other'));
  await Promise.all([q.pump(), q.pump()]);
  assert.equal(admin().length, 1);
  assert.deepEqual(cursors, [['oc_other', 'om_3']]);
  q.close();
  const rows = setup(installs.sean);
  q = makeQueue();
  q.enqueue(first);
  await q.pump();
  q.close();
  assert.deepEqual(rows().map(r => r.content), [first.message.content, 'hello']);
  assert.equal(rows()[0].session_group, 'group-oc_dm:topic-omt_1');
  assert.deepEqual(cursors.slice(1), [['oc_dm', 'om_1'], ['oc_dm', 'om_2']]);
  assert.doesNotMatch(fs.readFileSync(path.join(state, 'sudo-log'), 'utf8'), /照片|hello|oc_dm/);
});

test('hold prepares messages without handing them over, then releases them', async t => {
  const { makeQueue, setup, installs, state } = fixture(t);
  setup(installs.sean);
  const db = new DatabaseSync(path.join(installs.sean.root, 'comm-bridge/c4.db')), queue = makeQueue(), hold = path.join(state, 'hold');
  t.after(() => { queue.close(); db.close(); });
  fs.writeFileSync(hold, '');
  queue.enqueue(event('om_held')); queue.enqueue(event('om_photo', 'oc_dm', 'photo'));
  await queue.pump(); await queue.pump();
  const rows = openInbox(state).prepare('SELECT raw,packet FROM inbox ORDER BY rowid').all();
  assert.ok(rows.length === 2 && rows.every(row => row.raw && row.packet));
  assert.equal(db.prepare('SELECT count(*) AS n FROM conversations').get().n, 0);
  fs.rmSync(hold);
  await queue.pump();
  assert.equal(db.prepare('SELECT count(*) AS n FROM conversations').get().n, 2);
});

test('a preparation pass keeps what hangs, drops nothing and delivers nothing', async t => {
  const { makeQueue, setup, installs, state } = fixture(t);
  setup(installs.sean);
  const first = makeQueue(); first.enqueue(event('om_text')); first.enqueue(event('om_hang', 'oc_dm', 'hang')); first.close();
  const queue = makeQueue({ handleMessage: ({ message: { chat_id, message_id, content } }, submit) =>
    content === 'hang' ? new Promise(() => {}) : submit('feishu', endpoint(chat_id, message_id), content) });
  t.after(queue.close);
  assert.deepEqual(await queue.prepareAll(200), { tried: 2, left: 1 });
  const db = new DatabaseSync(path.join(installs.sean.root, 'comm-bridge/c4.db')); t.after(() => db.close());
  assert.equal(db.prepare('SELECT count(*) AS n FROM conversations').get().n, 0);
  assert.equal(openInbox(state).prepare('SELECT count(*) AS n FROM inbox WHERE raw IS NOT NULL').get().n, 2);
});

test('lost C4 response reconciles on restart and D1 status-notice error is already stored', async t => {
  const { makeQueue, setup, installs, cursors } = fixture(t);
  const rows = setup(installs.sean);
  let q = makeQueue();
  q.enqueue(event('om_1', 'oc_dm', 'lost-ack'));
  q.enqueue(event('om_2', 'oc_dm', 'stored'));
  await q.pump();
  assert.equal(rows().length, 1);
  assert.equal(cursors.length, 0);
  q.close();
  q = makeQueue();
  await q.pump();
  assert.equal(cursors.length, 2);
  assert.equal(rows().length, 2);
  q.close();
});

async function monitor(t, root, ready) {
  const requests = [];
  fs.mkdirSync(path.join(root, 'sean'));
  const server = net.createServer(socket => {
    let input = '';
    socket.on('data', chunk => {
      input += chunk;
      if (!input.includes('\n')) return;
      const request = JSON.parse(input);
      requests.push(request);
      const recovered = ready(requests.length);
      socket.end(JSON.stringify({ version: 1, requestId: request.requestId, recovered,
        health: recovered ? 'ok' : 'rate_limited' }) + '\n');
    });
  });
  server.listen(path.join(root, 'sean/am.sock'));
  await once(server, 'listening');
  t.after(() => server.close());
  return requests;
}

test('unknown chat held, then routed by operator. Pilot selects explicit old instance or stock', async t => {
  const { makeQueue, setup, installs, chats } = fixture(t);
  const old = setup(installs.legacy), current = setup(installs.sean);
  chats.oc_dm.legacy = 'sean';
  await monitor(t, installs.legacy.root, () => true);
  const alerts = [];
  let q = makeQueue({ notify: chat => alerts.push(chat) });
  q.enqueue(event('om_old'));
  q.enqueue(event('om_held', 'oc_held'));
  await q.pump();
  assert.deepEqual(alerts, ['oc_held']);
  assert.equal(old().length, 1);
  assert.equal(old()[0].target_instance, 'sean');
  assert.equal(old()[0].session_group, null);
  assert.equal(current().length, 0);
  assert.throws(() => q.authorize('sean', 'oc_dm'));
  q.authorize('legacy', 'oc_dm');
  q.close();
  delete chats.oc_dm.legacy;
  chats.oc_held = { install: 'sean' };
  q = makeQueue();
  q.enqueue(event('om_new'));
  q.enqueue(event('om_old'));
  await q.pump();
  assert.throws(() => q.authorize('legacy', 'oc_dm'));
  assert.deepEqual(current().map(row => row.endpoint_id), [endpoint('oc_held', 'om_held'), endpoint('oc_dm', 'om_new')]);
  q.close();
});

test('only actual component media gets written through the target helper, mode 0600', async t => {
  const { makeQueue, setup, installs, state } = fixture(t);
  const rows = setup(installs.sean);
  const q = makeQueue();
  q.enqueue(event('om_1', 'oc_dm', 'photo'));
  q.enqueue(event('om_2', 'oc_dm', 'text ---- file: /operator/private'));
  await q.pump();
  const [, file, second] = rows()[0].content.split(' ---- file: ');
  assert.equal(fs.readFileSync(second, 'utf8'), 'second');
  assert.equal(path.dirname(file), path.join(installs.sean.root, 'components/feishu/media/inbox'));
  const reopened = await openMediaSource(file, mediaSourceRoots(installs.sean.root, { tmpRoot: installs.admin.root }));
  assert.equal(await reopened.handle.readFile('utf8'), 'private photo');
  await reopened.handle.close();
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.equal(fs.readFileSync(file, 'utf8'), 'private photo');
  assert.equal(rows()[1].content, 'text ---- file: /operator/private');
  assert.equal(fs.readFileSync(path.join(state, 'sudo-log'), 'utf8').trim().split('\n').length, 4);
  q.close();
});

test('files of a rich-text post are named by their path in the target install', async t => {
  const { makeQueue, setup, installs } = fixture(t);
  const rows = setup(installs.sean);
  const q = makeQueue({ handleMessage: async ({ message: { chat_id, message_id } }, submit, dir) => {
    const files = ['feishu-1-1-ab-plan.pdf', 'feishu-1-2-ab-image.png'].map(name => path.join(dir, name));
    for (const file of files) fs.writeFileSync(file, path.basename(file));
    submit('feishu', endpoint(chat_id, message_id), 'look\n[file: plan.pdf, saved: ' + files[0] + ']\n[image: saved: ' + files[1] +
      ']\n[file download failed: big.zip] ---- file: ' + files[0], null, null, files);
  } });
  q.enqueue(event('om_1'));
  await q.pump();
  const [body, ...suffixes] = rows()[0].content.split(' ---- file: ');
  const saved = [...body.matchAll(/saved: ([^\]]+)\]/g)].map(m => m[1]);
  assert.deepEqual(saved, suffixes);
  assert.equal(saved.length, 2);
  for (const file of saved) {
    assert.equal(path.dirname(file), path.join(installs.sean.root, 'components/feishu/media/inbox'));
    assert.ok(path.basename(file).endsWith(fs.readFileSync(file, 'utf8')));
  }
  q.close();
});

test('target lock serializes concurrent receipt checks', async t => {
  const { setup, installs } = fixture(t);
  const rows = setup(installs.admin);
  const payload = { endpoint: endpoint('oc_other', 'om_x'), group: 'group-oc_other', content: 'once' };
  await Promise.allSettled([invoke(installs.admin, payload), invoke(installs.admin, payload)]);
  await invoke(installs.admin, payload);
  assert.equal(rows().length, 1);
});

async function channel(t) {
  const { state, makeQueue } = fixture(t);
  const queue = makeQueue({ deliver: async () => {} });
  queue.enqueue(event('om_1'));
  queue.enqueue(event('om_2', 'oc_other'));
  await queue.pump();
  const directory = path.join(state, 's');
  fs.mkdirSync(directory, { mode: 0o700 });
  const script = path.join(state, 'send.mjs');
  const log = path.join(state, 'sent');
  fs.writeFileSync(script, `
    import fs from 'node:fs';
    const p = JSON.parse(fs.readFileSync(0, 'utf8'));
    const files = p.attachments?.map(a => a.path) || [];
    const marker = p.content.match(/^\\[MEDIA:\\w+\\](.*)$/m);
    if (marker) files.push(marker[1]);
    const bytes = files.map(f => [fs.readFileSync(f).length,fs.statSync(f).mode & 511]);
    fs.appendFileSync(new URL('sent', import.meta.url), JSON.stringify({p,bytes}) + '\\n');
    if (p.content === 'plain') process.exit(0);
    console.log('unrelated output');
    console.log('C4-RESULT: sent: ignored earlier line');
    if (p.content === 'failed') {
      console.log('C4-RESULT: not sent: no upload.');
      process.exit(3);
    }
    if (p.content === 'maybe') {
      console.log('C4-RESULT: unknown: verify receipt.');
      process.exit(1);
    }
    console.log('C4-RESULT: sent: message om_ok.');
  `);
  const server = await listen({ state, directory, gid: process.getgid(), script,
    authorize: endpoint => queue.authorize('sean', endpoint),
    answered: endpoint => queue.answered('sean', endpoint),
    resolveSessionGroup: async () => 'group-oc_dm:topic-omt_1',
    parseMediaMessage: content => {
      const m = content.match(/^\[MEDIA:(\w+)\](.*)$/m);
      return m && { type: m[1], path: m[2].trim() };
    } });
  const socket = path.join(directory, 'gateway.sock');
  assert.equal(fs.statSync(socket).mode & 0o777, 0o660);
  t.after(() => { server.close(); queue.close(); });
  fs.mkdirSync(path.join(state, 'components/feishu'), { recursive: true });
  fs.writeFileSync(path.join(state, 'components/feishu/gateway'), socket);
  function cli(input, args = [], name = 'send.js') {
    return new Promise(resolve => {
      const child = execFile(process.execPath, [path.join(scripts, name), ...args],
        { env: { ZYLOS_DIR: state }, timeout: 6000 }, (error, stdout, stderr) => {
          resolve({ code: error?.code ?? 0, line: stdout.trim(), stderr });
        });
      child.stdin.end(JSON.stringify(input));
    });
  }
  async function raw(header, bytes = '') {
    const client = net.connect(socket);
    let result = '';
    client.on('data', chunk => { result += chunk; });
    client.end(JSON.stringify(header) + '\n' + bytes);
    await once(client, 'close');
    return JSON.parse(result);
  }
  return { state, queue, cli, raw, sent: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [] };
}

test('socket identity, explicit grants and actual threaded reply targets', async t => {
  const { cli, raw, sent, queue } = await channel(t);
  queue.authorize('admin', 'oc_dm');
  assert.throws(() => queue.authorize('sean', 'oc_other'));
  for (const id of ['oc_other', 'oc_unknown', 'oc_dm|type:group|root:om_2', endpoint('oc_dm', 'om_2')]) {
    const req = { caller: 'admin', packet: packet(id), parts: [] };
    assert.match((await raw(req)).line, /^C4-RESULT: not sent/);
  }
  assert.equal(sent().length, 0);
  const addr = endpoint('oc_dm', 'om_1');
  const result = await cli(packet(addr));
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(sent()[0].p.endpoint_id, addr);
  assert.equal((await cli(null, [addr], 'session-group.js')).line, 'group-oc_dm:topic-omt_1');
  assert.equal((await cli(null, ['oc_other'], 'session-group.js')).code, 1);
});

test('return the last Feishu result and exit code without resending', async t => {
  const { cli, sent } = await channel(t);
  for (const [content, expected, status] of [
    ['maybe', 'unknown: verify receipt.', 1], ['failed', 'not sent: no upload.', 3],
    ['plain', 'sent: message delivered.', 0], ['text', 'sent: message om_ok.', 0],
  ]) {
    const result = await cli(packet('oc_dm', content));
    assert.equal(result.code, status, JSON.stringify(result));
    assert.equal(result.line, 'C4-RESULT: ' + expected);
  }
  assert.equal(sent().length, 4);
});

test('arrival and answer times: only a finished reply of the own install settles a chat', async t => {
  const { cli, state, queue } = await channel(t);
  const db = new DatabaseSync(path.join(state, 'inbox.db'), { readOnly: true });
  t.after(() => db.close());
  const waiting = () => db.prepare('SELECT id FROM inbox WHERE at IS NOT NULL AND answered IS NULL ORDER BY rowid').all().map(r => r.id);
  assert.deepEqual(waiting(), ['om_1', 'om_2']);
  await cli(packet('oc_dm', 'failed'));
  await cli(packet('oc_dm', 'maybe'));
  queue.answered('admin', 'oc_dm');
  assert.deepEqual(waiting(), ['om_1', 'om_2']);
  await cli(packet(endpoint('oc_dm', 'om_1')));
  assert.deepEqual(waiting(), ['om_2']);
});

test('stream pinned owner files through private staging, including captioned pilot media', async t => {
  const { state, cli, sent } = await channel(t);
  const file = path.join(state, 'source.mp4');
  fs.writeFileSync(file, Buffer.alloc(230000, 1));
  const item = { name: '视频.mp4', kind: 'file', path: file };
  const result = await cli({ ...packet(), attachments: [item, item] });
  assert.equal(result.code, 0, JSON.stringify(result));
  const legacy = await cli(null, ['oc_dm', 'caption\n[MEDIA:video]' + file + '\nafter']);
  assert.equal(legacy.code, 0, JSON.stringify(legacy));
  const [v1, old] = sent();
  assert.deepEqual(v1.bytes, [[230000, 0o600], [230000, 0o600]]);
  assert.deepEqual(old.bytes, [[230000, 0o600]]);
  assert.equal(v1.p.attachments[0].name, item.name);
  assert.notEqual(v1.p.attachments[0].path, file);
  assert.match(old.p.content, /^caption\n\[MEDIA:video\].*\/1.mp4\nafter$/);
  assert.equal(fs.readdirSync(state).some(s => s.startsWith('send-')), false);
  fs.symlinkSync(file, file + '.link');
  assert.equal((await cli({ ...packet(), attachments: [{ ...item, path: file + '.link' }] })).code, 1);
  assert.equal(sent().length, 2);
});

test('raw socket cannot submit operator paths, nested legacy media or truncated attachments', async t => {
  const { raw, sent } = await channel(t);
  const file = { kind: 'file', name: 'file', size: 10, path: '/operator/private' };
  for (const [p, parts] of [
    [{ ...packet(), attachments: [file] }, []],
    [packet('oc_dm', 'caption\n[MEDIA:file]/operator/private'), []],
    [packet(), [file]],
    [packet('oc_dm', '[MEDIA:image]/operator/private'), [{ ...file, kind: 'directive', size: 1 }]],
  ]) {
    const result = await raw({ packet: p, parts }, parts.length ? 'a' : '');
    assert.equal(result.code, 1);
  }
  assert.deepEqual(sent(), []);
});

test('legacy outage triggers only recovery probes until AM confirms recovery', async t => {
  const { makeQueue, setup, installs, chats } = fixture(t);
  const old = setup(installs.legacy);
  chats.oc_dm.legacy = 'sean';
  let queue = makeQueue();
  queue.enqueue(event('om_restart'));
  await queue.pump(); // no monitor
  assert.equal(old().length, 0);
  queue.close();
  let healthy = false;
  const requests = await monitor(t, installs.legacy.root, () => healthy);
  for (let i = 0; i < 6; ++i) {
    queue = makeQueue();
    await queue.pump();
    queue.close();
  }
  assert.equal(requests.length, 6);
  for (const req of requests) {
    assert.equal(req.version, 1);
    assert.equal(req.channel, 'feishu');
    assert.equal(req.endpoint, endpoint('oc_dm', 'om_restart'));
    assert.equal(req.noReply, false);
    assert.equal(req.type, 'route');
  }
  assert.deepEqual(old(), []);
  healthy = true;
  queue = makeQueue();
  await queue.pump();
  await queue.pump();
  assert.equal(requests.length, 8);
  assert.equal(old().length, 1);
  queue.close();
});

test('an untrusted socket directory is rejected before binding', async t => {
  const { state } = fixture(t);
  const directory = path.join(state, 'bad');
  fs.mkdirSync(directory);
  fs.chmodSync(directory, 0o770);
  await assert.rejects(listen({ directory, gid: process.getgid(), state }), /operator-owned/);
  assert.equal(fs.existsSync(path.join(directory, 'gateway.sock')), false);
});

test('seed reads as each routed UID, limits legacy by instance and preserves exact endpoints', t => {
  const { state, installs, chats, setup } = fixture(t);
  const dir = path.join(state, 'gateway');
  fs.mkdirSync(dir, { mode: 0o700 });
  chats.oc_old = { install: 'sean', legacy: 'sean' };
  for (const [gid, install] of Object.values(installs).entries()) {
    install.gid = 100 + gid;
    setup(install);
  }
  fs.writeFileSync(path.join(dir, 'routes.json'), JSON.stringify({ installs, chats }));
  const add = (id, rows) => {
    const db = new DatabaseSync(path.join(installs[id].root, 'comm-bridge/c4.db'));
    const insert = db.prepare('INSERT INTO conversations(endpoint_id,target_instance,direction,channel) VALUES(?,?,?,?)');
    db.exec('BEGIN');
    for (const [ep, instance = null, direction = 'in', channel = 'feishu'] of rows) {
      insert.run(ep, instance, direction, channel);
    }
    db.exec('COMMIT');
    db.close();
  };
  const dm = endpoint('oc_dm', 'om_sean'), previous = endpoint('oc_old', 'om_old');
  const noMsg = 'oc_dm|type:group|root:om_root|thread:omt_2';
  add('sean', [
    ...Array.from({ length: 501 }, () => [dm]), [noMsg], [endpoint('oc_other', 'om_other')],
    [endpoint('oc_dm', 'om_out'), null, 'out'], [endpoint('oc_dm', 'om_tg'), null, 'in', 'telegram'],
  ]);
  add('admin', [[endpoint('oc_dm', 'om_grant')], [endpoint('oc_other', 'om_admin')]]);
  add('legacy', [[previous, 'sean'], [endpoint('oc_old', 'om_wrong'), 'pan'], [endpoint('oc_dm', 'om_moved'), 'sean']]);
  const seed = () => execFileSync(process.execPath, [path.resolve(import.meta.dirname, '../seed.js')], {
    env: { ZYLOS_DIR: state, PATH: process.env.PATH, HOME: state }, stdio: 'pipe',
  });
  seed();
  seed();
  assert.match(fs.readFileSync(path.join(state, 'sudo-log'), 'utf8'), /-u sean/);
  const queue = inbox({ state: dir, installs, chats });
  queue.authorize('sean', dm);
  queue.authorize('sean', noMsg);
  queue.authorize('admin', endpoint('oc_other', 'om_admin'));
  queue.authorize('legacy', previous);
  for (const [caller, ep] of [['sean', dm + '|root:om_other'], ['admin', endpoint('oc_other', 'om_other')],
    ['sean', endpoint('oc_dm', 'om_grant')], ['sean', endpoint('oc_dm', 'om_moved')],
    ['legacy', endpoint('oc_old', 'om_wrong')], ['sean', endpoint('oc_dm', 'om_out')],
    ['sean', endpoint('oc_dm', 'om_tg')]]) assert.throws(() => queue.authorize(caller, ep));
  queue.enqueue(event('om_sean'));
  queue.close();
  const db = openInbox(dir);
  assert.deepEqual(db.prepare('SELECT raw FROM inbox').all().map(r => r.raw), [null, null, null, null]);
  db.close();
});

test('message faults persist across restarts, notify once, keep raw and unblock next message', async t => {
  const { state, setup, installs, makeQueue } = fixture(t);
  const replies = [], alerts = [];
  const overrides = {
    notify: (...args) => alerts.push(args),
    handleMessage: async ({ message }, submit, dir) => {
      const { message_id: id, content } = message;
      if (content === 'broken') throw new Error('cannot decode');
      const ep = endpoint(content === 'wrong' ? 'oc_other' : 'oc_dm', id);
      submit('feishu', ep, content, null, null, content === 'media' ? [path.join(dir, 'missing')] : []);
    },
  };
  const run = async () => {
    const q = makeQueue(overrides);
    await q.pump();
    q.close();
  };
  const q = makeQueue(overrides);
  for (const text of ['broken', 'wrong', 'media', 'invalid', 'good']) q.enqueue(event('om_' + text, 'oc_dm', text));
  q.close();
  for (let i = 0; i < 6; ++i) await run(); // no install, no counts
  const check = openInbox(state);
  assert.equal(check.prepare('SELECT sum(failures) AS n FROM inbox').get().n, 0);
  const rows = setup(installs.sean);
  for (let i = 0; i < 4; ++i) {
    for (let attempt = 0; attempt < (i ? 4 : 5); ++attempt) await run();
    replies.push(alerts.length);
  }
  assert.deepEqual(replies, [1, 2, 3, 4]);
  await run();
  assert.deepEqual(alerts, Array(4).fill(['oc_dm', true]));
  assert.deepEqual(rows().map(row => row.content), ['good']);
  assert.equal(check.prepare('SELECT count(*) n FROM inbox WHERE failures=5 AND raw IS NOT NULL').get().n, 4);
  check.close();
});

test('database busy retries indefinitely even when the helper can answer', async t => {
  const { state, setup, installs, makeQueue } = fixture(t);
  const rows = setup(installs.sean);
  for (let i = 0; i < 6; ++i) {
    const q = makeQueue();
    q.enqueue(event('om_busy', 'oc_dm', 'busy'));
    q.enqueue(event('om_next'));
    await q.pump();
    q.close();
  }
  const db = openInbox(state);
  assert.equal(db.prepare('SELECT count(*) n FROM inbox WHERE raw IS NOT NULL AND failures=0').get().n, 2);
  db.close();
  assert.deepEqual(rows(), []);
});

test('tmpfiles example recreates all PPM socket directories without group write access', () => {
  const lines = fs.readFileSync(new URL('../ax-feishu.conf', import.meta.url), 'utf8').split('\n').filter(l => l.startsWith('d '));
  assert.match(lines.shift(), /^d \/run\/ax-feishu\s+0711 root\s+root/);
  assert.deepEqual(lines.map(line => line.split(/\s+/).slice(1, 4)),
    ['admin','legacy','sean','pan','elaine','group'].map(name => ['/run/ax-feishu/' + name, '2710', 'operator']));
  assert.equal(new Set(lines.map(l => l.split(/\s+/)[4])).size, lines.length);
});

test('existing inbox upgrades in place and retains a malformed packet for inspection', async t => {
  const { state, setup, installs, makeQueue } = fixture(t);
  const rows = setup(installs.sean), alerts = [];
  const db = new DatabaseSync(path.join(state, 'inbox.db'));
  db.exec('CREATE TABLE inbox(id TEXT UNIQUE, chat TEXT, target TEXT, raw TEXT, packet TEXT, endpoint TEXT)');
  db.prepare('INSERT INTO inbox VALUES(?,?,?,?,?,NULL)').run('om_bad', 'oc_dm',
    JSON.stringify(['sean', null]), JSON.stringify(event('om_bad')), '{broken');
  for (let i = 0; i < 6; ++i) {
    const queue = makeQueue({ notify: chat => alerts.push(chat) });
    queue.enqueue(event('om_next'));
    await queue.pump();
    queue.close();
  }
  assert.deepEqual(alerts, ['oc_dm']);
  assert.equal(db.prepare('SELECT packet FROM inbox WHERE failures=5').get().packet, '{broken');
  assert.deepEqual(rows().map(r => r.endpoint_id), [endpoint('oc_dm', 'om_next')]);
  db.close();
});

for (const action of ['delivered', 'suppressed', 'ambiguous']) {
  test('health flips after preflight, legacy notice result is ' + action, async t => {
    const { state, makeQueue, setup, installs, chats, cursors } = fixture(t);
    const rows = setup(installs.legacy);
    chats.oc_dm.legacy = 'sean';
    const calls = await monitor(t, installs.legacy.root, n => n !== 2);
    const original = event('om_original', 'oc_dm', action);
    let q = makeQueue();
    q.enqueue(original);
    await q.pump();
    q.close();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].requestId, 'cli');
    assert.deepEqual(rows().map(r => r.status), ['failed']);
    assert.deepEqual(cursors, []);

    q = makeQueue();
    q.enqueue(original); // duplicate WS event after restart
    if (action === 'delivered') q.enqueue(event('om_resend', 'oc_dm', action));
    await q.pump();
    q.close();
    const expected = action === 'delivered' ? 'om_resend' : 'om_original';
    assert.deepEqual(rows().map(r => r.status), ['failed', 'pending']);
    assert.equal(rows()[1].endpoint_id, endpoint('oc_dm', expected));
    assert.deepEqual(cursors, [['oc_dm', expected]]);
    assert.equal(calls.length, 4);
    const db = openInbox(state);
    const retained = db.prepare('SELECT * FROM inbox WHERE id=?').get('om_original');
    db.close();
    if (action === 'delivered') {
      assert.equal(retained.legacy_notified, 1);
      assert.deepEqual(JSON.parse(retained.raw), original);
      assert.equal(JSON.parse(retained.packet).content, action);
    } else {
      assert.equal(retained.raw, null);
      assert.equal(retained.legacy_notified, 0);
    }
  });
}
