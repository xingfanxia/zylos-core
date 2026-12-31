import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tempHome } from '../../test/temp-home.mjs';

const base = path.resolve(import.meta.dirname, '..');
const run = (env, args, input) => execFileSync(process.execPath, args, { env, encoding: 'utf8', input });
function write(file, text, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode });
}

function agent(name, custom = true) {
  const home = tempHome(name);
  const root = custom ? home + '/runtime/instance' : home + '/zylos', bin = home + '/.local/bin';
  const ecosystem = root + '/pm2/ecosystem.config.cjs', native = home + '/native.mjs';
  const env = { HOME: home, ZYLOS_DIR: root, PM2_HOME: home + '/isolated-pm2', ZYLOS_SANDBOX_GATEWAY: '1',
    PATH: [root + '/bin', bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(':') };
  write(ecosystem, fs.readFileSync(path.resolve(base, '../../templates/pm2/ecosystem.config.cjs')));
  write(root + '/.zylos/runtime-profiles.json', JSON.stringify({
    active_profile: 'subscription', runtime_profiles: {
      subscription: { runtime: 'codex', codex_home: '~/.codex-subscription', model: name, reasoning_effort: 'high' },
      azure: { runtime: 'codex', codex_home: '~/.codex-azure', model: 'azure-model', reasoning_effort: 'medium',
        provider_env_key: 'AZURE_FOUNDRY_KEY' },
    }, runtime_failover: { chain: ['subscription','azure'] },
  }));
  write(home + '/.codex-subscription/auth.json', JSON.stringify({ tokens: { account_id: name } }));
  write(home + '/.codex-azure/auth.json', JSON.stringify({ OPENAI_API_KEY: 'private-azure' }));
  write(native, '#!' + process.execPath + '\n' + `
    import fs from 'node:fs';
    const { HOME, ZYLOS_DIR, PM2_HOME, CODEX_HOME, ZYLOS_WORKER_ID, AZURE_FOUNDRY_KEY } = process.env;
    console.log(JSON.stringify({ HOME, ZYLOS_DIR, PM2_HOME, CODEX_HOME, ZYLOS_WORKER_ID,
      azure: AZURE_FOUNDRY_KEY === 'private-azure', args: process.argv.slice(2), input: fs.readFileSync(0, 'utf8') }));
  `, 0o700);
  write(bin + '/codex', '#!/bin/sh\nexport AX_CODEX_BIN="' + native + '"\nexec "' + base + '/codex/launch.mjs" "$@"\n', 0o700);
  write(bin + '/tmux', '#!/bin/sh\nprintf "%s\\n" "-L ' + name + '"\n', 0o700);
  const install = () => run({ ...env, AX_CODEX_BIN: native }, [base + '/install.mjs']);
  install();
  return { home, root, bin, native, env, ecosystem, install };
}

test('a detached CL worker goes through its agent PATH shim once with the active profile and original stdin', () => {
  const { env, home, root } = agent('swe');
  const args = ['exec','--ephemeral','--disable','hooks','--disable','memories','--skip-git-repo-check','-'];
  const launch = () => JSON.parse(execFileSync('codex', args, {
    env: { ...env, ZYLOS_WORKER_ID: 'worker-4' }, input: 'work', encoding: 'utf8', timeout: 5000,
  }));
  const first = launch();
  assert.deepEqual(first.args, ['exec','-m','swe','-c','model_reasoning_effort="high"', ...args.slice(1)]);
  assert.equal(first.input, 'work');
  assert.equal(first.ZYLOS_WORKER_ID, 'worker-4');
  assert.equal(first.CODEX_HOME, home + '/.codex-subscription');
  assert.equal(first.azure, false);
  const link = root + '/.zylos/ax-home/.codex';
  fs.unlinkSync(link);
  fs.symlinkSync(home + '/.codex-azure', link);
  const next = launch();
  assert.equal(next.azure, true);
  assert.equal(next.CODEX_HOME, home + '/.codex-azure');
  assert.deepEqual(next.args, ['exec','-m','azure-model','-c','model_reasoning_effort="medium"', ...args.slice(1)]);
  assert.doesNotMatch(JSON.stringify(next), /private-azure/);
  assert.equal(fs.existsSync(home + '/.codex'), false);
});

test('each isolated PM2 ecosystem and service uses the matching root, tools and daemon', () => {
  for (const name of ['swe','reviewer']) {
    const { env, home, root, bin, ecosystem, install } = agent(name);
    install();
    fs.unlinkSync(root + '/.env'); // skip the optional dotenv lookup in the stock ecosystem fixture
    const apps = JSON.parse(run(env, ['--input-type=module','-e',
      'console.log(JSON.stringify((await import(process.argv[1])).default.apps))',ecosystem]));
    assert.equal(apps.filter(app => app.name === 'ax-failover').length, 1);
    for (const appName of ['ax-failover','activity-monitor','c4-dispatcher']) {
      const app = apps.find(a => a.name === appName);
      assert.equal(app.env.HOME, home);
      assert.equal(app.env.ZYLOS_DIR, root);
      assert.equal(app.env.PM2_HOME, env.PM2_HOME);
      assert.equal(app.env.PATH.split(':')[0], bin);
    }
    const observed = JSON.parse(run(env, ['--input-type=module','-e', `
      import { execFileSync } from 'node:child_process';
      const { service } = await import(process.argv[1]);
      const app = service({ execute(bin, args, {env,cwd}) {
        const label = execFileSync('tmux', ['list-sessions'], {env,encoding:'utf8'}).trim();
        console.log(JSON.stringify({bin, label, home:env.HOME, root:env.ZYLOS_DIR, pm2:env.PM2_HOME, cwd}));
        return JSON.stringify({ok:true,data:{sessionMode:'single',origin:{presence:'not_running'},groups:[]}});
      } });
      if (app.tick() !== 'idle') throw Error();
      app.resume();`, base + '/service.mjs']));
    assert.deepEqual(observed, { bin:'zylos', label:'-L ' + name, home, root, pm2:env.PM2_HOME, cwd:root });
    assert.ok(fs.existsSync(root + '/.zylos/ax-failover.json'));
  }
});

test('dispatcher help without ZYLOS_DIR and foreground explicit model overrides still work', () => {
  const { env, home, native } = agent('bohe', false);
  delete env.ZYLOS_DIR;
  const direct = (args, extra) => JSON.parse(run({ ...env, ...extra, AX_CODEX_BIN: native }, [base + '/codex/launch.mjs', ...args], ''));
  assert.deepEqual(direct(['--help']).args, ['--help']);
  const foreground = direct(['--model','override','prompt'], { ZYLOS_RUN_ID: 'one' });
  assert.deepEqual(foreground.args, ['--model','override','prompt']);
  assert.equal(foreground.CODEX_HOME, home + '/.codex-subscription');
});

test('stock readiness under a private HOME still finds profile paths relative to the agent home', async () => {
  const { env, home, root, native } = agent('reviewer');
  const { prepare } = await import('../codex/index.mjs');
  const shadow = root + '/.zylos/ax-home';
  const extra = prepare({ home, shadow, link: shadow + '/.codex' }, { codex_home: '~/.codex-subscription' });
  const result = JSON.parse(run({ ...env, ...extra, AX_CODEX_BIN: native },
    [base + '/codex/launch.mjs','app-server','--listen','stdio://'], ''));
  assert.equal(result.HOME, shadow);
  assert.equal(result.CODEX_HOME, home + '/.codex-subscription');
  assert.deepEqual(result.args, ['app-server','--listen','stdio://']);
});
