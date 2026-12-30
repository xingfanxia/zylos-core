import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

export function invoke({ user, root }, payload, bytes) {
  const args = [process.execPath, path.join(import.meta.dirname, 'receive.js')];
  if (user) args.unshift('sudo', '-n', '-u', user, '-H', '--');
  return new Promise((resolve, reject) => {
    const env = { PATH: process.env.PATH, HOME: process.env.HOME };
    const child = execFile(args[0], args.slice(1), { env, cwd: '/', timeout: 75000, killSignal: 'SIGKILL' },
      (error, stdout) => {
        try {
          const reply = JSON.parse(stdout.trim().split('\n').at(-1));
          if (payload.seed && reply.ok && Array.isArray(reply.rows)) return resolve(reply.rows);
          if (payload.probe && reply.ok && reply.action === 'ready') return resolve();
          // The fork's "delivered" confirms the resend notice, not user-message acceptance.
          if (payload.legacy && !payload.probe && reply.ok === true && reply.action === 'delivered') {
            return resolve('legacy_notified');
          }
          if ((reply.ok && !payload.seed && !payload.probe && (!payload.legacy || reply.action === 'queued')) ||
              reply.error?.persisted?.includes('D1')) return resolve();
          if (['INVALID_ARGS', 'SESSION_GROUP_INVALID', 'SESSION_GROUP_TOO_LONG'].includes(reply.error?.code)) {
            return reject(Object.assign(new Error(reply.error.code), { badMessage: true }));
          }
        } catch { /* ambiguous result: the next attempt checks the actual C4 receipt */ }
        reject(new Error(error?.code || 'receiver unavailable'));
      });
    child.stdin.on('error', () => {});
    child.stdin.write(JSON.stringify({ root, ...payload }) + '\n');
    child.stdin.end(bytes);
  });
}

export function openInbox(state) {
  const db = new DatabaseSync(path.join(state, 'inbox.db'));
  db.exec(`PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS inbox(id TEXT UNIQUE, chat TEXT, target TEXT, raw TEXT, packet TEXT, endpoint TEXT);
    CREATE INDEX IF NOT EXISTS pending ON inbox(target) WHERE raw IS NOT NULL;
    CREATE INDEX IF NOT EXISTS replies ON inbox(endpoint);`);
  const columns = db.prepare('PRAGMA table_info(inbox)').all().map(c => c.name);
  if (!columns.includes('failures')) db.exec('ALTER TABLE inbox ADD COLUMN failures INTEGER NOT NULL DEFAULT 0');
  if (!columns.includes('legacy_notified')) db.exec('ALTER TABLE inbox ADD COLUMN legacy_notified INTEGER NOT NULL DEFAULT 0');
  // Times in ms, for the unanswered-message alert. Older rows have neither.
  for (const name of ['at', 'answered']) if (!columns.includes(name)) db.exec(`ALTER TABLE inbox ADD COLUMN ${name} INTEGER`);
  return db;
}

