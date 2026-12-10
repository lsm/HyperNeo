import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export async function ownsListener(port: number, pid: number): Promise<boolean> {
  const lsof = process.platform === 'darwin' ? '/usr/sbin/lsof' : '/usr/bin/lsof';
  try {
    const { stdout } = await run(
      lsof,
      ['-nP', '-a', `-iTCP@127.0.0.1:${port}`, '-sTCP:LISTEN', '-Fp'],
      { encoding: 'utf8', timeout: 5_000, maxBuffer: 4096 }
    );
    const processes = stdout.split('\n').filter((line) => line.startsWith('p'));
    return processes.length === 1 && processes[0] === `p${pid}`;
  } catch {
    return false;
  }
}
