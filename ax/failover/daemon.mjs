import { setTimeout as delay } from 'node:timers/promises';
import { service } from './service.mjs';

const { tick, resume } = service();
let nextResume = 0;
let previous;
for (;;) {
  let outcome;
  try { outcome = tick(); } catch { outcome = 'unavailable, retrying'; }
  if (previous !== outcome) console.log('account failover', outcome);
  previous = outcome;
  if (Date.now() >= nextResume && !['starting', 'suspended', 'reloading', 'core upgrading', 'core restarting'].includes(outcome)) {
    nextResume = Date.now() + 30000;
    try {
      const count = resume();
      if (count) console.log('Codex overload resumes enqueued', count);
    } catch { console.warn('Codex overload check unavailable'); }
  }
  await delay(10000);
}
