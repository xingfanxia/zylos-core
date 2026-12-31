import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const made = [];
process.on('exit', () => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

/** A throwaway home for one test, never inside the real one. Removed when the test process ends. */
export function tempHome(name) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), name + '-'));
  made.push(dir);
  return dir;
}
