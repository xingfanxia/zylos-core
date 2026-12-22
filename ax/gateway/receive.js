// Fixed sudo entry point. Only this process, already the destination Unix user,
// writes its files, reads its C4 receipts, and invokes the installed CLI.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

process.umask(0o077);
const bytes = fs.readFileSync(0);
const end = bytes.indexOf(10);
const { root, media, endpoint, group, content, legacy, probe, seed } = JSON.parse(bytes.subarray(0, end));
process.env.ZYLOS_DIR = root;
process.chdir(root);
const skills = path.join(root, '.claude/skills');
const bridge = path.join(root, 'comm-bridge');
const open = () => new DatabaseSync(path.join(bridge, 'c4.db'), { readOnly: true });

// Ask the old monitor to attempt user-triggered recovery. The legacy CLI
// records failed rows and sends resend notices if called during an outage.
async function recovered() {
  const { getMonitorDir } = await import(path.join(skills, 'multi-session/instance-config.js'));
  const socket = net.connect(path.join(getMonitorDir(legacy), 'am.sock'));
  socket.setEncoding('utf8').setTimeout(30000, () => socket.destroy(new Error('monitor timeout')));
  const requestId = crypto.randomUUID();
  socket.write(JSON.stringify({ version: 1, type: 'route', requestId, channel: 'feishu',
    endpoint, noReply: false, receivedAt: Date.now() }) + '\n');
  let data = '';
  for await (const chunk of socket) {
    data += chunk;
    if (data.includes('\n')) break;
  }
  const reply = JSON.parse(data.split('\n')[0]);
  return reply.requestId === requestId && reply.recovered === true;
}

if (seed) {
  const db = open();
  const rows = db.prepare(`SELECT rowid AS cursor, endpoint_id AS endpoint,
    ${seed.legacy ? 'target_instance' : 'NULL'} AS instance FROM conversations
    WHERE direction='in' AND channel='feishu' AND instr(endpoint_id,'|')>0
      AND rowid>? ORDER BY rowid LIMIT 500`).all(seed.after);
  db.close();
  console.log(JSON.stringify({ ok: true, rows }));
} else if (media) {
  const dir = path.join(root, 'components/feishu/media/inbox');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (bytes.length - end - 1 !== media.size || path.basename(media.name) !== media.name) throw new Error('Incomplete media');
  const tmp = path.join(dir, '.' + crypto.randomUUID());
  fs.writeFileSync(tmp, bytes.subarray(end + 1), { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, path.join(dir, media.name));
  console.log('{"ok":true}');
} else {
  // Keep a separate SQLite writer lock until process exit, even if the gateway
  // dies while this CLI is still committing. Never lock or mutate C4 itself.
  const lock = new DatabaseSync(path.join(bridge, 'feishu-receive.lock'));
  lock.exec('BEGIN IMMEDIATE');
  process.on('exit', () => lock.close());
  const db = open();
  const filter = legacy ? " AND target_instance=? AND NOT (status='failed' AND coalesce(delivery_action,'') IN ('','suppressed'))" : '';
  const stored = db.prepare("SELECT 1 FROM conversations WHERE direction='in' AND channel='feishu' AND endpoint_id=?" + filter + ' LIMIT 1')
    .get(endpoint, ...(legacy ? [legacy] : []));
  db.close();
  if (stored && !probe) {
    console.log('{"ok":true,"action":"queued"}');
  } else {
    const cli = path.join(skills, 'comm-bridge/scripts/c4-receive.js');
    fs.accessSync(cli, fs.constants.R_OK);
    if (legacy && !await recovered()) process.exit(75);
    if (probe) {
      fs.accessSync(path.join(skills, 'feishu/scripts/send.js'), fs.constants.R_OK);
      console.log('{"ok":true,"action":"ready"}');
    } else {
      // Set Node's argv in-process so other users cannot read the text via ps.
      process.argv = [process.execPath, cli, '--channel', 'feishu', '--endpoint', endpoint,
        '--json', '--content', content, ...(legacy ? ['--target-instance', legacy] : ['--session-group', group])];
      await import(cli);
    }
  }
}
