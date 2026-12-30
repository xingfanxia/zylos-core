import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { atomic, installRoot, json, locked, windows } from './files.mjs';
import * as claude from './claude/index.mjs';
import * as codex from './codex/index.mjs';
import { resumeOverloads } from './codex/overload.mjs';
import { due } from './notice.mjs';

const adapters = { claude, codex };
const blocked = (policy, id) => policy.hold_profiles?.includes(id) || policy.ineligible_profiles?.includes(id);
const names = rows => rows.map(row => row.sessionGroup ?? 'origin');
const limited = (quota, threshold, now) => quota.filter(w => w.used >= threshold && (!w.until || w.until > now));
const earliest = rows => rows.map(w => w.until).filter(Boolean).sort((a, b) => a - b)[0];

// Prefer the live exhausted window, then the first future health hint. Always prove again.
function nextProof(h, full, hard, t) {
  const exhausted = full.filter(w => w.used >= 100);
  const quota = earliest(hard || exhausted.length ? exhausted : full);
  if (quota) return { source: 'quota', until: quota };
  const [source, until] = Object.entries({
    cooldownUntil: h.cooldownUntil * 1000,
    rateLimitResetTime: Date.parse(h.rateLimitResetTime),
    notice: h.hook?.notice?.resetAt,
    outageQuota: earliest(limited(windows(h.hook?.outageQuota?.snapshot?.rateLimits), 100, t)),
  }).filter(([, ms]) => Number.isFinite(ms) && ms > t)
    .sort((a, b) => a[1] - b[1])[0] ?? ['fallback', t + 300000];
  return { source, until };
}

const write = (file, obj) => atomic(file, JSON.stringify(obj, null, 2) + '\n');
const revision = p => createHash('sha256').update(JSON.stringify(p)).digest('hex');

// v1.2.1 co-locates account state with unrelated delivery and replay cursors.
function clearHealth(file, t) {
  const record = json(file, null);
  if (!record) return;
  const { groups, revision = 0 } = record.hook ?? {};
  if (!groups) return fs.rmSync(file, { force: true });
  write(file, { ...record, health: 'ok', reason: '', rateLimitActive: false, updatedAt: t,
    cooldownUntil: 0, rateLimitResetTime: '', unavailableSince: 0, recoveringStartedAt: 0,
    restartFailureCount: 0, lastRecoveryAt: 0, lastDownCheckAt: 0, lastUserMessageRecoveryAt: 0,
    hook: { groups, revision: revision + 1, source: 'legacy', episode: 0 } });
}

