import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseEnv } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { service } from '../service.mjs';
import { install } from '../install.mjs';
import { json, locked } from '../files.mjs';
import { validateRestartRequests } from '../../../skills/activity-monitor/scripts/restart-request-store.js';
import { buildCleanEnv, loadRuntimeEnvManifest } from '../../../cli/lib/runtime/tmux-env.js';
import { tempHome } from '../../test/temp-home.mjs';

const source = path.resolve(import.meta.dirname, '../../..');
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
};
const success = data => JSON.stringify({ ok: true, data });
const session = (runtime, runId = 'old', sessionGroup = null) => ({ runtime, runId, sessionGroup, presence: 'running' });
const limits = (used, resets_at) => ({ primary: { used_percent: used, resets_at } });

function fixture(chain = ['a','b']) {
  const home = tempHome('fake'), root = home + '/zylos';
  const meta = root + '/.zylos', monitor = root + '/activity-monitor';
  const file = meta + '/runtime-profiles.json', state = meta + '/ax-failover.json';
  const all = { a: { runtime: 'claude', claude_settings_file: '~/a.json' },
    b: { runtime: 'claude', claude_settings_file: '~/b.json' },
    x: { runtime: 'codex', codex_home: '~/x', model: 'model-x', reasoning_effort: 'high' },
    y: { runtime: 'codex', codex_home: '~/y', model: 'model-y', provider_env_key: 'AZURE_FOUNDRY_KEY' } };
  const type = all[chain[0]].runtime;
  const f = { home, root, file, monitor, state, all, t: Date.now(), rows: [session(type)], calls: [], baseline: type };
  const read = () => json(file);
  f.policy = patch => {
    const doc = read();
    Object.assign(doc.runtime_failover, patch);
    write(file, doc);
  };
  write(file, { active_profile: chain[0], runtime_profiles: all, runtime_profile_changed_at: new Date(f.t - 1000),
    runtime_failover: { enabled: true, chain, switch_threshold: 95, recover_threshold: 80, min_dwell_sec: 10 } });
  for (const id of ['a','b']) write(home + '/' + id + '.json', { env: { CLAUDE_CODE_OAUTH_TOKEN: 'private-' + id } });
  write(home + '/x/auth.json', { auth_mode: 'chatgpt', tokens: { account_id: 'x' } });
  write(home + '/y/config.toml', 'model_provider = "azure"\n[model_providers.azure]\nbase_url = "https://azure.invalid/v1"\n');
  write(home + '/y/auth.json', { auth_mode: 'apikey', OPENAI_API_KEY: 'private-y' });
  write(home + '/.codex/auth.json', { sentinel: 'interactive' });
  write(root + '/.env', 'OTHER=keep\n');
  write(root + '/pm2/ecosystem.config.cjs', fs.readFileSync(source + '/templates/pm2/ecosystem.config.cjs', 'utf8'));
  f.health = (health, more = {}, runtime = type) => write(monitor + '/runtime-health/' + runtime + '.json', { health, ...more });
  f.group = monitor + '/session-groups/origin';
  f.ready = (runId, sessionId) => write(f.group + '/current-session.json', { runId, sessionId, ts: f.t });
  f.ready('old', 'live');
  f.claude = (percent, reset, runId = 'old', session_id = 'live') => write(f.group + '/statusline.json', {
    zylos: { capturedAt: f.t, runId }, session_id, rate_limits: { five_hour: { used_percentage: percent, resets_at: reset } } });
  f.roll = (id, model, quota, thread = 'live', time = f.t) => {
    const timestamp = new Date(time).toISOString();
    const rows = [{ timestamp, type: 'turn_context', payload: { model: 'original' } },
      { timestamp, type: 'event_msg', payload: { type: 'thread_settings_applied', thread_settings: { model } } },
      { timestamp, type: 'event_msg', payload: { type: 'token_count', rate_limits: quota } }];
    const transcript_path = home + '/' + id + '/sessions/2026/12/23/rollout-01-' + thread + '.jsonl';
    write(transcript_path, rows.map(x => JSON.stringify(x)).join('\n') + '\n');
    if (thread !== 'probe') fs.appendFileSync(f.group + '/events.jsonl', JSON.stringify({
      v: 1, ts: time, runtime: 'codex', event: 'session_start', session_group: 'origin',
      run_id: 'old', session_id: thread, transcript_path,
    }) + '\n');
  };
  f.execute = (bin, args, opts) => {
    f.calls.push({ bin, args, opts });
    f.before?.(bin, args, opts);
    if (bin === 'zylos' && args[0] === 'status') return success({ origin: f.rows[0] ?? { presence: 'not_running' }, groups: f.rows.slice(1) });
    if (bin === 'claude') return JSON.stringify({ subtype: 'success', result: f.reply ?? 'OK', is_error: false });
    if (bin === 'codex') {
      const id = path.basename(opts.env.CODEX_HOME);
      f.roll(id, f.model ?? 'model-' + id, f.quota, 'probe');
      return [{ type: 'thread.started', thread_id: 'probe' }, { type: 'item.completed', item: { type: 'agent_message', text: 'OK' } },
        { type: 'turn.completed' }].map(e => JSON.stringify(e)).join('\n');
    }
    if (bin === 'zylos') {
      const previousBaseline = f.baseline;
      f.baseline = args[1];
      if (opts.input) fs.appendFileSync(root + '/.env', 'CLAUDE_CODE_OAUTH_TOKEN=' + opts.input);
      return success({ previousBaseline, baseline: f.baseline, groups: f.groups });
    }
    if (bin === 'tmux') f.rows = [];
    return success({ result: 'accepted' });
  };
  f.tick = () => service({ home, execute: f.execute, now: () => f.t }).tick();
  f.probes = () => f.calls.filter(c => ['claude','codex'].includes(c.bin));
  f.active = () => read().active_profile;
  return f;
}

for (const [from, to] of [['a','b'],['a','x'],['x','a'],['x','y']]) {
  test(from + ' to ' + to + ' proves once and waits for replacement across daemon restarts', () => {
    const f = fixture([from, to]), runtime = f.all[to].runtime;
    f.health('auth_failed');
    f.health('rate_limited', {}, runtime);
    assert.equal(f.tick(), 'starting');
    assert.equal(f.tick(), 'starting');
    assert.equal(f.active(), from);
    assert.equal(f.probes().length, 1);
    const cli = f.calls.find(c => c.args[0] === 'runtime');
    assert.ok(cli.args.includes('--yes') && cli.args.includes('--no-validate'));
    assert.equal(f.calls.some(c => c.args[0]?.endsWith('/restart.js')), runtime === f.all[from].runtime);
    if (runtime === 'claude') {
      assert.equal(cli.opts.input, 'private-' + to + '\n');
      assert.equal(f.probes()[0].opts.env.CLAUDE_CODE_OAUTH_TOKEN, cli.opts.input.trim());
      assert.ok(cli.args.includes('--save-setup-token-stdin'));
    } else {
      assert.equal(fs.realpathSync(cli.opts.env.HOME + '/.codex'), f.home + '/' + to);
      assert.equal(f.probes()[0].opts.env.CODEX_HOME, f.home + '/' + to);
      if (to === 'y') assert.equal(f.probes()[0].opts.env.AZURE_FOUNDRY_KEY, 'private-y');
    }
    f.rows = [session(runtime, 'new')];
    assert.equal(f.tick(), 'verified');
    assert.equal(f.active(), to);
    assert.equal(json(f.home + '/.codex/auth.json').sentinel, 'interactive');
    for (const r of [runtime, f.all[from].runtime]) assert.ok(!fs.existsSync(f.monitor + '/runtime-health/' + r + '.json'));
    assert.doesNotMatch(JSON.stringify([f.calls.map(c => c.args), json(f.state), json(f.file)]), /private-/);
  });
}

