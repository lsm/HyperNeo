import superpipe, { type PipelineAPI } from 'superpipe';
import { describe, expect, test } from 'bun:test';
import {
  admitArtifactContext,
  loadArtifactContextBinding,
  authorizeArtifactCaller,
  resolveArtifactSource,
  type ArtifactContextBinding,
  type ArtifactPolicyDependencies,
} from '../../../../src/lib/artifacts/file-policy.ts';
import type { OperationCaller } from '../../../../src/lib/operations/registry.ts';

const admitArtifactCapture = (superpipe({})('legacy-policy-test') as PipelineAPI)
  .input(['context', 'source', 'caller', 'deps'])
  .pipe(admitArtifactContext, 'context', 'result:policy')
  .pipe(loadArtifactContextBinding, ['policy', 'deps', 'caller'], 'result:policy')
  .pipe(authorizeArtifactCaller, ['policy', 'caller'], 'result:policy')
  .pipe(resolveArtifactSource, ['policy', 'source', 'deps'], 'result:policy')
  .endAsync('policy');

const context = { kind: 'todo' as const, id: 'synthetic-todo' };
const binding: ArtifactContextBinding = {
  context,
  daemonId: 'synthetic-daemon',
  neoSessionId: 'neo-bound',
  workerSessionId: 'worker-bound',
  workspacePath: '/synthetic/home/worktrees/report',
  approvedEvidenceRoots: ['/synthetic/evidence'],
};
const worker: OperationCaller = {
  source: 'mcp',
  role: 'direct_task_worker',
  sessionId: 'worker-bound',
};
const deps: ArtifactPolicyDependencies = {
  daemonId: 'synthetic-daemon',
  home: '/synthetic/home',
  loadBinding: (candidate) => (candidate.id === context.id ? binding : null),
};
const admit = (source = 'report.md', caller = worker, policy = deps) =>
  admitArtifactCapture(context, source, caller, policy);

