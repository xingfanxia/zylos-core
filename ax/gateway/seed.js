// Run once on the trusted split databases before agents begin writing.
import { config } from './gateway.js';
import { invoke, openInbox } from './inbound.js';

const { state, installs, chats } = config();
const db = openInbox(state);
const insert = db.prepare('INSERT OR IGNORE INTO inbox(id,chat,endpoint) VALUES(?,?,?)');
const active = route => route.legacy ? 'legacy' : route.install;
for (const id of new Set(Object.values(chats).map(active))) {
  let after = 0, count = 0;
  for (;;) {
    const rows = await invoke(installs[id], { seed: { after, legacy: id === 'legacy' } });
    if (!rows.length) break;
    db.exec('BEGIN IMMEDIATE');
    for (const { endpoint, instance } of rows) {
      const [chat, ...keys] = endpoint.split('|');
      const route = Object.hasOwn(chats, chat) && chats[chat];
      if (!route || active(route) !== id || (route.legacy ?? null) !== instance) continue;
      const msg = keys.find(key => /^msg:[\w-]+$/.test(key))?.slice(4);
      count += insert.run(msg || 'seed:' + endpoint, chat, endpoint).changes;
    }
    db.exec('COMMIT');
    after = rows.at(-1).cursor;
  }
  console.log(id, count, 'prior Feishu endpoints added');
}
db.close();