test('threshold inclusive, minimum dwell, reset, then fresh proof before returning', () => {
  const f = fixture();
  const reset = Math.ceil(f.t / 1000) + 60;
  f.claude(95, reset);
  assert.equal(f.tick(), 'starting');
  f.rows = [session('claude','new')];
  assert.equal(f.tick(), 'verified');
  f.t += 5000;
  assert.equal(f.tick(), 'idle');
  f.t += 30000;
  assert.equal(f.tick(), 'waiting');
  assert.equal(f.probes().length, 1);
  f.t = reset * 1000;
  f.reply = 'Not logged in';
  assert.equal(f.tick(), 'waiting');
  assert.equal(f.active(), 'b');
  f.t += 61000;
  f.reply = 'OK';
  assert.equal(f.tick(), 'starting');
  assert.equal(f.probes().at(-1).opts.env.CLAUDE_CODE_OAUTH_TOKEN, 'private-a');
});

test('new holds during proof abort apply, ineligible active leaves and held tier is skipped', () => {
  const f = fixture(['a','b','x']);
  f.policy({ ineligible_profiles: ['a'] });
  f.before = bin => { if (bin === 'claude') f.policy({ hold_profiles: ['b'], external: 'keep' }); };
  assert.equal(f.tick(), 'policy changed');
  assert.equal(f.calls.length, 1);
  assert.equal(f.tick(), 'starting');
  f.rows = [session('codex','new')];
  assert.equal(f.tick(), 'verified');
  assert.equal(json(f.file).runtime_failover.external, 'keep');
  assert.deepEqual(json(f.file).runtime_failover.hold_profiles, ['b']);
});

test('partial apply persists across restart even after health removal', () => {
  const f = fixture();
  f.health('rate_limited');
  f.before = (_, args) => { if (args[0]?.endsWith('/restart.js')) throw Error('private-detail'); };
  assert.equal(f.tick(), 'apply failed, retrying');
  assert.equal(f.active(), 'a');
  assert.doesNotMatch(JSON.stringify(json(f.state)), /private/);
  f.before = null;
  assert.equal(f.tick(), 'starting');
  assert.equal(f.probes().length, 1);
  f.t += 91000;
  assert.equal(f.tick(), 'starting');
  assert.equal(f.probes().length, 2);
  f.rows = [session('claude','next')];
  assert.equal(f.tick(), 'verified');
  assert.equal(f.active(), 'b');
});

test('group restart waits for all sessions, rejects wrong runtime and times out', () => {
  const f = fixture(['a','x']);
  f.health('auth_failed');
  f.rows.push(session('claude','two','chat:one'));
  assert.equal(f.tick(), 'starting');
  f.rows = [session('codex','new'), session('claude','other','chat:one')];
  assert.equal(f.tick(), 'starting');
  f.t += 91000;
  assert.equal(f.tick(), 'starting');
  assert.equal(f.probes().length, 2);
  f.rows = [session('codex','four'), session('codex','five','chat:one')];
  assert.equal(f.tick(), 'verified');
});

// Core 1.3: a whole restart records the groups it leaves stopped, and refuses
// runtime changes until its request is closed.
function ending(f, group, runId, pending) {
  fs.mkdirSync(f.root + '/comm-bridge', { recursive: true });
  const db = new DatabaseSync(f.root + '/comm-bridge/c4.db');
  db.exec('CREATE TABLE IF NOT EXISTS run_endings(session_group PRIMARY KEY, run_id, reason, continuation_pending)');
  db.prepare("INSERT OR REPLACE INTO run_endings VALUES(?,?,'upgrade',?)").run(group, runId, pending);
  db.close();
}
const upgrade = { requestId: 'r1', reason: 'upgrade', acceptedAt: 1, runIds: ['old'] };
const manual = { requestId: 'r2', reason: 'manual_restart', acceptedAt: 1, runIds: ['other'], expectedRunId: 'other', mode: 'multi', sessionGroup: 'chat:one' };
const requests = f => f.monitor + '/restart-requests.json';
const ask = (f, rows) => {
  assert.ok(validateRestartRequests(rows));
  write(requests(f), rows);
};

test('a group Core leaves asleep after the restart does not fail the switch', () => {
  const f = fixture();
  f.health('rate_limited');
  f.rows.push(session('claude','two','chat:one'));
  assert.equal(f.tick(), 'starting');
  f.rows = [session('claude','new')];
  ending(f, 'chat:one', 'two', 1);
  assert.equal(f.tick(), 'starting'); // stopped, still to be continued
  ending(f, 'chat:one', 'two', 0);
  assert.equal(f.tick(), 'verified');
  assert.equal(f.probes().length, 1);
});

test('an ending of an earlier run does not excuse a missing group', () => {
  const f = fixture();
  f.health('rate_limited');
  f.rows.push(session('claude','two','chat:one'));
  assert.equal(f.tick(), 'starting');
  f.rows = [session('claude','new')];
  ending(f, 'chat:one', 'long-ago', 0);
  assert.equal(f.tick(), 'starting');
});

test('when every session was idle, Origin is woken once to prove the account', () => {
  const f = fixture();
  f.health('rate_limited');
  f.rows = [{ presence: 'not_running' }, session('claude','two','chat:one')];
  assert.equal(f.tick(), 'starting');
  f.rows = [];
  ending(f, 'chat:one', 'two', 0);
  assert.equal(f.tick(), 'starting');
  assert.equal(f.tick(), 'starting');
  assert.equal(f.calls.filter(c => c.args.includes('enqueue') && c.args.includes('origin')).length, 1);
  f.rows = [session('claude','awake')];
  assert.equal(f.tick(), 'verified');
  assert.equal(f.probes().length, 1);
});

test('an open restart is waited for, without another proof or a jump to the next account', () => {
  const f = fixture(['a','b','x']);
  f.health('rate_limited');
  assert.equal(f.tick(), 'starting');
  ask(f, [upgrade]);
  f.t += 300000;
  assert.equal(f.tick(), 'starting');
  // Core closes its request when the old run is gone; the new one may still be starting.
  ask(f, []);
  f.rows = [{ ...session('claude','new'), presence: 'starting' }];
  f.t += 10000;
  assert.equal(f.tick(), 'starting');
  f.rows = [session('claude','new')];
  assert.equal(f.tick(), 'verified');
  assert.equal(f.active(), 'b');
  assert.equal(f.probes().length, 1);
  assert.equal(f.calls.filter(c => c.args[0]?.endsWith('/restart.js')).length, 1);
});

test('nothing is touched while Core installs, not even by a suspended install', () => {
  for (const suspended of [false, true]) {
    const f = fixture();
    f.health('rate_limited');
    if (suspended) write(f.state, { wait: {}, suspended: true, stopped: true });
    write(f.root + '/.zylos/upgrade/active.json', {});
    assert.equal(f.tick(), 'core upgrading');
    assert.equal(f.calls.length, 0);
  }
});

