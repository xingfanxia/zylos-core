import { request } from './client.js';

try {
  if (process.argv.length !== 3) throw new Error();
  const { group } = await request({ lookup: process.argv[2] });
  if (!group) throw new Error();
  console.log(group);
} catch {
  console.error('Feishu session group unavailable or chat not authorized');
  process.exitCode = 1;
}
