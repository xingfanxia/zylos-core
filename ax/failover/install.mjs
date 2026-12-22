import fs from 'node:fs';
import { parseEnv } from 'node:util';
import { atomic, installRoot, json } from './files.mjs';
import { prepare } from './codex/index.mjs';

// Install once before starting PM2. Repeat after Core regenerates the ecosystem.
export function install(home = process.env.HOME) {
  const root = installRoot(home), meta = root + '/.zylos', shadow = meta + '/ax-home';
  const link = shadow + '/.codex', dir = import.meta.dirname;
  const profiles = json(meta + '/runtime-profiles.json', {});
  const active = profiles.runtime_failover?.chain?.length && profiles.runtime_profiles[profiles.active_profile];
  const binaries = {};
  for (const key of ['AX_CODEX_BIN','CLAUDE_BIN']) if (process.env[key]) {
    if (!process.env[key].startsWith('/')) throw Error();
    fs.accessSync(process.env[key], fs.constants.X_OK);
    binaries[key] = process.env[key];
  }
  // CL runs multiple PM2 daemons under the same uid, each via its own -env wrapper.
  const instance = home === process.env.HOME && process.env.ZYLOS_DIR && process.env.PM2_HOME
    ? { HOME: home, ZYLOS_DIR: root, PM2_HOME: process.env.PM2_HOME } : {};
  const ecosystem = root + '/pm2/ecosystem.config.cjs', manifest = meta + '/runtime-env.manifest';
  let pm = fs.readFileSync(ecosystem, 'utf8');
  const marker = '// AX account failover';
  const anchor = '].map(protectNodeService)';
  if (!pm.includes(marker)) {
    if (!pm.includes(anchor)) throw Error('Unexpected ecosystem layout');
    const env = JSON.stringify(active ? { ...instance, ...binaries, CODEX_HOME: link, CODEX_BIN: dir + '/codex/launch.mjs' } : instance);
    const app = JSON.stringify({ name: 'ax-failover', script: dir + '/daemon.mjs', cwd: root,
      filter_env: ['ANTHROPIC_', 'CLAUDE_', 'CODEX_', 'OPENAI_', 'AZURE_'], restart_delay: 5000 });
    pm = pm.replace(anchor, () => `${marker}
    { ...${app}, env: { PATH: ENHANCED_PATH, ZYLOS_DIR, ZYLOS_PACKAGE_ROOT, ...${JSON.stringify({ ...instance, ...binaries })}, ZYLOS_COMPONENT: '' } },
  ].map(app => ['activity-monitor','c4-dispatcher','scheduler','zylos-dashboard'].includes(app.name)
    ? { ...app, env: { ...app.env, ...${env} } } : app).map(protectNodeService)`);
  }
  if (!active) return atomic(ecosystem, pm);
  fs.mkdirSync(shadow, { recursive: true, mode: 0o700 });
  if (active.codex_home) prepare({ home, shadow, link }, active);
  const read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const dotenv = read(root + '/.env'), directives = read(manifest);
  if (parseEnv(dotenv).CODEX_HOME !== link) atomic(root + '/.env', dotenv + '\nCODEX_HOME=' + JSON.stringify(link) + '\n');
  if (binaries.AX_CODEX_BIN && !/^inherit AX_CODEX_BIN$/m.test(directives)) fs.appendFileSync(manifest, '\ninherit AX_CODEX_BIN\n');
  if (!/^env\s+CODEX_HOME\s*$/m.test(directives)) fs.appendFileSync(manifest, '\nenv CODEX_HOME\n');
  atomic(ecosystem, pm);
}

if (import.meta.main) {
  try { install(); } catch { console.error('Account failover setup failed'); process.exitCode = 1; }
}