test('a single restart that starts before ours is waited for', () => {
  const f = fixture(['a','b','x']);
  f.health('rate_limited');
  f.before = (_, args) => { if (args[0]?.endsWith('/restart.js')) { ask(f, [manual]); throw Error(); } };
  assert.equal(f.tick(), 'apply failed, retrying');
  f.before = null;
  f.t += 100000;
  assert.equal(f.tick(), 'core restarting');
  ask(f, []);
  assert.equal(f.tick(), 'starting');
  assert.equal(json(f.state).pending.id, 'b');
  assert.equal(json(f.state).pending.attempts, 1);
});

test('a rotated login is loaded after the restart that is already open', () => {
  const f = fixture(['x','y']);
  assert.equal(f.tick(), 'idle');
  write(f.home + '/x/auth.json', { auth_mode: 'chatgpt', tokens: { account_id: 'other' } });
  ask(f, [upgrade]);
  assert.equal(f.tick(), 'reloading');
  assert.equal(f.calls.some(c => c.args[0]?.endsWith('/restart.js')), false);
  ask(f, []);
  assert.equal(f.tick(), 'reloading');
  assert.equal(f.calls.filter(c => c.args[0]?.endsWith('/restart.js')).length, 1);
});

test('no other account is proved while any restart is open', () => {
  const f = fixture();
  f.health('rate_limited');
  ask(f, [upgrade]);
  assert.equal(f.tick(), 'core restarting');
  ask(f, [manual]);
  assert.equal(f.tick(), 'core restarting');
  assert.equal(f.probes().length, 0);
  ask(f, []);
  assert.equal(f.tick(), 'starting');
});

test('unreadable restart requests stop a switch, as they stop Core', () => {
  const f = fixture();
  f.health('rate_limited');
  write(requests(f), '{broken');
  assert.throws(() => f.tick());
  assert.equal(f.probes().length, 0);
});

test('a refusal by Core between the check and the switch does not count against the account', () => {
  const f = fixture(['a','b','x']);
  f.health('rate_limited');
  f.before = (bin, args) => { if (bin === 'zylos' && args[0] === 'runtime') { ask(f, [upgrade]); throw Error(); } };
  assert.equal(f.tick(), 'apply failed, retrying');
  f.before = null;
  assert.equal(f.tick(), 'core restarting');
  ask(f, []);
  assert.equal(f.tick(), 'starting');
  assert.equal(json(f.state).pending.id, 'b');
  assert.equal(json(f.state).pending.attempts, 1);
});

for (const quota of [undefined, 100]) test('a refused Codex run cannot hold up the restart it is part of' + (quota ? ', quota used up' : ''), () => {
  const f = fixture(['x','y']);
  f.t += 5000;
  f.ready('old', 'live');
  f.roll('x', 'model-x', quota && limits(quota, f.t / 1000 + 3600));
  fs.appendFileSync(f.home + '/x/sessions/2026/12/23/rollout-01-live.jsonl', JSON.stringify({ type: 'event_msg',
    timestamp: new Date(f.t).toISOString(), payload: { type: 'task_complete', error: { codex_error_info: 'usage_limit_exceeded' } } }) + '\n');
  f.before = (bin, _, opts) => { if (bin === 'codex' && opts.env.CODEX_HOME.endsWith('/x')) throw Error(); };
  ask(f, [upgrade]);
  assert.equal(f.tick(), 'core restarting');
  assert.deepEqual(f.calls.filter(c => c.bin === 'tmux').map(c => c.args.at(-1)), ['=zylos-group-origin']);
  assert.equal(f.calls.some(c => c.args[0] === 'runtime'), false);
  ask(f, []);
  f.rows = [session('codex', 'again')];
  assert.equal(f.tick(), 'starting');
  assert.deepEqual(json(f.state).pending.resume, ['origin']);
  f.rows = [session('codex', 'new')];
  assert.equal(f.tick(), 'verified');
  assert.ok(f.calls.some(c => c.args.includes('--target-run') && c.args.includes('new')));
});

test('a suspended install closes the restart its stopped supervisor cannot', () => {
  const f = fixture(['x','y']);
  f.roll('x','gpt-reserve');
  ask(f, [upgrade, manual]);
  f.policy({ hold_profiles: ['y'] });
  assert.equal(f.tick(), 'suspended');
  assert.deepEqual(json(requests(f)), [manual]);
  f.policy({ hold_profiles: [] });
  assert.equal(f.tick(), 'starting');
});

test('sleeping Origin receives a wake and still requires running evidence', () => {
  const f = fixture();
  f.rows = [];
  f.health('auth_failed');
  assert.equal(f.tick(), 'starting');
  assert.ok(f.calls.some(c => c.args.includes('enqueue') && c.args.includes('origin')));
  assert.equal(f.tick(), 'starting');
  f.rows = [session('claude','awake')];
  assert.equal(f.tick(), 'verified');
});

test('Codex usage ignores expired windows, honors live ones and auto_recover false', () => {
  const f = fixture(['x','a']);
  f.policy({ auto_recover: false });
  f.roll('x', 'model-x', limits(99, f.t / 1000 - 20));
  assert.equal(f.tick(), 'idle');
  f.ready('old', 'other');
  f.roll('x', 'model-x', limits(96, f.t / 1000 + 60), 'other', f.t + 1);
  assert.equal(f.tick(), 'starting');
  f.rows = [session('claude','ready')];
  assert.equal(f.tick(), 'verified');
  f.t += 70000;
  assert.equal(f.tick(), 'idle');
});

test('reserve stops managed sessions while held, resumes only after a real proof', () => {
  const f = fixture(['x','y']);
  f.roll('x','gpt-reserve');
  f.policy({ hold_profiles: ['y'] });
  assert.equal(f.tick(), 'suspended');
  assert.ok(f.calls.some(c => c.bin === 'tmux' && c.args.includes('=zylos-group-origin')));
  assert.equal(f.probes().length, 0);
  f.policy({ hold_profiles: [] });
  f.model = 'gpt-reserve';
  assert.equal(f.tick(), 'suspended');
  assert.ok(!f.calls.some(c => c.args.includes('start')));
  f.t += 61000;
  f.model = 'model-y';
  assert.equal(f.tick(), 'starting');
  assert.ok(f.calls.some(c => c.bin === 'pm2' && c.args.includes('start')));
  f.rows = [session('codex','resumed')];
  assert.equal(f.tick(), 'verified');
});

test('exclusive policy lock does not replace rotation writer or its data', () => {
  const f = fixture();
  locked(f.file, () => assert.throws(() => locked(f.file, () => assert.fail()), { code: 'EEXIST' }));
  assert.equal(fs.existsSync(f.file + '.lock'), false);
});

