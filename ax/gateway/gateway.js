import fs from 'node:fs';
import path from 'node:path';
import { inbox } from './inbound.js';
import { listen } from './outbound.js';

export function config() {
  process.umask(0o077);
  const state = path.join(process.env.ZYLOS_DIR, 'gateway');
  const stat = fs.lstatSync(state);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('Gateway state must be private');
  const { installs, chats } = JSON.parse(fs.readFileSync(path.join(state, 'routes.json'), 'utf8'));
  const ids = Object.keys(installs);
  for (const id of ids) {
    const { root, user, gid } = installs[id];
    if (!/^[a-z][\w-]*$/.test(id) || !path.isAbsolute(root) || !Number.isInteger(gid) ||
        (!['admin', 'legacy'].includes(id) && !user) ||
        (user !== undefined && !/^[a-z_][\w-]*$/.test(user))) throw new Error('Invalid install: ' + id);
  }
  if (new Set(ids.map(id => installs[id].gid)).size !== ids.length) throw new Error('Socket groups must be distinct');
  for (const [chat, { install, legacy, grants = [] }] of Object.entries(chats)) {
    if (!/^[\w-]+$/.test(chat) || !ids.includes(install) || install === 'legacy' ||
        (legacy !== undefined && (!ids.includes('legacy') || typeof legacy !== 'string' || !/^[\w-]+$/.test(legacy))) ||
        !Array.isArray(grants) || !grants.every(id => ids.includes(id))) throw new Error('Invalid route: ' + chat);
  }
  return { state, installs, chats };
}

export async function start({ component, handleMessage, updateCursor }) {
  const { state, installs, chats } = config();
  const { resolveSessionGroup, sessionGroupFromEndpoint } = await import(path.join(component, 'src/lib/session-group.js'));
  const { parseMediaMessage } = await import(path.join(component, 'src/lib/media-directive.js'));
  const { getConfig } = await import(path.join(component, 'src/lib/config.js'));
  const { sendMessage } = await import(path.join(component, 'src/lib/message.js'));
  if (!getConfig().owner?.bound || !getConfig().owner.open_id) throw new Error('Bind the Feishu owner first');
  const notify = (chat, failed) => sendMessage(getConfig().owner.open_id, failed
    ? '会话 ' + chat + ' 有一条消息连续处理失败，已单独保留。后续消息会继续处理。'
    : 'Feishu 消息已暂存，请为会话 ' + chat + ' 配置路由。', 'open_id', 'text')
    .then(result => { if (!result.success) console.warn('[gateway] Owner notice failed'); })
    .catch(() => console.warn('[gateway] Owner notice failed'));
  const queue = inbox({ state, installs, chats, handleMessage, sessionGroupFromEndpoint, updateCursor, notify });
  if (process.env.AX_FEISHU_PREPARE) { // one pass while the service is stopped, see README
    console.log('[gateway] prepared', JSON.stringify(await queue.prepareAll(60000)));
    setTimeout(() => process.exit(0), 2000); // notices to senders are still going out
    return new Promise(() => {});
  }
  for (const id of Object.keys(installs)) {
    await listen({ directory: path.join('/run/ax-feishu', id), gid: installs[id].gid,
      state, authorize: endpoint => queue.authorize(id, endpoint), answered: endpoint => queue.answered(id, endpoint), resolveSessionGroup, parseMediaMessage,
      script: path.join(component, 'scripts/send.js') });
  }
  setInterval(queue.pump, 2000);
  return queue.enqueue;
}