export function inbox({ state, installs, chats, handleMessage, sessionGroupFromEndpoint, updateCursor, notify, deliver = invoke }) {
  const db = openInbox(state);
  const busy = new Set();
  const backoff = new Map();
  const target = route => JSON.stringify([route.install, route.legacy ?? null]);
  const query = sql => db.prepare(sql);
  // While this file exists, messages are taken in and prepared but not handed over.
  // Replies still go out. The PPM rollback uses it to finish running work.
  const held = () => fs.existsSync(path.join(state, 'hold'));

  // Unknown chats stay private until the operator adds their route and restarts.
  for (const { chat } of query('SELECT DISTINCT chat FROM inbox WHERE target IS NULL AND raw IS NOT NULL').all()) {
    if (Object.hasOwn(chats, chat)) query('UPDATE inbox SET target=? WHERE chat=? AND target IS NULL AND raw IS NOT NULL').run(target(chats[chat]), chat);
  }
  function enqueue(data) {
    const { message_id: id, chat_id: chat } = data.message;
    if (!/^[\w-]+$/.test(id || '') || !/^[\w-]+$/.test(chat || '')) throw new Error('Missing Feishu IDs');
    const key = Object.hasOwn(chats, chat) ? target(chats[chat]) : null;
    const inserted = query('INSERT OR IGNORE INTO inbox(id,chat,target,raw,at) VALUES(?,?,?,?,?)')
      .run(id, chat, key, JSON.stringify(data), Date.now()).changes;
    if (inserted && !key) {
      console.warn('[gateway] Held unknown Feishu chat for routing:', chat);
      if (query('SELECT id FROM inbox WHERE chat=? ORDER BY rowid LIMIT 1').get(chat).id === id) notify?.(chat);
    }
  }

  function authorize(caller, endpoint) {
    if (typeof endpoint !== 'string' || !endpoint) throw new Error();
    const [chat] = endpoint.split('|');
    const route = Object.hasOwn(chats, chat) && chats[chat];
    if (!route || (caller !== (route.legacy ? 'legacy' : route.install) && !route.grants?.includes(caller))) throw new Error();
    // Feishu replies by msg/parent/root, even when chat_id says otherwise.
    // Only accept a structured reply address actually issued for this chat.
    if (endpoint !== chat && !/^\w[\w-]*\|type:(group|p2p)$/.test(endpoint) &&
        !query('SELECT 1 FROM inbox WHERE chat=? AND endpoint=?').get(chat, endpoint)) throw new Error();
  }

  // A reply or [SKIP] from the chat's own install settles what came before it.
  function answered(caller, endpoint) {
    const [chat] = endpoint.split('|');
    if (chats[chat]?.install === caller) query('UPDATE inbox SET answered=? WHERE chat=? AND at IS NOT NULL AND answered IS NULL').run(Date.now(), chat);
  }

  async function draft({ id, chat, raw, packet: stored }) {
    const dir = path.join(state, 'in-' + id);
    let packet = JSON.parse(stored);
    if (!packet) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      await handleMessage(JSON.parse(raw), (_source, endpoint, content, _reject, _success, files = []) => {
        if (!endpoint.startsWith(chat + '|') || !endpoint.split('|').includes('msg:' + id)) throw new Error('endpoint mismatch');
        packet = { endpoint, content, group: sessionGroupFromEndpoint(endpoint), files };
        query('UPDATE inbox SET packet=?,endpoint=? WHERE id=?').run(JSON.stringify(packet), endpoint, id);
      }, dir);
    }
    return packet;
  }

  async function prepare(row, install) {
    const { id, chat } = row, dir = path.join(state, 'in-' + id);
    const packet = await draft(row);
    if (packet) {
      const { endpoint, group, files } = packet;
      if (!endpoint.startsWith(chat + '|') || !endpoint.split('|').includes('msg:' + id) ||
          !packet.content || typeof packet.content !== 'string' || !Array.isArray(files) ||
          group !== sessionGroupFromEndpoint(endpoint)) throw new Error('invalid packet');
      let { content } = packet;
      if (files.length) {
        const suffix = ' ---- file: ' + files[0];
        if (!content.endsWith(suffix)) throw new Error('media mismatch');
        content = content.slice(0, -suffix.length);
        for (const [index, file] of files.entries()) {
          if (path.dirname(file) !== dir) throw new Error('unexpected media directory');
          const bytes = fs.readFileSync(file);
          const name = id + '-' + index + '-' + path.basename(file).slice(-150);
          await deliver(install, { media: { name, size: bytes.length } }, bytes)
            .catch(error => { throw Object.assign(error, { offline: true }); });
          const saved = path.join(install.root, 'components/feishu/media/inbox', name);
          // Rich-text posts also name each saved file in the message itself.
          content = content.replaceAll(file, saved) + ' ---- file: ' + saved;
        }
      }
      return { endpoint, group, content };
    }
  }

  async function processRow(row) {
    const { id, chat } = row, route = chats[chat];
    if (!route || row.target !== target(route)) throw new Error('pending route changed');
    if (held()) {
      if (!await draft(row)) query('UPDATE inbox SET raw=NULL WHERE id=?').run(id);
      return;
    }
    const { legacy } = route;
    const destination = installs[legacy ? 'legacy' : route.install];
    let packet;
    try {
      packet = await prepare(row, installs[route.install]);
      if (packet) {
        const result = await deliver(destination, { ...packet, legacy });
        if (legacy && result === 'legacy_notified') {
          query('UPDATE inbox SET legacy_notified=1 WHERE id=?').run(id);
          return;
        }
      }
    } catch (error) {
      // Keep retrying ambiguous receipts, transport failures and database outages.
      if (error.offline || (packet && !error.badMessage) ||
          ['ENOSPC', 'EIO', 'EROFS', 'ERR_SQLITE_ERROR'].includes(error.code)) throw error;
      await deliver(destination, { probe: true, endpoint: chat, legacy });
      const { failures } = query('UPDATE inbox SET failures=failures+1 WHERE id=? RETURNING failures').get(id);
      if (failures < 5) throw error;
      console.warn('[gateway] Set aside failed message', chat, id);
      notify?.(chat, true);
      return;
    }
    if (packet?.endpoint.includes('|type:group')) updateCursor(chat, id);
    query('UPDATE inbox SET raw=NULL,packet=NULL,failures=0 WHERE id=?').run(id);
    fs.rmSync(path.join(state, 'in-' + id), { recursive: true, force: true });
  }

  async function drain(key) {
    if (busy.has(key) || Date.now() < backoff.get(key)?.until) return;
    busy.add(key);
    try {
      let row;
      while ((row = query('SELECT * FROM inbox WHERE target=? AND raw IS NOT NULL AND failures<5 AND legacy_notified=0' +
        (held() ? ' AND packet IS NULL' : '') + ' ORDER BY rowid LIMIT 1').get(key))) {
        await processRow(row);
        backoff.delete(key);
      }
    } catch (error) {
      const delay = Math.min((backoff.get(key)?.delay ?? 1000) * 2, 60000);
      backoff.set(key, { delay, until: Date.now() + delay });
      console.warn('[gateway] Delivery queued for retry', key, error.code || error.message);
    } finally { busy.delete(key); }
  }
  // Without intake or hand-over: prepare what a stopped gateway left, for at most `ms`.
  async function prepareAll(ms) {
    const rows = query('SELECT * FROM inbox WHERE raw IS NOT NULL AND packet IS NULL AND target IS NOT NULL AND failures<5 AND legacy_notified=0').all();
    const work = Promise.allSettled(rows.map(async row => {
      if (!await draft(row)) query('UPDATE inbox SET raw=NULL WHERE id=?').run(row.id);
    }));
    await Promise.race([work, new Promise(done => setTimeout(done, ms))]);
    return { tried: rows.length, left: query('SELECT count(*) AS n FROM inbox WHERE raw IS NOT NULL AND packet IS NULL AND target IS NOT NULL AND failures<5').get().n };
  }
  const pump = () => Promise.all(query('SELECT DISTINCT target FROM inbox WHERE raw IS NOT NULL AND failures<5 AND legacy_notified=0 AND target IS NOT NULL')
    .all().map(({ target }) => drain(target)));
  return { enqueue, pump, prepareAll, authorize, answered, close: () => db.close() };
}