test('installation is idempotent, preserves stock apps and propagates the selected home through clean launch', () => {
  const f = fixture(['x','y']);
  install(f.home);
  install(f.home);
  const pm = fs.readFileSync(f.root + '/pm2/ecosystem.config.cjs','utf8');
  assert.equal(pm.match(/ax-failover"/g)?.length, 1);
  assert.match(pm, /activity-monitor/);
  assert.doesNotMatch(pm, /private-/);
  const vars = parseEnv(fs.readFileSync(f.root + '/.env','utf8'));
  assert.equal(vars.OTHER, 'keep');
  const { env } = buildCleanEnv({ processEnv: { HOME: f.home }, dotenvVars: vars, manifest: loadRuntimeEnvManifest(f.root) });
  assert.equal(fs.realpathSync(env.CODEX_HOME), f.home + '/x');
  execFileSync(process.execPath, ['--check', f.root + '/pm2/ecosystem.config.cjs']);
});

test('a retained runtime override does not cause a restart loop', () => {
  const f = fixture(['a','x']);
  f.health('auth_failed');
  const override = session('claude','kept','chat:one');
  f.rows.push(override);
  f.groups = [{ sessionGroup: 'chat:one', inherits: false, status: 'override_kept' }];
  assert.equal(f.tick(), 'starting');
  f.rows = [session('codex','current'), override];
  assert.equal(f.tick(), 'verified');
});

test('health reset keeps unrelated per-group deliveries and replay cursors, observes hook reset', () => {
  const f = fixture();
  const groups = { origin: { lastProcessedAt: 1234, pendingNotice: { eventId: 'carry' } } };
  f.health('rate_limited', { hook: { revision: 8, groups, notice: { resetAt: f.t + 600000 } } });
  assert.equal(f.tick(), 'starting');
  const h = json(f.monitor + '/runtime-health/claude.json');
  assert.deepEqual(h.hook.groups, groups);
  assert.equal(h.health, 'ok');
  assert.equal(h.hook.revision, 9);
  assert.equal(json(f.state).wait.a, f.t + 600000);
});

test('conflicting relay and settings cannot redirect the proof or the saved token', () => {
  for (const setting of ['ANTHROPIC_BASE_URL=https://relay.invalid', 'export ANTHROPIC_BASE_URL: https://relay.invalid',
    { ANTHROPIC_API_KEY: 'private-other' }, { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }]) {
    const f = fixture();
    f.health('auth_failed');
    if (typeof setting === 'string') write(f.root + '/.env', setting);
    else write(f.home + '/.claude/settings.json', { env: setting });
    assert.equal(f.tick(), 'waiting');
    assert.equal(f.calls.length, 0);
  }
});

test('only a token file Claude actually reads blocks a tier', () => {
  for (const [dir, outcome, calls] of [['/.claude', 'starting', 1], ['/zylos/.claude', 'waiting', 0]]) {
    const f = fixture();
    f.health('auth_failed');
    write(f.home + dir + '/settings.local.json', { env: { CLAUDE_CODE_OAUTH_TOKEN: 'private-other' } });
    assert.equal(f.tick(), outcome);
    assert.equal(f.probes().length, calls);
  }
});

// The CLI prints its result and exits 1 when the API refuses a request.
const apiError = (status, code, result = 'API Error') => Object.assign(Error(), { status: 1, stdout: JSON.stringify({
  type: 'result', subtype: 'success', is_error: true, api_error_status: status, api_error_code: code, result }) });

test('a rejected login that Core leaves at ok moves on only when the same account fails a proof', () => {
  for (const dead of [true, false]) {
    const f = fixture();
    f.health('ok', { hook: { lastHook: { event: 'stop_failure', error: 'authentication_failed', observedAt: f.t } } });
    f.before = (bin, args, opts) => {
      if (dead && bin === 'claude' && opts.env.CLAUDE_CODE_OAUTH_TOKEN === 'private-a') throw apiError(401);
    };
    assert.equal(f.tick(), dead ? 'starting' : 'idle');
    assert.equal(f.probes().length, dead ? 2 : 1);
    if (dead) assert.equal(json(f.state).pending.id, 'b');
    else {
      assert.equal(f.tick(), 'idle');
      assert.equal(f.probes().length, 1);
    }
  }
});

test('a dead account without an alternative is proved once until its wait ends', () => {
  const f = fixture(['a']);
  f.health('ok', { hook: { lastHook: { event: 'stop_failure', error: 'authentication_failed', observedAt: f.t } } });
  f.before = bin => { if (bin === 'claude') throw apiError(401); };
  for (const [seconds, probes] of [[0, 1], [10, 1], [301, 2], [310, 2], [320, 2], [602, 3]]) {
    const at = f.t;
    f.t += seconds * 1000;
    assert.equal(f.tick(), 'waiting');
    assert.equal(f.probes().length, probes, seconds + 's');
    f.t = at;
  }
});

test('an account Core already marked as refused is not checked again before leaving', () => {
  const f = fixture();
  f.health('auth_failed', { hook: { lastHook: { event: 'stop_failure', error: 'authentication_failed', observedAt: f.t } } });
  assert.equal(f.tick(), 'starting');
  assert.equal(f.probes().length, 1);
});

test('a success after a refused turn keeps the account when an alternative appears', () => {
  const f = fixture();
  f.policy({ hold_profiles: ['b'] });
  f.health('ok', { hook: { lastHook: { event: 'stop_failure', error: 'authentication_failed', observedAt: f.t } } });
  f.before = bin => { if (bin === 'claude') throw apiError(401); };
  assert.equal(f.tick(), 'waiting');
  f.health('ok', { hook: { lastHook: { event: 'stop', observedAt: f.t + 1000 } } });
  f.policy({ hold_profiles: [] });
  f.t += 10000;
  assert.equal(f.tick(), 'idle');
  assert.equal(f.probes().length, 1);
});

// The real answer for a held account on 2026-12-24, shortened.
const verification = () => apiError(403, 'verification_required',
  'API Error: Your account can\'t receive replies from Claude right now. You can find the next step in the Anthropic Verification Portal: https://portal.anthropic.com/verify?org=o-1');
const failedTurn = (f, error = 'unknown') => f.health('ok', { hook: { lastHook: { event: 'stop_failure', error, observedAt: f.t } } });
const withNotices = f => {
  write(f.root + '/.zylos/config.json', { alert_target: 'feishu:owner|type:p2p' });
  f.policy({ notifications: { name: 'Pan' } });
  f.dead = {};
  f.before = (bin, args, opts) => {
    const id = bin === 'claude' ? opts.env.CLAUDE_CODE_OAUTH_TOKEN.slice(-1) : bin === 'codex' ? path.basename(opts.env.CODEX_HOME) : null;
    if (f.dead[id]) throw f.dead[id]();
    if (f.sendFails && args[0]?.endsWith('/c4-send.js')) throw Error();
  };
  f.notices = () => f.calls.filter(c => c.args[0]?.endsWith('/c4-send.js'));
  f.tried = () => f.probes().map(c => c.bin === 'claude' ? c.opts.env.CLAUDE_CODE_OAUTH_TOKEN.slice(-1) : path.basename(c.opts.env.CODEX_HOME));
  return f;
};

test('an account held for identity verification goes to Codex past the other Claude account, tells the owner once and returns', () => {
  const f = withNotices(fixture(['a', 'b', 'x']));
  failedTurn(f);
  f.dead.a = verification;
  assert.equal(f.tick(), 'starting');
  assert.deepEqual(f.tried(), ['a', 'x']);
  assert.equal(f.notices().length, 0);
  f.rows = [session('codex', 'new')];
  assert.equal(f.tick(), 'verified');
  assert.equal(f.active(), 'x');
  assert.equal(json(f.state).recheck, undefined, 'a refusal on the new account is checked at once');
  const [notice] = f.notices();
  assert.deepEqual(notice.args.slice(1), ['feishu', 'owner|type:p2p']);
  assert.match(notice.opts.input, /^【Pan】账号 a .*换到 x[\s\S]*https:\/\/portal\.anthropic\.com\/verify\?org=o-1\n$/);
  for (let i = 0; i < 5; i++) { f.t += 600000; f.tick(); }
  assert.equal(f.active(), 'x');
  assert.ok(!f.tried().includes('b'));
  assert.ok(f.tried().filter(id => id === 'a').length <= 3);
  assert.equal(f.notices().length, 1);
  delete f.dead.a;
  f.t += 1800000;
  assert.equal(f.tick(), 'starting');
  f.rows = [session('claude', 'back')];
  assert.equal(f.tick(), 'verified');
  assert.equal(f.active(), 'a');
  assert.deepEqual(json(f.state).held, {});
});

test('a held backup is skipped without blocking the first account', () => {
  const f = withNotices(fixture(['a', 'b', 'x']));
  f.health('auth_failed');
  f.dead.b = verification;
  assert.equal(f.tick(), 'starting');
  assert.deepEqual(f.tried(), ['b', 'x']);
  f.rows = [session('codex', 'new')];
  assert.equal(f.tick(), 'verified');
  assert.match(f.notices()[0].opts.input, /备用账号 b/);
  f.t += 600000;
  assert.equal(f.tick(), 'starting');
  assert.equal(json(f.state).pending.id, 'a');
});

test('taking the held account out of the chain allows the other Claude account again', () => {
  const f = withNotices(fixture(['a', 'b']));
  failedTurn(f);
  f.dead.a = verification;
  assert.equal(f.tick(), 'waiting');
  assert.match(f.notices()[0].opts.input, /没有别的账号/);
  f.t += 290000;
  assert.equal(f.tick(), 'waiting');
  assert.deepEqual(f.tried(), ['a']);
  assert.equal(f.notices().length, 1);
  f.policy({ chain: ['b'] });
  assert.equal(f.tick(), 'starting');
  assert.equal(json(f.state).pending.id, 'b');
});

test('a held backup closes the Claude accounts behind it', () => {
  const f = withNotices(fixture(['a', 'b', 'c', 'x']));
  f.health('auth_failed');
  f.dead.b = verification;
  assert.equal(f.tick(), 'starting');
  assert.deepEqual(f.tried(), ['b', 'x']);
});

test('a demand for verification is noticed although Core already reports a limit', () => {
  const f = withNotices(fixture(['a', 'b', 'x']));
  f.health('rate_limited', { hook: { lastHook: { event: 'stop_failure', error: 'unknown', observedAt: f.t } } });
  f.dead.a = verification;
  assert.equal(f.tick(), 'starting');
  assert.deepEqual(f.tried(), ['a', 'x']);
});

test('a held account without an alternative stays refused through an unclear check, and leaves or recovers later', () => {
  const start = () => {
    const f = withNotices(fixture(['a', 'x']));
    failedTurn(f);
    f.dead = { a: verification, x: () => Error() };
    assert.equal(f.tick(), 'waiting');
    f.t += 301000;
    failedTurn(f);
    f.dead.a = () => apiError(529);
    assert.equal(f.tick(), 'waiting');
    return f;
  };
  const moved = start();
  delete moved.dead.x;
  moved.t += 61000;
  assert.equal(moved.tick(), 'starting');
  assert.equal(json(moved.state).pending.id, 'x');
  const back = start();
  delete back.dead.a;
  back.t += 61000;
  assert.equal(back.tick(), 'idle');
  assert.deepEqual(json(back.state).held, {});
});

test('an unknown turn error leaves only when the check blames the account', () => {
  for (const [error, outcome] of [[null, 'idle'], [() => apiError(529), 'idle'], [() => apiError(null), 'idle'],
    [() => Object.assign(Error(), { code: 'ETIMEDOUT' }), 'idle'], [() => Object.assign(Error(), { status: 1, stdout: '' }), 'idle'], [() => apiError(401), 'starting'], [() => apiError(429), 'starting']]) {
    const f = withNotices(fixture(['a', 'x']));
    failedTurn(f);
    if (error) f.dead.a = error;
    assert.equal(f.tick(), outcome, String(error));
    assert.equal(f.tick(), outcome, String(error));
    assert.equal(f.tried().filter(id => id === 'a').length, 1);
    if (outcome !== 'idle') continue;
    f.t += 61000;
    f.tick();
    assert.equal(f.tried().length, error ? 2 : 1, String(error));
    f.t += 61000;
    assert.equal(f.tick(), error ? 'starting' : 'idle', 'out of reach three times in a row');
  }
});

test('the owner hears once when no account is left, and a failing notice stops after three tries', () => {
  const f = withNotices(fixture(['a', 'x']));
  f.health('auth_failed');
  f.dead.x = () => Error();
  f.sendFails = true;
  assert.equal(f.tick(), 'waiting');
  assert.equal(f.notices().length, 0);
  f.t += 121000;
  for (let i = 0; i < 6; i++) assert.equal(f.tick(), 'waiting');
  assert.equal(f.notices().length, 3);
  assert.match(f.notices()[0].opts.input, /账号 a 用不了/);
  write(f.root + '/.zylos/config.json', { language: 'en', alert_target: 'slack:C1' });
  f.policy({ notifications: { name: 'swe', mention: '<@U1>' } });
  const s = json(f.state);
  delete s.stuck.tries;
  write(f.state, s);
  f.tick();
  assert.match(f.notices().at(-1).opts.input, /^<@U1> \[swe\] Account a cannot be used/);
});

const refusedCodex = chain => {
  const f = fixture(chain);
  f.health('ok');
  f.roll('x', 'model-x', null);
  fs.appendFileSync(f.home + '/x/sessions/2026/12/23/rollout-01-live.jsonl', JSON.stringify({ timestamp: new Date(f.t).toISOString(),
    type: 'event_msg', payload: { type: 'task_complete', error: { codex_error_info: 'usage_limit_exceeded' } } }) + '\n');
  return f;
};

test('only the refused Codex run is stopped, after the change', () => {
  const f = refusedCodex(['x','a']);
  f.rows = [session('codex'), session('codex', 'healthy', 'chat')];
  f.before = (bin, args, opts) => { if (bin === 'codex' && opts.env.CODEX_HOME.endsWith('/x')) throw Error(); };
  assert.equal(f.tick(), 'starting');
  const kills = f.calls.filter(c => c.bin === 'tmux').map(c => c.args.at(-1));
  assert.deepEqual(kills, ['=zylos-group-origin']);
  assert.ok(f.calls.findIndex(c => c.bin === 'zylos' && c.args[0] === 'runtime') < f.calls.findIndex(c => c.bin === 'tmux'));
  assert.ok(!f.calls.some(c => c.bin === 'pm2'));
  assert.deepEqual(json(f.state).pending.groups, ['origin', 'chat']);
});

test('a login replaced in place also stops the refused run', () => {
  const f = refusedCodex(['x','a']);
  write(f.state, { wait: {}, accounts: { x: 'before' } });
  assert.equal(f.tick(), 'reloading');
  assert.deepEqual(f.calls.filter(c => c.bin === 'tmux').map(c => c.args.at(-1)), ['=zylos-group-origin']);
  f.rows = [session('codex', 'new')];
  f.ready('new', 'fresh');
  f.tick();
  assert.ok(f.calls.find(c => c.args.includes('enqueue')).args.join(' ').includes('--target-run new'));
  assert.equal(f.active(), 'x');
  assert.equal(f.calls.filter(c => c.bin === 'tmux').length, 1);
});

test('a session replaced during the proof is not stopped', () => {
  const f = refusedCodex(['x','a']);
  f.before = (bin, args, opts) => {
    if (bin === 'codex' && opts.env.CODEX_HOME.endsWith('/x')) throw Error();
    if (bin === 'claude') f.rows = [session('codex', 'replacement')];
  };
  assert.equal(f.tick(), 'starting');
  assert.ok(!f.calls.some(c => c.bin === 'tmux'));
});

test('the resume message waits for the new run and is sent again after a failure', () => {
  const f = refusedCodex(['x','a']);
  let fail = true;
  f.before = (bin, args, opts) => {
    if (bin === 'codex' && opts.env.CODEX_HOME.endsWith('/x')) throw Error();
    if (args.includes('enqueue') && fail) throw Error();
  };
  const sent = () => f.calls.filter(c => c.args.includes('enqueue'));
  assert.equal(f.tick(), 'starting');
  assert.equal(sent().length, 0);
  assert.deepEqual(json(f.state).pending.resume, ['origin']);
  f.rows = [session('claude', 'new')];
  assert.throws(() => f.tick());
  assert.equal(f.active(), 'x');
  fail = false;
  assert.equal(f.tick(), 'verified');
  assert.equal(f.active(), 'a');
  assert.ok(sent().at(-1).args.join(' ').includes('--target-run new'));
});

test('a run that is first refused while writing its handoff is stopped', () => {
  const f = fixture(['x','a']);
  f.health('auth_failed');
  f.roll('x', 'model-x', null);
  assert.equal(f.tick(), 'starting');
  assert.ok(!f.calls.some(c => c.bin === 'tmux'));
  f.health('ok');
  const add = payload => fs.appendFileSync(f.home + '/x/sessions/2026/12/23/rollout-01-live.jsonl',
    JSON.stringify({ timestamp: new Date(f.t).toISOString(), type: 'event_msg', payload }) + '\n');
  add({ type: 'task_complete', error: { codex_error_info: 'unauthorized' } });
  add({ type: 'task_started' });
  assert.equal(f.tick(), 'starting');
  assert.ok(!f.calls.some(c => c.bin === 'tmux'), 'a turn that is running again is left alone');
  add({ type: 'task_complete', error: { codex_error_info: 'unauthorized' } });
  assert.equal(f.tick(), 'starting');
  assert.equal(f.calls.filter(c => c.bin === 'tmux').length, 1);
});

test('a refused Codex session keeps running while no other account works', () => {
  const f = refusedCodex(['x','a']);
  f.before = bin => { if (bin === 'codex' || bin === 'claude') throw Error(); };
  assert.equal(f.tick(), 'waiting');
  assert.ok(!f.calls.some(c => c.bin === 'tmux' || c.bin === 'pm2'));
});

test('a missing Codex home does not stop a switch that Core already asked for', () => {
  const f = fixture(['x','a']);
  f.health('auth_failed');
  fs.rmSync(f.home + '/x', { recursive: true });
  assert.equal(f.tick(), 'starting');
  assert.equal(json(f.state).pending.id, 'a');
});

test('a login replaced during the check reloads instead of leaving the account', () => {
  const f = refusedCodex(['x','a']);
  f.before = bin => { if (bin === 'codex') write(f.home + '/x/auth.json', { auth_mode: 'chatgpt', tokens: { account_id: 'x2' } }); };
  assert.equal(f.tick(), 'account changed');
  assert.equal(f.tick(), 'reloading');
  assert.equal(f.active(), 'x');
  assert.equal(json(f.state).pending, undefined);
});

test('a check that answers but reports a used-up window still leaves the account', () => {
  const f = refusedCodex(['x','a']);
  f.quota = limits(100, f.t / 1000 + 3600);
  assert.equal(f.tick(), 'starting');
  assert.equal(json(f.state).pending.id, 'a');
});

test('a Codex turn refused for its login or limit moves on without any hook', () => {
  for (const [code, outcome] of [['unauthorized', 'starting'], ['usage_limit_exceeded', 'starting'],
    [{ http_connection_failed: { http_status_code: 401 } }, 'starting'], [{ response_too_many_failed_attempts: { http_status_code: 429 } }, 'starting'],
    [{ http_connection_failed: { http_status_code: 502 } }, 'idle'], ['bad_request', 'idle']]) {
    const f = fixture(['x','y']);
    f.health('ok');
    f.roll('x', 'model-x', null);
    fs.appendFileSync(f.home + '/x/sessions/2026/12/23/rollout-01-live.jsonl', JSON.stringify({ timestamp: new Date(f.t).toISOString(),
      type: 'event_msg', payload: { type: 'task_complete', error: { codex_error_info: code } } }) + '\n');
    f.before = (bin, args, opts) => { if (bin === 'codex' && opts.env.CODEX_HOME.endsWith('/x')) throw Error(); };
    assert.equal(f.tick(), outcome);
  }
});

test('the recovery threshold is applied to the actual Codex proof and its reset is retained', () => {
  const f = fixture(['x','a']);
  f.health('auth_failed');
  assert.equal(f.tick(), 'starting');
  f.rows = [session('claude','ready')];
  assert.equal(f.tick(), 'verified');
  f.t += 301000;
  f.quota = limits(81, f.t / 1000 + 3600);
  assert.equal(f.tick(), 'waiting');
  assert.equal(f.active(), 'a');
  assert.equal(json(f.state).wait.x, f.t + 3600000);
});

test('credential file changed between proof and ready requires a new proof', () => {
  const f = fixture();
  f.health('auth_failed');
  assert.equal(f.tick(), 'starting');
  write(f.home + '/b.json', { env: { CLAUDE_CODE_OAUTH_TOKEN: 'private-replaced' } });
  f.rows = [session('claude','new')];
  assert.equal(f.tick(), 'starting');
  assert.equal(f.active(), 'a');
  assert.equal(f.probes().length, 2);
});

test('a concurrent owner changing active_profile is never overwritten by an older apply', () => {
  const f = fixture(['a','b','x']);
  f.health('auth_failed');
  assert.equal(f.tick(), 'starting');
  write(f.file, { ...json(f.file), active_profile: 'x' });
  f.rows = [session('claude','new')];
  assert.equal(f.tick(), 'profile changed');
  assert.equal(f.active(), 'x');
});

test('two failed applies move on to the next proven tier', () => {
  const f = fixture(['a','b','x']);
  f.health('auth_failed');
  f.before = (bin, args) => { if (bin === 'zylos' && args[1] === 'claude') throw Error('not ready'); };
  assert.equal(f.tick(), 'apply failed, retrying');
  assert.equal(f.tick(), 'apply failed, retrying');
  assert.equal(f.tick(), 'starting');
  assert.equal(f.probes().at(-1).bin, 'codex');
  f.rows = [session('codex','new')];
  assert.equal(f.tick(), 'verified');
});

test('Codex launch pins the selected real home and injects Azure only into the child environment', () => {
  const f = fixture(['y','x']);
  install(f.home);
  assert.match(fs.readFileSync(f.home + '/y/config.toml', 'utf8'), /^openai_base_url = "https:\/\/azure.invalid\/v1"/);
  const fake = f.home + '/fake-codex';
  write(fake, '#!' + process.execPath + '\n' +
    'console.log(JSON.stringify({dir:process.env.CODEX_HOME, key:process.env.AZURE_FOUNDRY_KEY === "private-y", args:process.argv.slice(2)}))\n');
  fs.chmodSync(fake, 0o700);
  const output = execFileSync(process.execPath, [source + '/ax/failover/codex/launch.mjs','--no-daemon'], {
    encoding: 'utf8', env: { HOME: f.home, ZYLOS_DIR: f.root, ZYLOS_RUN_ID: 'run',
      CODEX_HOME: f.root + '/.zylos/ax-home/.codex', AX_CODEX_BIN: fake, PATH: process.env.PATH },
  });
  assert.deepEqual(JSON.parse(output), { dir: f.home + '/y', key: true, args: ['-m','model-y','--no-daemon'] });
  assert.doesNotMatch(output, /private-y/);
});

test('switching to an interactive Codex home is rejected even by alias', () => {
  const f = fixture(['a','x']);
  const doc = json(f.file);
  doc.runtime_profiles.x.codex_home = '~/alias';
  fs.symlinkSync(f.home + '/.codex', f.home + '/alias');
  write(f.file, doc);
  f.health('auth_failed');
  assert.equal(f.tick(), 'waiting');
  assert.equal(f.probes().length, 0);
});

test('a rotated Codex account cannot inherit a different account’s proof', () => {
  const f = fixture(['a','x']);
  f.health('auth_failed');
  f.before = bin => {
    if (bin === 'codex') write(f.home + '/x/auth.json', { tokens: { account_id: 'different' } });
  };
  assert.equal(f.tick(), 'waiting');
  assert.equal(f.active(), 'a');
  assert.equal(f.calls.length, 1);
});

test('the deployed ecosystem exports one sidecar and persistent Codex settings to stock services', () => {
  const f = fixture(['x','y']);
  install(f.home);
  // Avoid the template's optional dotenv lookup in this dependency-free fixture.
  fs.unlinkSync(f.root + '/.env');
  const apps = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e',
    'const pm = await import(process.argv[1]); console.log(JSON.stringify(pm.default.apps))',
    f.root + '/pm2/ecosystem.config.cjs'], {
    encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: f.home, ZYLOS_DIR: f.root, ZYLOS_SANDBOX_GATEWAY: '1' },
  }));
  assert.equal(apps.filter(app => app.name === 'ax-failover').length, 1);
  for (const name of ['activity-monitor','c4-dispatcher','scheduler','zylos-dashboard']) {
    const app = apps.find(app => app.name === name);
    assert.equal(fs.realpathSync(app.env.CODEX_HOME), f.home + '/x');
    assert.ok(app.env.CODEX_BIN.endsWith('/codex/launch.mjs'));
  }
});