export function service({ home = process.env.HOME, now = Date.now, execute = execFileSync } = {}) {
  const root = installRoot(home), monitor = root + '/activity-monitor', meta = root + '/.zylos';
  const profiles = meta + '/runtime-profiles.json', file = meta + '/ax-failover.json';
  const shadow = meta + '/ax-home', link = shadow + '/.codex', skills = root + '/.claude/skills';
  const ecosystem = root + '/pm2/ecosystem.config.cjs';
  const health = runtime => monitor + '/runtime-health/' + runtime + '.json';
  const env = { HOME: home, ZYLOS_DIR: root, CODEX_HOME: link, CODEX_BIN: import.meta.dirname + '/codex/launch.mjs' };
  for (const key of ['AX_CODEX_BIN','CLAUDE_BIN','PATH','USER','LOGNAME','LANG','PM2_HOME','TMUX_TMPDIR','HTTPS_PROXY','HTTP_PROXY','NO_PROXY','ZYLOS_PACKAGE_ROOT','ZYLOS_AGENTS_ROOT','ZYLOS_REQUIRE_STARTUP_CONTEXT']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const bins = { claude: env.CLAUDE_BIN, codex: env.AX_CODEX_BIN };
  const run = (bin, args, extra, input) => execute(bins[bin] || bin, args, {
    cwd: root, env: { ...env, ...extra }, input, encoding: 'utf8', timeout: 60000,
    killSignal: 'SIGKILL', stdio: ['pipe','pipe','ignore'],
  });
  const ctx = { home, root, monitor, shadow, link, run };
  const command = (bin, args, extra, input) => {
    const result = JSON.parse(run(bin, [...args, '--json'], extra, input));
    if (!result.ok) throw Error();
    return result.data;
  };
  const restart = () => command(process.execPath, [skills + '/restart-claude/scripts/restart.js']);
  const status = () => {
    const data = command('zylos', ['status']);
    const rows = [data.origin, ...data.groups];
    if (data.groupListError || rows.some(r => r.error || r.presence === 'unknown')) throw Error();
    return rows.filter(r => r.presence !== 'not_running');
  };

  // Core refuses runtime changes while it upgrades or a whole restart is still open,
  // and refuses a whole restart while any restart is. Its supervisor clears the requests.
  const requests = monitor + '/restart-requests.json';
  const restarting = (reason = 'upgrade') => json(requests, []).filter(r => !reason || r.reason === reason).flatMap(r => r.runIds);
  const installing = () => fs.existsSync(meta + '/upgrade/active.json');

  // Since 1.3.0 a whole restart leaves idle groups stopped until their next message.
  function parked(old) {
    const file = root + '/comm-bridge/c4.db';
    if (!fs.existsSync(file)) return [];
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare("SELECT session_group AS name, run_id AS runId FROM run_endings WHERE reason='upgrade' AND continuation_pending=0")
        .all().filter(r => old.includes(r.runId)).map(r => r.name);
    } finally { db.close(); }
  }

  const stop = group => run('tmux', ['kill-session', '-t', '=zylos-group-' + group.replaceAll(':', '=').replaceAll('.', '+')]);
  const enqueue = (group, content, ...target) => command(process.execPath, [skills + '/comm-bridge/scripts/c4-control.js', 'enqueue',
    '--group', group, '--content', content, '--no-ack-suffix', ...target]);

  // A refused Codex turn cannot write a handoff and never looks idle, so Core's
  // restart would wait for it forever. Stop only those runs. Core starts the group
  // again on the new account, and the journal survives a failed enqueue.
  function stopRefused(s, change, from, since) {
    let runs = [];
    try { runs = adapters[from.runtime].refusedRuns?.(ctx, from, since) ?? []; } catch { return; }
    const refused = new Set(runs.map(r => r.runId));
    for (const group of names(status().filter(r => change.old.includes(r.runId) && !change.skip?.includes(r.sessionGroup ?? 'origin') && refused.has(r.runId)))) {
      change.resume = [...new Set([...(change.resume ?? []), group])];
      write(file, s);
      stop(group);
    }
  }

  // Core drops a control for a group that is not running, so wait for the new run.
  function resumeStopped(s, change, rows) {
    for (const group of [...(change.resume ?? [])]) {
      const row = rows.find(r => (r.sessionGroup ?? 'origin') === group && r.presence === 'running' && r.runId && !change.old.includes(r.runId));
      if (!row) continue;
      enqueue(group, 'Account changed. Answer any message that is still unanswered and resume pending work.', '--target-run', row.runId);
      change.resume = change.resume.filter(g => g !== group);
      write(file, s);
    }
  }

  // A refused Codex turn never looks idle, so an open restart would wait for it forever.
  function release(s, old, active, since) {
    s.interrupted = { old, resume: s.interrupted?.resume ?? [] };
    stopRefused(s, s.interrupted, active, since);
  }

  function suspend(s) {
    s.suspended = true;
    write(file, s);
    run('pm2', ['stop', ecosystem, '--only', 'activity-monitor,c4-dispatcher']);
    for (const group of names(status())) {
      stop(group);
    }
    // The supervisor is stopped and these runs are gone: nobody else would close them.
    if (restarting().length) write(requests, json(requests).filter(r => r.reason !== 'upgrade'));
    s.stopped = true;
    write(file, s);
  }

  function apply(s, id, p, proof, doc, since) {
    const rows = status(), adapter = adapters[p.runtime];
    const active = doc.runtime_profiles[doc.active_profile];
    const attempts = s.pending?.id === id ? s.pending.attempts + 1 : 1;
    const pending = s.pending = { id, from: doc.active_profile, revision: revision(p), version: proof.version, attempts,
      resume: [...new Set([...(s.pending?.resume ?? []), ...(s.interrupted?.resume ?? [])])],
      old: rows.map(r => r.runId), groups: names(rows), since: now() };
    delete s.interrupted;
    write(file, s);
    const extra = adapter.prepare(ctx, p, proof);
    // The preceding request already checked the actual account.
    const result = command('zylos', ['runtime', p.runtime, '--yes', '--no-validate', ...(proof.flags ?? [])], extra, proof.input);
    if (result.baseline !== p.runtime) throw Error();
    if (result.warnings?.some(w => w.code === 'CLAUDE_SETTINGS_OVERRIDE') ||
        !adapter.selected(ctx, p, proof.version)) throw Error();
    pending.skip = (result.groups ?? []).filter(g => g.inherits === false).map(g => g.sessionGroup);
    pending.groups = pending.groups.filter(g => !pending.skip.includes(g));
    for (const runtime of new Set([active.runtime, p.runtime])) clearHealth(health(runtime), now());
    pending.applied = now();
    write(file, s);
    if (s.suspended) {
      run('pm2', ['start', ecosystem, '--only', 'activity-monitor,c4-dispatcher']);
      delete s.suspended;
      delete s.stopped;
      write(file, s);
    } else if (result.previousBaseline === p.runtime && rows.length) {
      restart();
    }
    if (!rows.length) {
      pending.groups = ['origin'];
      enqueue('origin', 'Account changed. Resume pending work if any.');
    }
    write(file, s);
    stopRefused(s, pending, active, since);
  }

  function check(s, p, from, at) {
    const { id, old, since, applied } = s.pending;
    const rows = status().filter(r => !s.pending.skip.includes(r.sessionGroup ?? 'origin'));
    const ready = rows.filter(r => r.presence === 'running' && r.runId && !old.includes(r.runId) && r.runtime === p.runtime);
    if (['auth_failed','rate_limited'].includes(json(health(p.runtime), {}).health)) return null;
    let { groups } = s.pending;
    if (groups.some(group => !names(rows).includes(group))) {
      const idle = parked(old);
      groups = groups.filter(group => names(rows).includes(group) || !idle.includes(group));
      if (!groups.length && !rows.length) {
        // Every session was idle. Wake Origin once to see the account answer.
        s.pending.groups = ['origin'];
        s.pending.applied = now();
        write(file, s);
        enqueue('origin', 'Account changed. Resume pending work if any.');
        return 'starting';
      }
    }
    if (ready.length && groups.every(group => names(ready).includes(group)) && ready.length === rows.length) {
      resumeStopped(s, s.pending, ready);
      locked(profiles, latest => {
        if (latest.active_profile !== s.pending.from || blocked(latest.runtime_failover, id) ||
            JSON.stringify(latest.runtime_profiles[id]) !== JSON.stringify(p)) throw Error();
        latest.active_profile = id;
        latest.active_runtime = p.runtime;
        latest.runtime_profile_changed_at = new Date(since).toISOString();
        write(profiles, latest);
      });
      if (adapters[p.runtime].accountKey?.(ctx, p)) s.accounts[id] = s.pending.version;
      delete s.pending;
      delete s.wait[id];
      delete s.quota[id];
      delete s.reload;
      delete s.recheck;
      delete s.unclear;
      delete s.stuck;
      write(file, s);
      return 'verified';
    }
    stopRefused(s, s.pending, from, at); // the handoff itself can be the first refused turn
    // Another attempt would be refused while the restart is still open. New runs
    // get their time to start once it closes.
    if (restarting().length) {
      s.pending.applied = now();
      write(file, s);
      return 'starting';
    }
    return now() - applied < 90000 ? 'starting' : null;
  }

  // A rotation replaces the subscription in place. Journal the old runs before
  // submitting so a lost reply cannot cause a second restart of their replacements.
  function syncAccount(s, id, p, t, live, since) {
    const key = adapters[p.runtime].accountKey?.(ctx, p);
    if (!key) return false;
    const pending = s.reload;
    if (live && pending?.id === id && pending.resume?.length) resumeStopped(s, pending, status());
    if (live && pending?.id === id && pending.key === key && pending.old.length) {
      stopRefused(s, pending, p, since);
      const old = status().filter(row => pending.old.includes(row.runId));
      if (!old.length) {
        s.accounts[id] = key;
        pending.old = [];
        write(file, s);
      } else if (s.accounts[id] === key || t - pending.since < 90000 ||
          json(monitor + '/restart-requests.json', []).some(r => r.reason === 'upgrade' &&
            old.some(row => r.runIds.includes(row.runId)))) return true;
    }
    const previous = s.accounts[id];
    if (key === previous) return false;
    const open = live && previous ? restarting(null) : [];
    if (open.length) {
      release(s, open, p, since);
      return true; // Core would refuse another restart now
    }
    if (previous) {
      delete s.wait[id];
      delete s.quota[id];
      if (live) {
        delete s.recheck;
        s.reload = { id, key, since: t, old: status().map(row => row.runId) };
        write(file, s);
        clearHealth(health(p.runtime), t);
        restart();
        stopRefused(s, s.reload, p, since);
      }
    }
    s.accounts[id] = key;
    write(file, s);
    return live && !!previous;
  }

  // The provider wants the owner to verify their identity. Only they can clear that.
  function hold(s, id, e, left) {
    const known = s.held?.[id];
    s.held = { ...s.held, [id]: { since: now(), ...known, url: e.url, left: left || !!known?.left } };
    s.wait[id] = now() + 1800000;
  }

  // Tell the owner through Core's own alert target. The count is saved first, so a
  // lost result cannot repeat a message forever.
  function tell(outcome) {
    const s = json(file, null), doc = json(profiles, {});
    const config = json(meta + '/config.json', {});
    const notice = s && due(s, doc, outcome, now(), config.language);
    if (!notice) return;
    const [channel, ...rest] = (config.alert_target ?? 'default').split(':');
    const target = rest.length ? [channel, rest.join(':')] : ['dashboard', 'origin'];
    notice.entry.tries = (notice.entry.tries ?? 0) + 1;
    write(file, s);
    run(process.execPath, [skills + '/comm-bridge/scripts/c4-send.js', ...target], { ZYLOS_SYSTEM_SEND: '1' }, notice.text + '\n');
    notice.entry.told = true;
    write(file, s);
  }

  function tick() {
    const outcome = step();
    try { tell(outcome); } catch { console.warn('account notice not sent'); }
    return outcome;
  }

  function step() {
    const doc = json(profiles, {}), policy = doc.runtime_failover;
    if (!policy?.chain?.length || policy.enabled === false) return 'disabled';
    if (installing()) return 'core upgrading';
    fs.mkdirSync(shadow, { recursive: true, mode: 0o700 });
    const s = json(file, { wait: {} }), t = now();
    s.accounts ??= {};
    s.quota ??= {};
    const { active_profile: id, runtime_profiles: all } = doc, active = all[id];
    const at = Date.parse(doc.runtime_profile_changed_at) || 0;
    const chain = policy.chain.filter(key => Object.hasOwn(all, key) && Object.hasOwn(adapters, all[key].runtime));
    const index = chain.indexOf(id), high = policy.switch_threshold ?? 98, low = policy.recover_threshold ?? 80;
    const allowed = key => chain.includes(key) && !blocked(policy, key) && !(s.wait[key] > t);
    if (s.pending && s.pending.from !== id) {
      delete s.pending;
      delete s.wait[id];
      write(file, s);
      return 'profile changed';
    }
    const retry = s.pending?.id;
    if (retry && allowed(retry) && s.pending.applied && !s.suspended && s.pending.revision === revision(all[retry])) {
      const target = all[retry], adapter = adapters[target.runtime];
      let reserve, selected;
      try {
        reserve = adapter.observe(ctx, target, s.pending.since).reserve;
        selected = adapter.selected(ctx, target, s.pending.version);
      } catch { /* An account may have disappeared after applying. Re-prove or try the next tier. */ }
      if (reserve) {
        s.wait[retry] = t + 300000;
        suspend(s);
      } else if (selected) {
        const progress = check(s, target, active, at);
        if (progress) return progress;
      }
    }
    if (retry && s.pending.attempts >= 2 && !(s.wait[retry] > t)) {
      s.wait[retry] = t + 60000;
      s.pending.attempts = 0;
      write(file, s);
    }
    if (!active || !Object.hasOwn(adapters, active.runtime)) throw Error();
    if (!retry && !s.suspended && syncAccount(s, id, active, t, true, at)) return 'reloading';
    const h = json(health(active.runtime), {});
    let usage = {};
    const since = s.reload?.id === id ? Math.max(at, s.reload.since) : at;
    try { usage = adapters[active.runtime].observe(ctx, active, since); } catch { /* health still applies */ }
    // A session reported a rejected login or limit that Core did not record. A proof
    // on the same account decides, and a later success withdraws the report.
    // An account held for verification stays refused until it answers again.
    const held = !retry && !s.suspended && !!s.held?.[id]?.left;
    let refused = held, reported = 0;
    const judged = ['rate_limited', 'auth_failed'].includes(h.health) && h.hook?.lastHook?.error !== 'unknown';
    const known = held || judged || usage.reserve || limited(usage.quota ?? [], high, t).length;
    if (!retry && !s.suspended && !known) try { reported = adapters[active.runtime].rejected(ctx, active, since); } catch { /* Core's health still applies. */ }
    if ((held || (reported > since && reported !== s.provedAt)) && !(s.recheck > t)) {
      refused = !held && s.refused?.id === id && s.refused.at === reported && s.wait[id] > t;
      if (!refused) {
        try {
          const { quota } = adapters[active.runtime].prove(ctx, active);
          if (quota?.length) usage.quota = quota;
          delete s.held?.[id];
          delete s.recheck;
          delete s.unclear;
          // An answer on a used-up window is still a refusal.
          if (limited(quota ?? [], high, t).length) {
            refused = true;
            s.refused = { id, at: reported };
            delete s.wait[id];
          } else s.provedAt = reported;
        } catch (e) {
          // The login was replaced during the proof: the next poll reloads onto it.
          const key = adapters[active.runtime].accountKey?.(ctx, active);
          if (key && key !== s.accounts[id]) return 'account changed';
          // No verdict is no reason to leave, unless the account stays out of reach.
          if (e.transient && (held || (s.unclear = (s.unclear ?? 0) + 1) < 3)) {
            refused = held;
            s.recheck = t + 60000;
          } else {
            refused = true;
            s.refused = { id, at: reported };
            delete s.wait[id];
            delete s.unclear;
            if (e.held) {
              hold(s, id, e, true);
              s.recheck = t + 300000;
            }
          }
        }
        write(file, s);
      }
    }
    const full = limited(usage.quota ?? [], high, t);
    if (!retry && usage.quota?.length) {
      // A partial sample updates only the windows it actually reports.
      const windowsByName = new Map([...(s.quota[id] ?? []), ...usage.quota].map(w => [w.name, w]));
      const known = [...windowsByName.values()].filter(w => w.until > t);
      if (JSON.stringify(known) !== JSON.stringify(s.quota[id])) {
        s.quota[id] = known;
        write(file, s);
      }
    }
    const hard = ['rate_limited', 'auth_failed'].includes(h.health) || usage.reserve || refused;
    const leave = hard || full.length || policy.ineligible_profiles?.includes(id) || index < 0;
    if ((usage.reserve || s.suspended) && (!s.stopped || status().length)) suspend(s);
    if (!retry && !s.suspended && !leave && (!index || policy.auto_recover === false ||
        t - at < (policy.min_dwell_sec ?? 0) * 1000)) {
      if (s.stuck || s.interrupted) {
        delete s.stuck;
        delete s.interrupted;
        write(file, s);
      }
      return 'idle';
    }
    if ((hard || full.length) && !retry && !s.wait[id]) {
      s.lastLimit = { id, ...nextProof(h, full, hard, t) };
      s.wait[id] = s.lastLimit.until;
      write(file, s);
    }
    const later = chain.slice(index + 1), earlier = chain.slice(0, index);
    const choices = retry || s.suspended ? [retry, ...later, ...earlier, id] : leave
      ? [...later, ...(policy.auto_recover !== false || policy.wrap_on_exhausted ? earlier : [])] : earlier;
    // Another account of the same provider is no way around a demand for verification.
    // A held backup leaves only the accounts before it open.
    const barred = key => Object.entries(s.held ?? {}).some(([other, { left }]) => other !== key && chain.includes(other) &&
      !blocked(policy, other) && all[other].runtime === all[key]?.runtime && (left || chain.indexOf(other) < chain.indexOf(key)));
    const old = s.suspended ? [] : restarting(null);
    if (old.length) {
      release(s, old, active, since);
      return 'core restarting';
    }
    for (const key of new Set(choices)) {
      if (barred(key)) continue;
      if (!chain.includes(key) || blocked(policy, key) || (key === id && !s.suspended && !retry)) continue;
      const p = all[key], adapter = adapters[p.runtime];
      if (key !== id) syncAccount(s, key, p, t, false);
      if (!allowed(key) || (chain.indexOf(key) < index && limited(s.quota[key] ?? [], low, t).length)) continue;
      let proof;
      try {
        proof = adapter.prove(ctx, p);
        delete s.held?.[key];
      } catch (e) {
        // Only our own reason or the exit kind. Never log credential-bearing CLI errors.
        console.warn('account failover skipped', key, e.reason ?? e.code ?? e.signal ?? e.status ?? 'check failed');
        if (e.held) {
          hold(s, key, e, key === id);
          write(file, s);
          continue;
        }
      }
      const over = limited(proof?.quota ?? [], chain.indexOf(key) < index ? low : high, t);
      if (!proof || over.length) {
        s.wait[key] = earliest(over) ?? t + 60000;
        write(file, s);
        continue;
      }
      const valid = locked(profiles, latest => latest.active_profile === id &&
        JSON.stringify(latest.runtime_failover) === JSON.stringify(policy) &&
        JSON.stringify(latest.runtime_profiles[key]) === JSON.stringify(p));
      if (!valid) return 'policy changed';
      try {
        apply(s, key, p, proof, doc, since);
        return 'starting';
      } catch {
        // Core started an upgrade or a restart in between: no fault of the account.
        if (installing() || restarting(null).length) Object.assign(s.pending, { attempts: 0, applied: undefined });
        write(file, s);
        return 'apply failed, retrying';
      }
    }
    const down = hard || s.suspended;
    if (down ? s.stuck?.id !== id : s.stuck) {
      s.stuck = down ? { id, since: t } : undefined;
      write(file, s);
    }
    return s.suspended ? 'suspended' : 'waiting';
  }
  return { tick, resume: () => resumeOverloads(ctx, command, now) };
}
