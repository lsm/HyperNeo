import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readDesktopAppBuild } from '../../../packages/daemon/src/lib/desktop/app-build.ts';

const dataDir = process.argv[2];
if (!dataDir) throw new Error('usage: desktop-app-features.ts <data-dir>');
writeFileSync(
  join(dataDir, 'runtime.json'),
  JSON.stringify({ pid: process.pid, port: 1, startedAt: Date.now() })
);
console.log(JSON.stringify(await readDesktopAppBuild(dataDir)));