function usageWindows(f, five, weekly) {
  const now = Math.floor(f.t / 1000), short = now + 1800, week = now + 42 * 3600;
  write(f.group + '/statusline.json', { zylos: { capturedAt: f.t, runId: 'old' }, session_id: 'live', rate_limits: {
    five_hour: { used_percentage: five, resets_at: short },
    seven_day: { used_percentage: weekly, resets_at: week },
  } });
  return { now, short, week };
}

test('only the five-hour window is full, weekly 10% and stale hook data cannot extend it', () => {
  const f = fixture();
  const { now, short, week } = usageWindows(f, 100, 10);
  f.health('rate_limited', { cooldownUntil: now + 45, hook: {
    notice: { resetAt: week * 1000 },
    outageQuota: { snapshot: { rateLimits: { sevenDay: { usedPercentage: 100, resetsAt: week } } } },
  } });
  assert.equal(f.tick(), 'starting');
  assert.equal(json(f.state).wait.a, short * 1000);
  assert.equal(json(f.state).lastLimit.source, 'quota');
  f.rows = [session('claude', 'next')];
  assert.equal(f.tick(), 'verified');
  f.t = short * 1000 - 1;
  assert.equal(f.tick(), 'waiting');
  assert.equal(f.probes().length, 1);
  f.t++;
  assert.equal(f.tick(), 'starting');
  assert.equal(f.probes().at(-1).opts.env.CLAUDE_CODE_OAUTH_TOKEN, 'private-a');
});

