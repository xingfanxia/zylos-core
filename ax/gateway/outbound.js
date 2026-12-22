import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { once } from 'node:events';

const refused = { code: 1, line: 'C4-RESULT: not sent: unauthorized or invalid Feishu request.' };
const unknown = 'C4-RESULT: unknown: no conclusive sender result. Check before sending again.';

export function send(script, packet) {
  return new Promise(resolve => {
    const child = execFile(process.execPath, [script], { timeout: 135000, killSignal: 'SIGKILL' }, (error, stdout) => {
      const code = error ? (Number.isInteger(error.code) ? error.code : 1) : 0;
      // Same last-result rule as c4-broker. Text and [SKIP] print no result.
      const line = stdout.split('\n').findLast(s => s.startsWith('C4-RESULT: '));
      resolve({ code, line: line || (code ? unknown : packet.content.trim() === '[SKIP]'
        ? 'C4-RESULT: not sent: skipped.' : 'C4-RESULT: sent: message delivered.') });
    });
    child.stdin.on('error', () => {}).end(JSON.stringify(packet));
  });
}

// One JSON header, then exactly the declared bytes, then EOF. No file paths on the wire.
async function receive(socket, dir, authorize) {
  let header = Buffer.alloc(0), request, fd, remaining = 0, index = 0;
  try {
    for await (let chunk of socket.iterator({ destroyOnReturn: false })) {
      if (!request) {
        const end = chunk.indexOf(10);
        header = Buffer.concat([header, end < 0 ? chunk : chunk.subarray(0, end)]);
        if (header.length > 1024 ** 2) throw new Error();
        if (end < 0) continue;
        request = JSON.parse(header);
        const { packet, lookup, parts = [] } = request;
        authorize(lookup ?? packet.endpoint_id);
        if (!Array.isArray(parts) || parts.length > 10 || (!lookup && Object.hasOwn(packet, 'attachments'))) throw new Error();
        chunk = chunk.subarray(end + 1);
      }
      while (chunk.length) {
        if (!remaining) {
          const part = request.parts[index++];
          const { size, name } = part;
          if (!Number.isSafeInteger(size) || size < 1 || size > 30 * 1024 ** 2 || typeof name !== 'string') throw new Error();
          remaining = size;
          const ext = path.extname(name).match(/^\.[a-z0-9]{1,10}$/i)?.[0] || '';
          part.path = path.join(dir, index + ext);
          fd = fs.openSync(part.path, 'wx', 0o600);
        }
        const n = fs.writeSync(fd, chunk, 0, Math.min(remaining, chunk.length));
        chunk = chunk.subarray(n);
        remaining -= n;
        if (!remaining) { fs.closeSync(fd); fd = undefined; }
      }
    }
    if (remaining || index !== (request.parts?.length ?? 0)) throw new Error();
    return request;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export async function listen({ directory, gid, state, authorize, answered, resolveSessionGroup, parseMediaMessage, script }) {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.gid !== gid || (stat.mode & 0o027)) {
    throw new Error('Expected operator-owned private setgid socket directory: ' + directory);
  }
  const file = path.join(directory, 'gateway.sock');
  if (fs.existsSync(file)) {
    if (!fs.lstatSync(file).isSocket()) throw new Error('Expected socket');
    fs.unlinkSync(file);
  }
  const server = net.createServer({ allowHalfOpen: true }, async socket => {
    socket.on('error', () => {}).setTimeout(150000, () => socket.destroy());
    let dir, result = refused;
    try {
      dir = fs.mkdtempSync(path.join(state, 'send-'));
      const { packet, parts, lookup } = await receive(socket, dir, authorize);
      if (lookup) {
        result = { group: await resolveSessionGroup(lookup) };
      } else {
        const { version, channel, c4_id, endpoint_id, session_group, content } = packet;
        if (version !== 1 || channel !== 'feishu' || typeof content !== 'string' ||
            typeof session_group !== 'string' || !session_group || !Array.isArray(parts)) throw new Error();
        const outgoing = { version, channel, c4_id, endpoint_id, session_group, content };
        if (parts.length === 1 && parts[0].kind === 'directive') {
          const media = parseMediaMessage(content);
          if (media?.path !== '@' || !['file', 'image', 'video'].includes(media.type)) throw new Error();
          outgoing.content = content.replace(/^(\[MEDIA:\w+\])@$/m, (_, token) => token + parts[0].path);
          if (parseMediaMessage(outgoing.content)?.path !== parts[0].path) throw new Error();
        } else if (parts.length) {
          if (parts.some(p => !['file', 'image'].includes(p.kind) || !p.name ||
              /[\/\0-\x1f\x7f]/.test(p.name) || (p.kind === 'image' && p.size > 10 * 1024 ** 2))) throw new Error();
          outgoing.attachments = parts.map(({ kind, name, path }) => ({ kind, name, path }));
        } else if (parseMediaMessage(content)) throw new Error();
        result = await send(script, outgoing);
        try { if (/^C4-RESULT: (sent:|not sent: skipped)/.test(result.line)) answered?.(endpoint_id); }
        catch (error) { console.warn('[gateway] Could not note the reply', error.code); }
      }
    } catch { /* Invalid headers, incomplete transfers and denials never reach send.js. */ }
    finally {
      try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); }
      catch (error) { console.warn('[gateway] Could not clear send stage', error.code); }
      socket.resume().end(JSON.stringify(result));
    }
  });
  server.listen(file);
  await once(server, 'listening');
  if (fs.statSync(file).gid !== gid) throw new Error('Incorrect socket group');
  fs.chmodSync(file, 0o660);
  return server;
}