describe('artifact capture policy', () => {
  test('resolves relative paths from context without restricting explicit files', async () => {
    expect(admitArtifactContext(context)).toEqual({ value: context });
    expect(await loadArtifactContextBinding(context, deps)).toEqual({ value: binding });
    expect(authorizeArtifactCaller(binding, worker)).toEqual({ value: binding });
    expect(resolveArtifactSource(binding, 'report.md', deps)).toEqual({
      value: { context, root: binding.workspacePath, relativePath: 'report.md' },
    });
    for (const path of [
      '/tmp/report.md',
      '/synthetic/evidence/report.md',
      '/synthetic/home/Documents/report.md',
      '/synthetic/repo/.claude/worktrees/worker/report.md',
    ])
      expect(await admit(path)).toEqual({
        context,
        root: path.slice(0, path.lastIndexOf('/')),
        relativePath: 'report.md',
      });
  });
  test.each(['.claude/reports', '.codex/cache', '.config/app', '.hidden'])(
    'denies home dot-folder %s for explicit and relative paths',
    async (folder) => {
      const workspacePath = `${deps.home}/${folder}`;
      expect(await admit(`${workspacePath}/report.md`)).toEqual({
        accepted: false,
        reason: 'sensitive_path',
      });
      expect(
        await admit('report.md', worker, {
          ...deps,
          loadBinding: () => ({ ...binding, workspacePath }),
        })
      ).toEqual({ accepted: false, reason: 'sensitive_path' });
    }
  );
  test('allows ordinary worker output under the HyperNeo data folder', async () => {
    const policy = { ...deps, dataDir: '/synthetic/home/.hyperneo' };
    for (const folder of [
      'worktrees/fix',
      'work/builds/hn-1',
      'work/scratch/hn-1',
      'work/evidence/t',
    ])
      expect(await admit(`/synthetic/home/.hyperneo/${folder}/shot.png`, worker, policy)).toEqual({
        context,
        root: `/synthetic/home/.hyperneo/${folder}`,
        relativePath: 'shot.png',
      });
    for (const path of [
      '/synthetic/home/.hyperneo/daemon.log',
      '/synthetic/home/.hyperneo/work/gh-config/hn-1/hosts.yml',
      '/synthetic/home/.hyperneo/work/scratch/hn-1/.env',
      '/synthetic/home/.hyperneo/worktrees/fix/.git/config',
      '/synthetic/home/.hyperneo/work/builds/hn-1/app.db',
    ])
      expect(await admit(path, worker, policy)).toEqual({
        accepted: false,
        reason: 'sensitive_path',
      });
  });
  test('denies credential directories even outside home', async () => {
    expect(await admit('/synthetic/backup/.config/gh/report.md')).toEqual({
      accepted: false,
      reason: 'sensitive_path',
    });
  });
  test('allows an owner to choose an explicit file without a workspace', async () => {
    for (const loadBinding of [() => ({ ...binding, workspacePath: null })]) {
      expect(await admit('/tmp/report.md', worker, { ...deps, loadBinding })).toEqual({
        context,
        root: '/tmp',
        relativePath: 'report.md',
      });
      expect(await admit('report.md', worker, { ...deps, loadBinding })).toEqual({
        accepted: false,
        reason: 'ambiguous_context',
      });
    }
    expect(await admit('/tmp/report.md', { ...worker, sessionId: 'other' })).toEqual({
      accepted: false,
      reason: 'unavailable',
    });
  });
  test('synthesizes an unknown context only for its own session', async () => {
    const own = { kind: 'ask' as const, id: worker.sessionId! };
    const missing = { ...deps, loadBinding: () => null };
    expect(await admitArtifactCapture(own, '/tmp/report.md', worker, missing)).toEqual({
      context: own,
      root: '/tmp',
      relativePath: 'report.md',
    });
    expect(
      await admitArtifactCapture(own, '/tmp/report.md', { ...worker, sessionId: 'other' }, missing)
    ).toEqual({ accepted: false, reason: 'unavailable' });
    expect(await admit('/tmp/report.md', worker, missing)).toEqual({
      accepted: false,
      reason: 'unavailable',
    });
  });
  test('checks sensitive ancestors of relative sources', async () => {
    expect(
      await admit('report.md', worker, {
        ...deps,
        loadBinding: () => ({ ...binding, workspacePath: '/synthetic/home/.ssh' }),
      })
    ).toEqual({ accepted: false, reason: 'sensitive_path' });
  });
  test.each([
    '../private.md',
    'sub/../report.md',
    'x\0y',
    'sub\\file.md',
    'sub/%2fsecret',
    'file:%2Ftmp/report',
    'sub/%252fsecret',
  ])('rejects unsafe path %s', async (source) => {
    expect(await admit(source)).toEqual({ accepted: false, reason: 'unsafe_path' });
  });
  test.each([
    '.claude.json',
    '.config/gh/hosts.yml',
    '.claude/projects/synthetic/session.jsonl',
    '.bash_history',
    '.zsh_history',
    'Library/Application Support/Synthetic/Default/Cookies',
    '.env',
    '.envrc',
    '.env.production',
    '.ssh/id_ed25519',
    '.git/config',
    'copies/auth.json',
    'nested/credentials.json',
    '.claude/settings.json',
    'copy/.codex/config.toml',
    'copy/.config/gcloud/application_default_credentials.json',
    'auth-store.json',
    'id_ed25519_sk',
    'keys/private.p8',
    'keys/private.pem',
    'nested/login.keychain-db',
    'daemon.db',
    'backups/daemon.sqlite3.bak',
    'nested/.aws/config',
    'nested/.kube/config',
    'nested/.gnupg/private-keys-v1.d/key',
  ])('denies sensitive name %s without reading it', async (source) => {
    expect(await admit(source)).toEqual({ accepted: false, reason: 'sensitive_path' });
  });
});
