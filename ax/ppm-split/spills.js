// Long-message files of the old install, attachments/<name>/message.txt.
// A path in a message proves nothing, since anybody can quote one, so a file
// belongs to a persona only when it was written for one of its own rows.
import fs from 'node:fs';
import path from 'node:path';

const PATHS = /(?:\/[\w.-]+)+\/comm-bridge\/attachments\/([\w-]+)\/message\.txt/g;
// c4-receive.js wrote <ms>-<pid>[-n] and stored this notice in the row at once.
const NOTICE = /^([\s\S]+?)(?:\.\.\.)?\n\n\[C4\] Full message \([\d.]+KB\) at: (?:\/[\w.-]+)+\/comm-bridge\/attachments\/((\d+)-[\d-]+)\/message\.txt/;
const NOTICE_SECONDS = 5;

export const isSpillNotice = text => NOTICE.test(text);
export const spillPaths = text => [...text.matchAll(PATHS)].map(([, name]) => name);
export const movePaths = (text, owned, root) => text.replace(PATHS, (old, name) =>
  (owned(name) ? path.join(root, 'comm-bridge/attachments', name, 'message.txt') : old));

export function spillNames(dir) {
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

/** Map(file name -> id of the row it was written for), for all rows of the source. */
export function bindSpills(snapshot) {
  const dir = path.join(snapshot.dir, 'attachments'), rows = new Map();
  const text = name => {
    const file = path.join(dir, name, 'message.txt');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  };
  // c4-utils.js writes conv-<row id>, starting with the whole text of the row.
  const read = snapshot.c4.prepare('SELECT content FROM conversations WHERE id=?');
  for (const name of spillNames(dir)) {
    const id = Number(/^conv-(\d+)$/.exec(name)?.[1]);
    const row = id ? read.get(id) : null;
    if (row && text(name)?.startsWith(row.content)) rows.set(name, id);
  }
  for (const row of snapshot.c4.prepare(`SELECT id,timestamp,content FROM conversations
    WHERE content LIKE '%/comm-bridge/attachments/%/message.txt%' ORDER BY id`).iterate()) {
    const [, preview, name, ms] = NOTICE.exec(row.content) ?? [];
    if (!name || rows.has(name)) continue;
    const seconds = Math.abs(Number(ms) - Date.parse(`${row.timestamp.replace(' ', 'T')}Z`)) / 1000;
    if (seconds <= NOTICE_SECONDS && text(name)?.startsWith(preview)) rows.set(name, row.id);
  }
  return rows;
}
