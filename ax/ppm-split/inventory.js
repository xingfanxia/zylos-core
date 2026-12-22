// Names only: what each persona uses and the lead must provision. No values.
import fs from 'node:fs';
import path from 'node:path';

const json = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const names = dir => { try { return fs.readdirSync(dir).sort(); } catch (error) { return error.code === 'ENOENT' ? [] : [error.code]; } };
function envKeys(file) {
  try { return [...fs.readFileSync(file, 'utf8').matchAll(/^\s*(?:export\s+)?([A-Za-z_]\w*)=/gm)].map(match => match[1]); }
  catch (error) { return error.code === 'ENOENT' ? [] : [error.code]; }
}
const hooks = settings => [...new Set(Object.entries(settings?.hooks ?? {}).flatMap(([event, groups]) =>
  groups.flatMap(group => (group.hooks ?? []).map(hook => `${event} ${/[\w.-]+\.(?:m?js|cjs|py|sh)\b/.exec(hook.command ?? '')?.[0] ?? hook.type}`))))];

export function inventory(root) {
  const { instances } = json(path.join(root, 'instances.json'));
  const settings = json(path.join(root, '.claude/settings.json'));
  const report = { shared: { components: Object.keys(json(path.join(root, '.zylos/components.json')) ?? {}), env: envKeys(path.join(root, '.env')),
    skills: names(path.join(root, '.claude/skills')), hooks: hooks(settings), settings_env: Object.keys(settings?.env ?? {}) } };
  const passwd = new Map(fs.readFileSync('/etc/passwd', 'utf8').split('\n').map(line => line.split(':')).map(item => [item[0], item[5]]));
  for (const [id, { os_user: user }] of Object.entries(instances)) {
    const home = user ? passwd.get(user) : process.env.SUDO_USER ? passwd.get(process.env.SUDO_USER) : process.env.HOME;
    const own = json(path.join(home, '.claude/settings.json')), claude = json(path.join(home, '.claude.json')) ?? {};
    report[id] = { unix_user: user ?? 'operator', home: names(home), home_zylos: names(path.join(home, 'zylos')),
      env: user ? envKeys(path.join(home, 'zylos/.env')) : 'shared', claude_skills: names(path.join(home, '.claude/skills')),
      claude_hooks: hooks(own), claude_settings: Object.keys(own ?? {}), codex: names(path.join(home, '.codex')).filter(name => !/\.sqlite|\.jsonl/.test(name)),
      mcp: [...new Set([...Object.keys(claude.mcpServers ?? {}), ...Object.entries(claude.projects ?? {}).filter(([dir]) => dir.includes('zylos'))
        .flatMap(([, project]) => Object.keys(project.mcpServers ?? {}))])],
      instance_dir: names(path.join(root, 'instances', id)).filter(name => !/^activity\.log/.test(name)) };
  }
  return report;
}
