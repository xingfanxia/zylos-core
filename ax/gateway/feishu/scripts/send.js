import fs from 'node:fs';
import path from 'node:path';
import { request } from './client.js';

const files = [];
let started = false;
try {
  // The pilot's 0.9.6 broker passes [endpoint, content]. Stock passes v1 stdin.
  const [endpoint_id, content] = process.argv.slice(2);
  const packet = process.argv.length === 4
    ? { version: 1, channel: 'feishu', c4_id: 1, session_group: 'origin', endpoint_id, content }
    : JSON.parse(fs.readFileSync(0, 'utf8'));
  const attachments = packet.attachments ?? [];
  if (!Array.isArray(attachments) || attachments.length > 10) throw new Error();
  // Legacy captioned media must also be opened here, never by the operator.
  if (!attachments.length) {
    const lines = packet.content.split('\n');
    const i = lines.findIndex(line => /^\[MEDIA:\w+\]/.test(line));
    if (i >= 0) {
      const [token] = lines[i].match(/^\[MEDIA:(?:image|file|video)\]/);
      const file = lines[i].slice(token.length).trim();
      attachments.push({ kind: 'directive', path: file, name: path.basename(file) });
      lines[i] = token + '@';
      packet.content = lines.join('\n');
    }
  }
  const parts = [];
  for (const item of attachments) {
    const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
    const handle = await fs.promises.open(item.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const file = { handle };
    files.push(file);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || !stat.size || stat.size > 30 * 1024 ** 2) throw new Error();
    file.size = stat.size;
    parts.push({ name: item.name, kind: item.kind, size: stat.size });
  }
  delete packet.attachments;
  started = true;
  const { code, line } = await request({ packet, parts }, files);
  console.log(line);
  process.exitCode = code;
} catch (error) {
  const unavailable = !started || ['ENOENT', 'EACCES', 'ECONNREFUSED'].includes(error.code);
  console.log(unavailable ? 'C4-RESULT: not sent: check attachment ownership and gateway availability.'
    : 'C4-RESULT: unknown: gateway disconnected. Check before sending again.');
  process.exitCode = 1;
} finally {
  await Promise.all(files.map(({ handle }) => handle.close()));
}
