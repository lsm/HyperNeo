import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { neoChoiceByNumber } from '@hyperneo/shared/types/neo-ask';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNeoHomeGithubOperation } from '../../../../src/lib/neo/packs/coding/home/github.ts';
import { NeoHomeRepository } from '../../../../src/lib/neo/packs/coding/home/repository.ts';
import { createNeoQuestionOperations } from '../../../../src/lib/neo/question-operations.ts';
import { createQuestionRetirement } from '../../../../src/lib/neo/question-retirement.ts';
import { neoSystemCardPacks } from '../../../../src/lib/neo/packs/system-cards.ts';
import { neoSystemCardCodes } from '../../../../src/lib/neo/system-cards.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry.ts';
import { spawnProcess } from '../../../../src/lib/runtime-spawn/index.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../../src/storage/repositories/neo-repository.ts';
import { createTestDb } from '../../../helpers/database.ts';

const human: OperationCaller = { source: 'rpc', principal: 'local' };
const owner: OperationCaller = { source: 'mcp', sessionId: 'neo:root', role: 'neo' };
let fixture: string;
let root: string;
let db: Awaited<ReturnType<typeof createTestDb>>;
let home: NeoHomeRepository;
let todos: NeoAskTodoRepository;
let oldPath: string | undefined;
let oldFixture: string | undefined;
const git = async (...args: string[]) => {
  const child = spawnProcess(['git', ...args], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
  const [text, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code) throw new Error(error);
  return text.trim();
};
const call = async (input: unknown, caller = owner, name = 'neo.home.github') => {
  const result = await invokeOperation(
    createOperationRegistry([
      createNeoHomeGithubOperation(
        {
          db,
          repo: new NeoRepository(db.getDatabase()),
          todos,
          defaultSessionId: () => owner.sessionId!,
        },
        home
      ),
      ...createNeoQuestionOperations(todos, async () => {}),
    ]),
    name,
    input,
    caller
  );
  if (result.kind !== 'completed') throw new Error(result.message);
  return result.value as {
    ok: boolean;
    reason?: string;
    status?: string;
    questionId: string;
    repository?: string;
  };
};
const CREATE = 'Create private repo';
const answer = (questionId: string, value: string | string[] = CREATE, caller = human) =>
  call({ questionId, answer: value }, caller, 'neo.question.answer');
const log = async () => readFile(join(fixture, 'calls'), 'utf8').catch(() => '');
beforeEach(async () => {
  fixture = await mkdtemp(join(tmpdir(), 'neo-home-github-'));
  root = join(fixture, 'Neo');
  await mkdir(root);
  await mkdir(join(fixture, 'bin'));
  oldPath = process.env.PATH;
  oldFixture = process.env.NEO_GITHUB_FIXTURE;
  process.env.PATH = `${fixture}/bin:${oldPath}`;
  process.env.NEO_GITHUB_FIXTURE = fixture;
  await writeFile(
    join(fixture, 'bin', 'gh'),
    `#!/bin/sh
set -eu
printf '%s\n' "$*" >> "$NEO_GITHUB_FIXTURE/calls"
case "$*" in
 'auth status') test ! -f "$NEO_GITHUB_FIXTURE/unavailable" ;;
 'api user --jq .login') echo fixture-owner ;;
 'repo create fixture-owner/neo-home --private --source . --remote origin --push')
   test ! -f "$NEO_GITHUB_FIXTURE/fail-create"
   git remote add origin "$NEO_GITHUB_FIXTURE/remote.git"
   git push -u origin HEAD ;;
 *) exit 97 ;;
esac
`
  );
  await chmod(join(fixture, 'bin', 'gh'), 0o755);
  const gh = spawnSync('/bin/sh', ['-c', 'command -v gh'], { env: process.env, encoding: 'utf8' });
  if (gh.stdout.trim() !== join(fixture, 'bin', 'gh'))
    throw new Error('fake gh is not first on PATH');
  await git('init', '--quiet');
  await git('config', 'user.name', 'Verify Neo');
  await git('config', 'user.email', 'verify@example.invalid');
  await git('config', 'commit.gpgsign', 'false');
  await git('init', '--bare', join(fixture, 'remote.git'));
  db = await createTestDb();
  todos = new NeoAskTodoRepository(db.getDatabase());
  todos.openMatter({
    id: 'ask',
    projectId: null,
    sessionId: owner.sessionId!,
    originMessageId: null,
    title: 'Synthetic home',
    request: 'Set up my home',
    createdAt: 1,
  });
  home = new NeoHomeRepository(root, new NeoRepository(db.getDatabase()), todos);
  await home.init();
});
afterEach(async () => {
  db?.close();
  if (oldPath === undefined) delete process.env.PATH;
  else process.env.PATH = oldPath;
  if (oldFixture === undefined) delete process.env.NEO_GITHUB_FIXTURE;
  else process.env.NEO_GITHUB_FIXTURE = oldFixture;
  await rm(fixture, { recursive: true, force: true });
});

describe('Neo private GitHub home proposal', () => {
  test('composition injects the coding backend into the core home operations', async () => {
    const composition = await readFile(
      new URL('../../../../src/lib/rpc-handlers/index.ts', import.meta.url),
      'utf8'
    );
    expect(composition.includes("from '../neo/packs/coding/home/github.ts'")).toBe(true);
    expect(composition.includes("from '../neo/packs/coding/home/repository.ts'")).toBe(true);
    expect(composition.match(/new NeoHomeRepository\(/g)).toHaveLength(1);
    expect(composition.includes('createNeoHomeOperations(neoService, neoHome)')).toBe(true);
    expect(composition.includes('createNeoHomeGithubOperation(neoService, neoHome)')).toBe(true);
    for (const name of ['github.ts', 'repository.ts', 'git-environment.ts', 'apply-choice.ts'])
      expect(existsSync(new URL(`../../../../src/lib/neo/home/${name}`, import.meta.url))).toBe(
        false
      );
  });

  test('publishes through gh without running home hooks and preserves configured push destinations', async () => {
    const keys = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'];
    const previous = new Map(keys.map((key) => [key, process.env[key]]));
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'remote.origin.pushurl';
    process.env.GIT_CONFIG_VALUE_0 = join(fixture, 'remote.git');
    try {
      const stub = join(fixture, 'bin', 'gh');
      await writeFile(
        stub,
        (await readFile(stub, 'utf8')).replace(
          'git remote add origin "$NEO_GITHUB_FIXTURE/remote.git"',
          'git remote add origin "$NEO_GITHUB_FIXTURE/missing.git"'
        )
      );
      await git('config', 'core.hooksPath', '.git/hooks');
      await writeFile(
        join(root, '.git', 'hooks', 'pre-push'),
        '#!/bin/sh\nprintf executed > "$NEO_GITHUB_FIXTURE/hook-ran"\n',
        { mode: 0o755 }
      );
      const proposed = await call({ askId: 'ask' });
      await answer(proposed.questionId);
      expect(await call({ questionId: proposed.questionId })).toMatchObject({
        ok: true,
        status: 'created',
      });
      expect(await readFile(join(fixture, 'hook-ran'), 'utf8').catch(() => null)).toBeNull();
      expect(await git('--git-dir', join(fixture, 'remote.git'), 'rev-parse', 'HEAD')).toBe(
        await git('rev-parse', 'HEAD')
      );
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
  test('does not publish credential-like bytes in an existing commit message', async () => {
    await git('commit', '--allow-empty', '-m', 'Rotate ghp_' + 'synthetic'.repeat(5));
    const proposed = await call({ askId: 'ask' });
    await answer(proposed.questionId);
    const result = await call({ questionId: proposed.questionId });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('content_refused');
    expect(await log()).not.toContain('repo create');
  });
  test('does not publish credentials added only in a merge resolution', async () => {
    const branch = await git('symbolic-ref', '--short', 'HEAD');
    await git('switch', '-c', 'side');
    await writeFile(join(root, 'side.md'), 'Side progress.');
    await git('add', 'side.md');
    await git('commit', '-m', 'Side progress');
    await git('switch', branch);
    await writeFile(join(root, 'main.md'), 'Main progress.');
    await git('add', 'main.md');
    await git('commit', '-m', 'Main progress');
    await git('merge', '--no-ff', '--no-commit', 'side');
    await writeFile(join(root, 'fixture.md'), 'TOKEN=' + 'synthetic'.repeat(4));
    await git('add', 'fixture.md');
    await git('commit', '-m', 'Merge resolution');
    const proposed = await call({ askId: 'ask' });
    await answer(proposed.questionId);
    const result = await call({ questionId: proposed.questionId });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('content_refused');
    expect(await log()).not.toContain('repo create');
  });

  test.each(['count', 'parameters'])(
    'preserves inherited %s configuration in gh Git children',
    async (source) => {
      const previous = new Map(
        ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_PARAMETERS'].map(
          (key) => [key, process.env[key]]
        )
      );
      if (source === 'count') {
        process.env.GIT_CONFIG_COUNT = '1';
        process.env.GIT_CONFIG_KEY_0 = 'remote.origin.pushurl';
        process.env.GIT_CONFIG_VALUE_0 = join(fixture, 'remote.git');
      } else
        process.env.GIT_CONFIG_PARAMETERS = `'remote.origin.pushurl'='${join(fixture, 'remote.git')}'`;
      try {
        const stub = join(fixture, 'bin', 'gh');
        await writeFile(
          stub,
          (await readFile(stub, 'utf8')).replace(
            'git remote add origin "$NEO_GITHUB_FIXTURE/remote.git"',
            'git remote add origin "$NEO_GITHUB_FIXTURE/missing.git"'
          )
        );
        const proposed = await call({ askId: 'ask' });
        await answer(proposed.questionId);
        expect(await call({ questionId: proposed.questionId })).toMatchObject({
          ok: true,
          status: 'created',
        });
        expect(await git('--git-dir', join(fixture, 'remote.git'), 'rev-parse', 'HEAD')).toBe(
          await git('rev-parse', 'HEAD')
        );
      } finally {
        for (const [key, value] of previous) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    }
  );
  test('carries codes for the human language while open and after the answer', async () => {
    const textCodes = [
      { code: 'question.homeRepository', params: { repository: 'fixture-owner/neo-home' } },
    ];
    const { questionId } = await call({ askId: 'ask' });
    await createQuestionRetirement(todos, () => [])(todos.getQuestion(questionId)!, null, 1);
    const card = todos.getQuestion(questionId)!;
    expect(card.state).toBe('open');
    expect(neoSystemCardCodes(card, [], neoSystemCardPacks)).toEqual({
      textCodes,
      optionCodes: [
        { code: 'question.homeRepositoryCreate', params: {} },
        { code: 'question.homeKeepLocal', params: {} },
      ],
    });
    await answer(questionId);
    const recent = todos
      .snapshot(null, 50, false, undefined, [], { id: 'root', readAnswers: true })
      .answeredCards?.find((record) => record.questionId === questionId);
    expect(recent?.textCodes).toEqual(textCodes);
    expect(recent?.picked[0]?.code).toEqual({ code: 'question.homeRepositoryCreate', params: {} });
  });
  test('asks once and creates/pushes only the human-approved bound private repository', async () => {
    const proposed = await call({ askId: 'ask' });
    expect(proposed).toMatchObject({
      ok: true,
      status: 'proposed',
      repository: 'fixture-owner/neo-home',
    });
    expect(todos.getQuestion(proposed.questionId)).toMatchObject({
      state: 'open',
      kind: 'choice',
      options: [CREATE, 'Keep local'],
      multiple: false,
      text: expect.stringContaining('fixture-owner/neo-home'),
    });
    expect(await git('remote')).toBe('');
    expect(await log()).not.toContain('repo create');
    expect(await call({ askId: 'ask' })).toEqual(proposed);
    expect(todos.listQuestions('ask')).toHaveLength(1);
    expect((await call({ questionId: proposed.questionId })).ok).toBe(false);
    await expect(answer(proposed.questionId, CREATE, owner)).rejects.toThrow(
      'Operation neo.question.answer is not available to this caller'
    );
    expect(await log()).not.toContain('repo create');
    await answer(proposed.questionId);
    const created = await call({ questionId: proposed.questionId });
    expect(created).toMatchObject({
      ok: true,
      status: 'created',
      repository: 'fixture-owner/neo-home',
    });
    expect(await git('remote', 'get-url', 'origin')).toBe(join(fixture, 'remote.git'));
    expect(await git('rev-parse', '@{upstream}')).toBe(await git('rev-parse', 'HEAD'));
    home = new NeoHomeRepository(root, new NeoRepository(db.getDatabase()), todos);
    expect(await call({ questionId: proposed.questionId })).toEqual(created);
    expect((await log()).match(/repo create/g)).toHaveLength(1);
    expect(await git('status', '--porcelain')).toBe('');
  });
  test.each([
    'missing',
    'keep',
    'chat B',
    'chat yes',
    'chat 1',
    'chat Create private repo',
    'retired',
    'unrelated',
    'foreign ask',
    'changed body',
    'pre-upgrade yes',
  ])('refuses %s consent without creating anything', async (state) => {
    const proposed = await call({ askId: 'ask' });
    let questionId = proposed.questionId;
    if (state === 'missing') questionId = 'missing';
    else if (state === 'retired')
      await call({ questionId, reason: 'No longer needed' }, owner, 'neo.question.retire');
    else if (state === 'unrelated') {
      const q = todos.askQuestion(
        'other',
        'ask',
        {
          text: 'Approve something else?',
          kind: 'yesno',
          options: null,
          multiple: false,
          noLabel: 'No',
          yesLabel: 'Yes',
        },
        Date.now()
      );
      questionId = q.id;
      await answer(questionId, 'yes');
    } else if (state === 'pre-upgrade yes') {
      db.getDatabase()
        .prepare(
          "UPDATE neo_questions SET kind='yesno', options=NULL, no_label='Keep local', yes_label=? WHERE id=?"
        )
        .run(CREATE, questionId);
      await answer(questionId, 'yes');
    } else if (state.startsWith('chat ')) {
      const words = state.slice(5);
      const q = todos.getQuestion(questionId)!;
      todos.answerQuestion(q, neoChoiceByNumber(words, q) ?? words, 'chat', Date.now());
    } else {
      await answer(questionId, state === 'keep' ? 'Keep local' : CREATE);
      if (state === 'foreign ask')
        db.getDatabase().prepare("UPDATE neo_matters SET session_id='worker' WHERE id='ask'").run();
      if (state === 'changed body')
        db.getDatabase()
          .prepare("UPDATE neo_questions SET text='Something else' WHERE id=?")
          .run(questionId);
    }
    expect(await call({ questionId })).toMatchObject({ ok: false });
    expect(await log()).not.toContain('repo create');
    expect(await git('remote')).toBe('');
    if (state === 'keep')
      expect((await call({ askId: 'ask' })).questionId).toBe(proposed.questionId);
  });
  test('stays local without GitHub and does not probe or ask again after restart', async () => {
    await writeFile(join(fixture, 'unavailable'), '');
    expect(await call({ askId: 'ask' })).toMatchObject({ ok: true, status: 'local' });
    const before = await log();
    await rm(join(fixture, 'unavailable'));
    home = new NeoHomeRepository(root, new NeoRepository(db.getDatabase()), todos);
    expect(await call({ askId: 'ask' })).toMatchObject({ ok: true, status: 'local' });
    expect(await log()).toBe(before);
    expect(todos.listQuestions('ask')).toHaveLength(0);
  });
  test('reserves once before external submission, even on failure and concurrent retry', async () => {
    const proposed = await call({ askId: 'ask' });
    await answer(proposed.questionId);
    await writeFile(join(fixture, 'fail-create'), '');
    const results = await Promise.all([
      call({ questionId: proposed.questionId }),
      call({ questionId: proposed.questionId }),
    ]);
    expect(results.every((result) => !result.ok)).toBe(true);
    expect((await log()).match(/repo create/g)).toHaveLength(1);
    await rm(join(fixture, 'fail-create'));
    home = new NeoHomeRepository(root, new NeoRepository(db.getDatabase()), todos);
    expect(await call({ questionId: proposed.questionId })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('unconfirmed'),
    });
    expect((await log()).match(/repo create/g)).toHaveLength(1);
  });
  test.each(['existing origin', 'credential history'])(
    'refuses %s before creation',
    async (state) => {
      const proposed = await call({ askId: 'ask' });
      await answer(proposed.questionId);
      if (state === 'existing origin')
        await git('remote', 'add', 'origin', join(fixture, 'remote.git'));
      else {
        await writeFile(join(root, 'fixture.md'), 'TOKEN=' + 'synthetic'.repeat(4));
        await git('add', 'fixture.md');
        await git('commit', '-m', 'Synthetic local fixture');
      }
      expect(await call({ questionId: proposed.questionId })).toMatchObject({ ok: false });
      expect(await log()).not.toContain('repo create');
    }
  );
  test('concurrent proposals show only one question and reject replacement repository fields', async () => {
    const results = await Promise.all([call({ askId: 'ask' }), call({ askId: 'ask' })]);
    expect(results[0]).toEqual(results[1]);
    expect(todos.listQuestions('ask')).toHaveLength(1);
    await answer(results[0].questionId);
    await expect(
      call({ questionId: results[0].questionId, repository: 'other/public-repo' })
    ).rejects.toThrow();
    expect(await log()).not.toContain('repo create');
  });
  test('rejects non-root callers and foreign/closed asks before probing GitHub', async () => {
    expect(
      (await call({ askId: 'ask' }, { source: 'mcp', sessionId: 'worker', role: 'neo' })).ok
    ).toBe(false);
    db.getDatabase().prepare("UPDATE neo_matters SET status='done' WHERE id='ask'").run();
    expect((await call({ askId: 'ask' })).ok).toBe(false);
    expect(await log()).toBe('');
  });
});
