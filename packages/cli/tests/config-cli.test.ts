import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSessionCommand } from '../src/session-cli.ts';

describe('hyperneo config', () => {
  let dir = '';
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'config-cli-'));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  async function run(args: string[], env: Record<string, string> = {}) {
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => void out.push(line));
    vi.spyOn(console, 'error').mockImplementation((line: string) => void err.push(line));
    const code = await runSessionCommand(['config', ...args], { HYPERNEO_DATA_DIR: dir, ...env });
    vi.restoreAllMocks();
    return { code, out, err };
  }

  test('show names where each value came from', async () => {
    await writeFile(join(dir, 'config.json'), '{"server":{"maxSessions":4,"port":9500}}');
    const { code, out } = await run(['show', '--host', '0.0.0.0'], {
      HYPERNEO_PORT: '9400',
    });
    expect(code).toBe(0);
    expect(out).toContain('server.port = 9400  (env HYPERNEO_PORT)');
    expect(out).toContain('server.host = "0.0.0.0"  (flag)');
    expect(out).toContain('server.maxSessions = 4  (file)');
    expect(out).toContain('models.temperature = 1  (default)');
  });

  test('show reports the values the daemon derives and hides URL credentials', async () => {
    const test = await run(['show'], {
      NODE_ENV: 'test',
      OPENCODE_MODELS_URL: 'https://example.com/catalog?token=t',
    });
    expect(test.out).toContain('startup.sqlQueryObservability = false  (default)');
    expect(test.out).toContain('logging.logFile = (unset)  (default)');
    expect(test.out.join('\n')).not.toContain('token=t');
    const path = await run(['show'], { OPENCODE_MODELS_URL: 'https://example.com/t0ken/models' });
    expect(path.out.join('\n')).not.toContain('t0ken');
    expect(path.out.join('\n')).toContain('https://example.com/…');
    const production = await run(['show'], { NODE_ENV: 'production' });
    expect(production.out).toContain('startup.sqlQueryObservability = true  (default)');
    expect(production.out).toContain(
      `logging.logFile = ${JSON.stringify(join(dir, 'logs', 'daemon.jsonl'))}  (default)`
    );
  });

  test('show does not report the catalog Kimi region when the provider infers it', async () => {
    const { out } = await run(['show'], { KIMI_BASE_URL: 'https://api.moonshot.ai/anthropic' });
    expect(out).toContain('providers.kimiRegion = (inferred by the Kimi provider)  (default)');
    const set = await run(['show'], { KIMI_REGION: 'global' });
    expect(set.out).toContain('providers.kimiRegion = "global"  (env KIMI_REGION)');
  });

  test('migrate does not copy a URL that carries credentials', async () => {
    const { code, out } = await run(['migrate'], {
      OPENCODE_MODELS_URL: 'https://example.com/catalog?token=t',
    });
    expect(code).toBe(0);
    expect(out.join('\n')).not.toContain('token=t');
    expect(out[0]).toBe(`No values to write to ${join(dir, 'config.json')}.`);
    expect(out.join('\n')).toContain('providers.opencodeModelsUrl');
    expect(await readFile(join(dir, 'config.json'), 'utf8').catch(() => '')).not.toContain(
      'token=t'
    );
  });

  test('migrate writes env values into config.json and keeps other content', async () => {
    await writeFile(join(dir, 'config.json'), '{"server":{"maxSessions":4},"other":true}');
    const env = { HYPERNEO_PORT: '9400', ANTHROPIC_API_KEY: 'not-a-setting' };
    const first = await run(['migrate'], env);
    expect(first.code).toBe(0);
    expect(first.out).toContain('server.port = 9400  (from HYPERNEO_PORT)');
    expect(JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'))).toEqual({
      server: { maxSessions: 4, port: 9400 },
      other: true,
    });
    const again = await run(['migrate'], env);
    expect(again.out[0]).toBe(`No values to write to ${join(dir, 'config.json')}.`);
    expect((await run(['show'])).out).toContain('server.port = 9400  (file)');
  });

  test('migrate replaces a section that is not an object instead of spreading it', async () => {
    await writeFile(join(dir, 'config.json'), '{"server":"x","models":[1,2]}');
    expect((await run(['migrate'], { HYPERNEO_PORT: '9400', MAX_TOKENS: '999' })).code).toBe(0);
    expect(JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'))).toEqual({
      server: { port: 9400 },
      models: { maxTokens: 999 },
    });
  });

  test('migrate keeps the data directory and config.json private', async () => {
    const fresh = join(dir, 'fresh');
    const code = await runSessionCommand(['config', 'migrate'], {
      HYPERNEO_DATA_DIR: fresh,
      HYPERNEO_PORT: '9400',
    });
    expect(code).toBe(0);
    expect((await stat(fresh)).mode & 0o777).toBe(0o700);
    expect((await stat(join(fresh, 'config.json'))).mode & 0o777).toBe(0o600);
  });

  test('migrate leaves an unreadable config.json unchanged', async () => {
    await writeFile(join(dir, 'config.json'), '{bad');
    const { code, err } = await run(['migrate'], { HYPERNEO_PORT: '9400' });
    expect(code).toBe(1);
    expect(err[0]).toContain('left unchanged');
    expect(await readFile(join(dir, 'config.json'), 'utf8')).toBe('{bad');
  });

  test('rejects an unknown subcommand or flag', async () => {
    expect((await run(['edit'])).code).toBe(1);
    expect((await run(['show', '--workspace', 'x'])).code).toBe(1);
  });
});