test('rate limit with no full window uses the short cooldown instead of a weekly hint', () => {
  for (const source of ['none', 'notice', 'outage', 'resetTime']) {
    const f = fixture();
    const { now, week } = usageWindows(f, 20, 10);
    const hook = {};
    if (source === 'notice') hook.notice = { resetAt: week * 1000 };
    if (source === 'outage') hook.outageQuota = { snapshot: { rateLimits: {
      sevenDay: { usedPercentage: 100, resetsAt: week },
    } } };
    f.health('rate_limited', { cooldownUntil: now + 45, hook,
      rateLimitResetTime: source === 'resetTime' ? new Date(week * 1000).toISOString() : '' });
    assert.equal(f.tick(), 'starting');
    assert.equal(json(f.state).wait.a, (now + 45) * 1000, source);
    assert.equal(json(f.state).lastLimit.source, 'cooldownUntil');
  }
});

test('threshold departure ignores weekly usage above recovery but below the switch threshold', () => {
  const f = fixture();
  const { short } = usageWindows(f, 95, 90);
  assert.equal(f.tick(), 'starting');
  assert.equal(json(f.state).wait.a, short * 1000);
});

test('two exhausted windows schedule a proof at the first reset', () => {
  const f = fixture();
  const { short } = usageWindows(f, 100, 100);
  assert.equal(f.tick(), 'starting');
  assert.equal(json(f.state).wait.a, short * 1000);
});

