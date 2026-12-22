#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { account, credentials, flags } from './index.mjs';
import { json } from '../files.mjs';

// Pin the real directory for the lifetime of the child, including token refreshes.
try {
  // Core starts sessions from the dispatcher, whose environment has no ZYLOS_DIR. Same default as Core.
  const { HOME, ZYLOS_DIR: root = HOME + '/zylos', PATH } = process.env;
  const { CODEX_HOME: link = root + '/.zylos/ax-home/.codex' } = process.env;
  const home = process.env.AX_PROFILE_HOME || HOME;
  const dir = fs.realpathSync(link);
  const profiles = json(root + '/.zylos/runtime-profiles.json').runtime_profiles;
  const p = Object.values(profiles).find(p => {
    try { return p.codex_home && account({ home }, p) === dir; } catch { return false; }
  });
  if (!p) throw Error();
  const binary = process.env.AX_CODEX_BIN || PATH.split(':').map(part => path.join(part, 'codex')).find(f => fs.existsSync(f));
  const args = process.argv.slice(2);
  const worker = process.env.ZYLOS_WORKER_ID;
  if ((worker || process.env.ZYLOS_RUN_ID) && !args.includes('--model') && !args.includes('-m')) {
    args.splice(worker && args[0] === 'exec' ? 1 : 0, 0, ...flags(p));
  }
  const env = { ...process.env };
  for (const key of ['AX_PROFILE_HOME','OPENAI_API_KEY','CODEX_API_KEY','AZURE_FOUNDRY_KEY','OPENAI_BASE_URL']) delete env[key];
  process.execve(binary, [binary, ...args], { ...env, ...credentials(dir, p) });
} catch { process.stderr.write('Codex profile launch failed\n'); process.exitCode = 1; }
