import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

export function json(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT' && fallback !== undefined) return fallback; throw e; }
}

export function atomic(file, value) {
  const temp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(temp, value, { flag: 'wx', mode: 0o600, flush: true });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}

// Cooperate with codex_rotation_service.py. Never hold this across a CLI call.
export function locked(file, fn) {
  const lock = file + '.lock', tmp = lock + '.' + randomUUID();
  fs.writeFileSync(tmp, String(process.pid), { flag: 'wx', mode: 0o600 });
  try {
    try { fs.linkSync(tmp, lock); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number(fs.readFileSync(lock, 'utf8'));
      if (Number.isSafeInteger(pid) && pid > 0) {
        try { process.kill(pid, 0); } catch (err) {
          if (err.code === 'ESRCH' && Number(fs.readFileSync(lock, 'utf8')) === pid) fs.unlinkSync(lock);
        }
      }
      throw e;
    }
    try { return fn(json(file)); } finally { fs.unlinkSync(lock); }
  } finally { fs.unlinkSync(tmp); }
}

// Explicit test/caller homes stay independent of the parent process's install.
export const installRoot = home => (home === process.env.HOME && process.env.ZYLOS_DIR) || home + '/zylos';
export const expand = (file, home) => file.replace(/^~(?=\/)/, home);
export function windows(raw = {}) {
  return Object.entries(raw ?? {}).flatMap(([name, w]) => {
    const used = w?.used_percentage ?? w?.used_percent ?? w?.usedPercentage;
    const reset = w?.resets_at ?? w?.resetsAt;
    const until = typeof reset === 'number' ? reset * 1000 : Date.parse(reset);
    return Number.isFinite(used) ? [{ name, used, until: until || 0 }] : [];
  });
}

export function* sessions({ monitor }, since) {
  const root = monitor + '/session-groups';
  if (!fs.existsSync(root)) return;
  for (const group of fs.readdirSync(root, { withFileTypes: true })) {
    if (!group.isDirectory()) continue;
    const dir = root + '/' + group.name;
    const { runId, sessionId, ts } = json(dir + '/current-session.json', {});
    if (runId && sessionId && !(ts < since)) yield { dir, name: group.name, runId, sessionId };
  }
}