test('expired or missing limits use the short fallback, with the source recorded', () => {
  const f = fixture();
  f.health('rate_limited', { cooldownUntil: Math.floor(f.t / 1000) - 1, hook: { notice: { resetAt: f.t - 1 } } });
  assert.equal(f.tick(), 'starting');
  assert.deepEqual(json(f.state).lastLimit, { id: 'a', source: 'fallback', until: f.t + 300000 });
});

test('a recovery proof over both thresholds schedules its next attempt at the first reset', () => {
  const f = fixture(['x','a']);
  f.health('auth_failed');
  assert.equal(f.tick(), 'starting');
  f.rows = [session('claude','ready')];
  assert.equal(f.tick(), 'verified');
  f.t += 301000;
  const reset = Math.floor(f.t / 1000) + 45;
  f.quota = { primary: { used_percent: 100, resets_at: reset },
    secondary: { used_percent: 88, resets_at: reset + 42 * 3600 } };
  assert.equal(f.tick(), 'waiting');
  assert.equal(json(f.state).wait.x, reset * 1000);
});

test('a final 99% Claude status line from A during restart cannot eject B', () => {
  const f = fixture(['a','b','x']);
  f.claude(99, f.t / 1000 + 1200);
  assert.equal(f.tick(), 'starting');
  f.t += 2000;
  f.claude(99, f.t / 1000 + 1200);
  f.rows = [session('claude', 'replacement')];
  f.ready('replacement', 'current');
  assert.equal(f.tick(), 'verified');
  for (const [run, sid] of [['old','live'],['replacement','live'],['old','current']]) {
    f.claude(99, f.t / 1000 + 1200, run, sid);
    assert.equal(f.tick(), 'idle');
  }
  assert.equal(f.active(), 'b');
  assert.equal(f.probes().length, 1);
  f.claude(99, f.t / 1000 + 1200, 'replacement', 'current');
  assert.equal(f.tick(), 'starting');
  assert.equal(f.probes().at(-1).bin, 'codex');
});

