import fs from 'node:fs';
import { once } from 'node:events';
import net from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout } from 'node:timers/promises';

// A restarting gateway is back within seconds. Nothing was sent yet, so waiting is safe.
async function connect(file, until) {
  for (;;) {
    const socket = net.connect(file);
    try { await once(socket, 'connect'); return socket; }
    catch (error) {
      if (!['ENOENT', 'ECONNREFUSED'].includes(error.code) || Date.now() > until) throw error;
      await setTimeout(250);
    }
  }
}

export async function request(packet, files = []) {
  const root = process.env.ZYLOS_DIR || path.join(process.env.HOME, 'zylos');
  // Core stops a lookup after 5 s.
  const socket = await connect(fs.readFileSync(path.join(root, 'components/feishu/gateway'), 'utf8').trim(), Date.now() + (packet.lookup ? 3500 : 25000));
  socket.setTimeout(145000, () => socket.destroy(new Error('gateway timeout')));
  async function* stream() {
    yield JSON.stringify(packet) + '\n';
    for (const { handle, size } of files) {
      yield* handle.createReadStream({ autoClose: false, end: size - 1 });
    }
  }
  let response = '';
  socket.setEncoding('utf8').on('data', chunk => { response += chunk; });
  const result = new Promise((resolve, reject) => {
    socket.on('error', reject).on('close', resolve);
  });
  await Promise.all([pipeline(stream(), socket), result]);
  return JSON.parse(response);
}
