// Converts the shared multi-persona memory tree to the 1.2.1 single-install layout.
import fs from 'node:fs';
import path from 'node:path';

export function listFiles(root, prefix = '') {
  if (!fs.existsSync(path.join(root, prefix))) return [];
  return fs.readdirSync(path.join(root, prefix), { withFileTypes: true }).flatMap(entry => {
    const relative = path.join(prefix, entry.name);
    if (entry.name === '.git') return [];
    return entry.isDirectory() ? listFiles(root, relative) : [relative];
  }).sort();
}

/** Where one old file goes: { to, for } with for = persona or '*', or { skip }. */
export function placeFile(file, owners) {
  const [top, second, ...rest] = file.split('/');
  const tail = rest.join('/');
  const { operator } = owners;
  if (top === 'instances') {
    const persona = owners.personas.find(id => owners.sources(id).includes(second));
    if (!persona) return { skip: 'retired instance' };
    if (tail === 'state.md') return { merge: 'handoff', for: persona };
    if (tail === 'rules.md') return { merge: 'rules', for: persona };
    return { to: `reference/${second}/${tail}`, for: persona };
  }
  if (top === 'users') {
    const persona = owners.ownerOfChat(second);
    return persona ? { to: file, for: persona } : { skip: 'profile of no current persona' };
  }
  if (top === 'groups') return { to: `reference/${file}`, for: owners.group };
  if (top === 'shared') {
    const name = path.join(second, tail);
    if (['identity.md', 'references.md'].includes(name)) return { to: name, for: '*' };
    if (second === 'products') return { to: `reference/products/${tail}`, for: '*' };
    // Stock 1.2.1 keeps these two aggregates as read-only history.
    if (['reference/projects.md', 'reference/decisions.md'].includes(name)) return { to: `reference/legacy/${tail}`, for: '*' };
    if (second === 'reference') return { to: name, for: '*' };
    const profile = /^archive\/profile-\w+-(oc_[0-9a-f]+)-/.exec(name)?.[1];
    if (profile) {
      const persona = owners.personas.find(id => owners.directChats(id).some(chat => chat.startsWith(profile)));
      return persona ? { to: `archive/${tail}`, for: persona } : { skip: 'profile of no current persona' };
    }
    return { to: `archive/shared/${name}`, for: operator };
  }
  if (top === 'archive') return { to: file, for: operator };
  return second === undefined ? { to: `reference/${top}`, for: operator } : { skip: 'unknown location' };
}

const read = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '');
const TEMPLATES = path.join(import.meta.dirname, '../../templates');

export function assertFreshMemory(root) {
  const memory = path.join(root, 'memory');
  for (const file of listFiles(memory)) {
    const template = path.join(TEMPLATES, file === 'ZYLOS.md' ? file : path.join('memory', file));
    if (!fs.existsSync(template) || !fs.readFileSync(template).equals(fs.readFileSync(path.join(memory, file)))) {
      throw new Error(`Target is not empty: memory/${file} differs from the 1.2.1 template`);
    }
  }
}

/** Old paths named inside rules, tasks and notes keep working through these links. */
function link(memory, from, to) {
  const file = path.join(memory, from);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.symlinkSync(path.relative(path.dirname(file), path.join(memory, to)), file);
}

export function writeMemory(snapshot, persona, targetRoot) {
  const { dir, owners } = snapshot;
  const source = path.join(dir, 'memory'), memory = path.join(targetRoot, 'memory');
  const write = (to, text) => {
    fs.mkdirSync(path.dirname(path.join(memory, to)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(memory, to), text, { mode: 0o600 });
  };
  const report = { copied: 0, links: [], not_mapped: {} };
  const placed = new Set();
  for (const file of listFiles(source)) {
    if (!fs.lstatSync(path.join(source, file)).isFile()) continue; // old aliases such as memory/state.md
    const place = placeFile(file, owners);
    if (place.skip) {
      // Another person's file names stay private; only the operator sees the list.
      if (persona === owners.operator) (report.not_mapped[place.skip] ??= []).push(file);
      continue;
    }
    if (place.merge || ![persona, '*'].includes(place.for)) continue;
    const to = path.join(memory, place.to);
    if (placed.has(place.to)) throw new Error(`Two memory files map to ${place.to}`);
    placed.add(place.to);
    fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
    fs.copyFileSync(path.join(source, file), to);
    fs.chmodSync(to, 0o600);
    const { atime, mtime } = fs.statSync(path.join(source, file));
    fs.utimesSync(to, atime, mtime);
    report.copied++;
    if (file.startsWith('shared/reference/')) { link(memory, file, place.to); report.links.push(file); }
  }
  const folders = [...owners.sources(persona).map(id => [`instances/${id}`, `reference/${id}`]),
    ['shared/products', 'reference/products'], ['products', 'reference/products'], ['groups', 'reference/groups']];
  for (const [from, to] of folders) if (fs.existsSync(path.join(memory, to))) { link(memory, from, to); report.links.push(from); }

  // Everything the old start-up always loaded: shared role text, persona text, standing rules.
  const parts = [read(path.join(dir, 'ZYLOS.md'))];
  for (const id of owners.sources(persona)) {
    parts.push(read(path.join(dir, 'instances', id, 'ZYLOS.md')), read(path.join(source, 'instances', id, 'rules.md')));
  }
  write('ZYLOS.md', `${parts.filter(Boolean).join('\n\n')}\n`);

  // state.md is retired in 1.2.1; handoff.md of the session scope replaces it.
  const config = path.join(targetRoot, '.zylos/config.json');
  const multi = fs.existsSync(config) && JSON.parse(fs.readFileSync(config, 'utf8')).session_mode === 'multi';
  const scopes = new Map();
  for (const id of owners.sources(persona)) {
    const file = path.join(source, 'instances', id, 'state.md');
    if (!read(file)) continue;
    const direct = owners.directChats(persona);
    const scope = !multi ? 'handoff.md'
      : `session-groups/${id === persona && direct.length === 1 ? `feishu:dm-${direct[0]}` : 'origin'}/handoff.md`;
    const { mtime } = fs.statSync(file), item = scopes.get(scope) ?? { text: '', mtime };
    item.text += `## Carried over from ${id} state.md (${mtime.toISOString().slice(0, 10)})\n\n` +
      `Check each item against its current record; keep unfinished items in the next handoff.\n\n${read(file)}\n\n`;
    if (mtime < item.mtime) item.mtime = mtime;
    scopes.set(scope, item);
  }
  for (const [scope, { text, mtime }] of scopes) {
    write(scope, text);
    // Start-up shows the conversation after the handoff's mtime.
    fs.utimesSync(path.join(memory, scope), mtime, mtime);
  }
  return { ...report, handoffs: [...scopes.keys()] };
}