test('Codex ignores old runs, unrelated threads and proof rollouts, including reserve', () => {
  const f = fixture(['x','a']);
  f.roll('x', 'gpt-reserve', limits(100, f.t / 1000 + 60));
  f.roll('x', 'gpt-reserve', limits(100, f.t / 1000 + 60), 'probe');
  f.ready('new', 'live');
  assert.equal(f.tick(), 'idle');
  f.ready('old', 'different');
  assert.equal(f.tick(), 'idle');
  assert.equal(f.calls.length, 0);
  f.ready('old', 'live');
  assert.equal(f.tick(), 'starting');
  assert.ok(f.calls.some(c => c.bin === 'pm2' && c.args.includes('stop')));
});

test('Claude weekly 90% blocks recovery at 80% after the five-hour reset, then requires a fresh proof', () => {
  const f = fixture();
  const { short, week } = usageWindows(f, 100, 90);
  assert.equal(f.tick(), 'starting');
  f.rows = [session('claude','new')];
  f.ready('new', 'new-session');
  assert.equal(f.tick(), 'verified');
  f.t = short * 1000;
  assert.equal(f.tick(), 'waiting');
  assert.equal(f.active(), 'b');
  assert.equal(f.probes().length, 1);
  f.t = week * 1000;
  f.reply = 'Not ready';
  assert.equal(f.tick(), 'waiting');
  assert.equal(f.probes().length, 2);
  f.t += 61000;
  f.reply = 'OK';
  assert.equal(f.tick(), 'starting');
  assert.equal(f.probes().at(-1).opts.env.CLAUDE_CODE_OAUTH_TOKEN, 'private-a');
});

test('in-place Codex rotation restarts once across daemon restarts, token refresh is ignored', () => {
  const f = fixture(['x','a']);
  const swap = (account_id, access_token) => write(f.home + '/x/auth.json', { tokens: { account_id, access_token } });
  const restarts = () => f.calls.filter(c => c.args[0]?.endsWith('/restart.js'));
  swap('private-old-account', 'private-one');
  assert.equal(f.tick(), 'idle');
  swap('private-old-account', 'private-two');
  assert.equal(f.tick(), 'idle');
  assert.equal(restarts().length, 0);
  f.t += 1000;
  swap('private-new-account', 'private-three');
  f.health('rate_limited');
  assert.equal(f.tick(), 'reloading');
  f.roll('x', 'model-x', limits(99, f.t / 1000 + 60));
  f.tick();
  f.rows = [session('codex','replacement')];
  f.ready('replacement', 'next');
  assert.equal(f.tick(), 'idle');
  assert.equal(restarts().length, 1);
  assert.ok(restarts()[0].args.includes('--json'));
  assert.equal(f.probes().length, 0);
  assert.equal(f.active(), 'x');
  assert.doesNotMatch(fs.readFileSync(f.state, 'utf8'), /private-/);
  swap('private-new-account', 'private-four');
  f.tick();
  assert.equal(restarts().length, 1);
});

test('a lost restart reply is reconciled against the old run before replay', () => {
  const f = fixture(['x','a']);
  f.tick();
  write(f.home + '/x/auth.json', { tokens: { account_id: 'private-new' } });
  f.before = (_, args) => { if (args[0]?.endsWith('/restart.js')) throw Error('reply lost'); };
  assert.throws(f.tick, /reply lost/);
  f.before = null;
  assert.equal(f.tick(), 'reloading');
  f.rows = [session('codex','restarted')];
  assert.equal(f.tick(), 'idle');
  assert.equal(f.calls.filter(c => c.args[0]?.endsWith('/restart.js')).length, 1);
});

test('a new inactive Codex account does not inherit the old account’s wait or quota', () => {
  const f = fixture(['x','a']);
  f.roll('x', 'model-x', limits(99, f.t / 1000 + 7200));
  assert.equal(f.tick(), 'starting');
  f.rows = [session('claude', 'new')];
  f.ready('new','replacement');
  assert.equal(f.tick(), 'verified');
  f.t += 11000;
  assert.equal(f.tick(), 'waiting');
  write(f.home + '/x/auth.json', { tokens: { account_id: 'private-replacement' } });
  assert.equal(f.tick(), 'starting');
  assert.equal(f.probes().at(-1).bin, 'codex');
  assert.equal(f.calls.filter(c => c.args[0]?.endsWith('/restart.js')).length, 0);
});

test('ordinary token refresh during Codex startup keeps the successful proof', () => {
  const f = fixture(['a','x']);
  f.health('auth_failed');
  assert.equal(f.tick(), 'starting');
  write(f.home + '/x/auth.json', { tokens: { account_id: 'x', access_token: 'refreshed' } });
  f.rows = [session('codex', 'new')];
  assert.equal(f.tick(), 'verified');
  assert.equal(f.tick(), 'idle');
  assert.equal(f.probes().length, 1);
  assert.equal(f.calls.filter(c => c.args[0]?.endsWith('/restart.js')).length, 0);
});

test('partial status lines preserve the earlier weekly window at departure', () => {
  const f = fixture();
  const { short, week } = usageWindows(f, 30, 90);
  assert.equal(f.tick(), 'idle');
  f.t += 1000;
  f.claude(100, short);
  assert.equal(f.tick(), 'starting');
  f.rows = [session('claude','new')];
  f.ready('new','new-session');
  assert.equal(f.tick(), 'verified');
  f.t = short * 1000;
  assert.equal(f.tick(), 'waiting');
  assert.equal(f.probes().length, 1);
  f.t = week * 1000;
  assert.equal(f.tick(), 'starting');
});

test('Codex can recover a live SessionStart from a rotated Core event log', () => {
  const f = fixture(['x','a']);
  f.roll('x','gpt-reserve');
  fs.renameSync(f.group + '/events.jsonl', f.group + '/events.123456789.jsonl');
  write(f.group + '/events.jsonl', '{"event":"prompt"}\n');
  assert.equal(f.tick(), 'starting');
  assert.ok(f.calls.some(c => c.bin === 'pm2' && c.args.includes('stop')));
});

test('a slow multi-session rotation never restarts a replacement while Core is draining', () => {
  for (const lost of [true, false]) {
    const f = fixture(['x','a']);
    f.rows.push(session('codex','old2','topic'));
    f.tick();
    write(f.home + '/x/auth.json', { tokens: { account_id: 'swapped' } });
    f.before = (_, args) => { if (lost && args[0]?.endsWith('/restart.js')) throw Error('lost'); };
    if (lost) assert.throws(f.tick, /lost/);
    else assert.equal(f.tick(), 'reloading');
    f.before = null;
    f.t += 100000;
    if (lost) write(f.monitor + '/restart-requests.json', [{ reason: 'upgrade', runIds: ['old','old2'] }]);
    f.rows[0] = session('codex','new1');
    assert.equal(f.tick(), 'reloading');
    f.rows[1] = session('codex','new2','topic');
    assert.equal(f.tick(), 'idle');
    assert.equal(f.calls.filter(c => c.args[0]?.endsWith('/restart.js')).length, 1);
  }
});
