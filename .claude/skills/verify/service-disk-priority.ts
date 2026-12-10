import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { SERVICE_LABEL, servicePlist } from '../../../packages/cli/src/service-cli.ts';

const PROBE = `
import fcntl, json, os, random, subprocess, sys, time
path, out, seconds = sys.argv[1], sys.argv[2], float(sys.argv[3])
size = 256 * 1024 * 1024
fd = os.open(path, os.O_CREAT | os.O_RDWR)
fcntl.fcntl(fd, fcntl.F_NOCACHE, 1)
for _ in range(64):
    os.write(fd, os.urandom(4 << 20))
os.fsync(fd)
times, end = [], time.time() + seconds
while time.time() < end:
    start = time.perf_counter()
    os.pread(fd, 4096, random.randrange(size // 4096) * 4096)
    times.append((time.perf_counter() - start) * 1000)
    time.sleep(0.05)
times.sort()
priority = int(subprocess.check_output(['/bin/ps', '-o', 'pri=', '-p', str(os.getpid())]))
with open(out + '.part', 'w') as f:
    json.dump({'priority': priority, 'reads': len(times), 'p50Ms': round(times[len(times) // 2], 2), 'p95Ms': round(times[int(len(times) * 0.95)], 2)}, f)
os.rename(out + '.part', out)
time.sleep(60)
`;

const seconds = Number(process.argv[2] ?? 20);
const dir = mkdtempSync(join(tmpdir(), 'hyperneo-verify.disk-'));
const domain = `gui/${userInfo().uid}`;
const jobs = ['installed', 'backgroundDefault'].map((kind) => ({
  kind,
  label: `${SERVICE_LABEL}.verify.${process.pid}.${kind}`,
  out: join(dir, `${kind}.json`),
}));

async function result(path: string) {
  const deadline = Date.now() + (seconds + 30) * 1000;
  while (Date.now() < deadline) {
    if (await Bun.file(path).exists()) return JSON.parse(readFileSync(path, 'utf8'));
    await Bun.sleep(250);
  }
  throw new Error(`no result from ${path}`);
}

try {
  writeFileSync(join(dir, 'probe.py'), PROBE);
  for (const { kind, label, out } of jobs) {
    const installed = servicePlist({
      program: ['/usr/bin/python3', '-I', join(dir, 'probe.py'), `${out}.bin`, out, `${seconds}`],
      env: {},
      home: dir,
      workingDirectory: dir,
    })
      .replace(`<string>${SERVICE_LABEL}</string>`, `<string>${label}</string>`)
      .replace('<key>KeepAlive</key>\n  <true/>', '')
      .replaceAll(join(dir, '.hyperneo', 'logs'), dir);
    const plist = join(dir, `${kind}.plist`);
    writeFileSync(
      plist,
      kind === 'installed'
        ? installed
        : installed.replace(/\s*<key>ProcessType<\/key>\s*<string>\w+<\/string>/, '')
    );
    const started = spawnSync('/bin/launchctl', ['bootstrap', domain, plist]);
    if (started.status !== 0) throw new Error(`bootstrap: ${started.stderr}`);
  }
  const [installed, backgroundDefault] = await Promise.all(jobs.map(({ out }) => result(out)));
  console.log(JSON.stringify({ installed, backgroundDefault }, null, 2));
  if (installed.priority <= backgroundDefault.priority)
    throw new Error('FAIL: macOS treats the installed service like a default background job');
  console.log('PASS: the installed service runs above the default background priority');
} finally {
  for (const { label } of jobs) spawnSync('/bin/launchctl', ['bootout', `${domain}/${label}`]);
  rmSync(dir, { recursive: true, force: true });
}
