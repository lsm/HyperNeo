import type { HomeResult } from '../../../home/store.ts';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { NeoRepository } from '../../../../../storage/repositories/neo-repository.ts';
import type { NeoAskTodoRepository } from '../../../../../storage/repositories/neo-ask-todo-repository.ts';
import { isSafeFsSupported, replaceFileWithinWorkspace } from '../../../../safe-fs.ts';
import { neoDerivedId } from '../../../derived-id.ts';
import { applyHomeChoice } from './apply-choice.ts';
import { homeConflictBinding, recordedHomeChoice } from '../../../home/conflict-binding.ts';
import { homeConfirmationOption } from '../../../home/confirmation.ts';
import type { HomeConflict, HomeFailure } from '../../../home/conflicts.ts';
import { spawnHomeCommand } from './git-environment.ts';
import type { HomeReadInput, HomeReadResult } from '../../../home/read.ts';
import {
  homeRemoteUrl,
  publicationLog,
  publicationTrailers,
  unapprovedHomeCommit,
} from './git-policy.ts';
import type { HomeSavePlan, HomeSaveResult } from '../../../home/save.ts';
import { requireHomePath, requireHomeSave } from '../../../home/save.ts';

type HomeSyncResult = { value: string | null } | { reason: HomeFailure };

const HOME_RUNTIME_DIRS = ['.coordinators', '.claude', 'worktrees'];
const NETWORK_TIMEOUT_MS = 30_000;

export class NeoHomeRepository {
  private pending: Promise<unknown> = Promise.resolve();
  constructor(
    readonly root: string,
    private readonly projects: NeoRepository,
    private readonly questions: Pick<
      NeoAskTodoRepository,
      'getQuestion' | 'getMatter' | 'reopenChatApproval'
    >,
    private readonly armNetworkTimeout: (fire: () => void) => () => void = (fire) => {
      const timer = setTimeout(fire, NETWORK_TIMEOUT_MS);
      return () => clearTimeout(timer);
    }
  ) {}

  private async git(args: string[], allowFailure = false, network = false, cwd = this.root) {
    return this.command(
      ['git', '-c', 'core.hooksPath=/dev/null', ...args],
      allowFailure,
      network,
      cwd
    );
  }

  github(args: string[]) {
    return this.command(['gh', ...args], true, true);
  }

  private async command(args: string[], allowFailure = false, network = false, cwd = this.root) {
    const command = await spawnHomeCommand(
      args,
      {
        cwd,
        stdout: 'pipe',
        stderr: 'pipe',
        detached: network,
        env: network
          ? {
              ...Object.fromEntries(
                Object.entries(process.env).filter(
                  (entry): entry is [string, string] => entry[1] !== undefined
                )
              ),
              GIT_CONFIG_COUNT: String(Number(process.env.GIT_CONFIG_COUNT ?? 0) + 1),
              [`GIT_CONFIG_KEY_${Number(process.env.GIT_CONFIG_COUNT ?? 0)}`]: 'core.hooksPath',
              [`GIT_CONFIG_VALUE_${Number(process.env.GIT_CONFIG_COUNT ?? 0)}`]: '/dev/null',
              GIT_TERMINAL_PROMPT: '0',
              GH_PROMPT_DISABLED: '1',
              GIT_ASKPASS: '/usr/bin/false',
              SSH_ASKPASS: '/usr/bin/false',
              SSH_ASKPASS_REQUIRE: 'force',
              GIT_SSH_COMMAND: 'ssh -oBatchMode=yes',
            }
          : undefined,
      },
      dirname(this.root)
    );
    if ('failure' in command && command.failure) {
      const { code, error } = command.failure;
      if (!allowFailure) throw new Error(`home ${args.join(' ')}: ${error}`);
      return { code, bytes: Buffer.alloc(0), text: '', error };
    }
    const { child, dispose } = command;
    let timedOut = false;
    const disarm = network
      ? this.armNetworkTimeout(() => {
          timedOut = true;
          try {
            if (child.pid) process.kill(-child.pid, 'SIGKILL');
            else child.kill('SIGKILL');
          } catch {
            child.kill('SIGKILL');
          }
        })
      : undefined;
    try {
      const [text, error, code] = await Promise.all([
        new Response(child.stdout).arrayBuffer(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      const diagnostic = timedOut
        ? `network timed out after ${NETWORK_TIMEOUT_MS}ms`
        : error.trim();
      if (code && !allowFailure) throw new Error(`home ${args.join(' ')}: ${diagnostic}`);
      const bytes = Buffer.from(text);
      return { code, bytes, text: bytes.toString('utf8').trim(), error: diagnostic };
    } finally {
      disarm?.();
      await dispose();
    }
  }

  private async synchronize(publishing = false): Promise<HomeSyncResult> {
    if ((await this.git(['remote', 'get-url', 'origin'], true)).code) return { value: null };
    const upstream = await this.git(['rev-parse', '--symbolic-full-name', '@{upstream}'], true);
    const prefix = 'refs/remotes/origin/';
    if (upstream.code || !upstream.text.startsWith(prefix))
      return {
        reason: {
          ok: false,
          reason: 'sync_failed: configure this branch to track origin before saving.',
        },
      };
    const branch = `refs/heads/${upstream.text.slice(prefix.length)}`;
    for (const state of ['rebase-merge', 'rebase-apply']) {
      const existing = await lstat(join(this.root, '.git', state)).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (existing)
        return {
          reason: { ok: false, reason: 'sync_failed: finish the existing rebase before saving.' },
        };
    }
    const local = (await this.git(['rev-parse', 'HEAD'])).text;
    const fetched = await this.git(['fetch', 'origin', branch], true, true);
    if (fetched.code) return { reason: { ok: false, reason: `sync_failed: ${fetched.error}` } };
    const remote = (await this.git(['rev-parse', 'FETCH_HEAD'])).text;
    if (publishing) {
      const refused = await this.publicationApprovalRefusal(`${remote}..${local}`);
      if (refused) return { reason: refused };
    }
    const staging = await mkdtemp(join(dirname(this.root), '.neo-home-sync-'));
    try {
      const added = await this.git(['worktree', 'add', '--detach', staging, local], true);
      if (added.code) return { reason: { ok: false, reason: `sync_failed: ${added.error}` } };
      const alreadyBased =
        publishing && !(await this.git(['merge-base', '--is-ancestor', remote, local], true)).code;
      const rebased = alreadyBased
        ? { code: 0, error: '' }
        : await this.git(['-C', staging, 'rebase', remote], true, true);
      const candidate = (await this.git(['-C', staging, 'rev-parse', 'HEAD'])).text;
      const diverged =
        !rebased.code &&
        (await this.git(['merge-base', '--is-ancestor', local, candidate], true)).code === 1;
      if (rebased.code || diverged) {
        let conflict: HomeConflict | undefined;
        const paths = (
          await this.git(
            diverged
              ? ['diff', '--name-only', '-z', local, remote]
              : ['-C', staging, 'diff', '--name-only', '--diff-filter=U', '-z']
          )
        ).bytes
          .toString('utf8')
          .split('\0')
          .filter(Boolean);
        if (paths.length || diverged) {
          const versions = await Promise.all(
            paths.map(async (path) => {
              const full = async (revision: string) => {
                const blob = await this.git(['show', `${revision}:${path}`], true);
                if (blob.code) return '(file absent)';
                const text = blob.bytes.toString('utf8');
                return Buffer.from(text, 'utf8').equals(blob.bytes)
                  ? text
                  : `Base64 bytes: ${blob.bytes.toString('base64')}`;
              };
              return `File: ${JSON.stringify(path)}\n\nLocal (${local})\n${await full(local)}\n\nRemote (${remote})\n${await full(remote)}`;
            })
          );
          const diff = (
            await this.git([
              'diff',
              '--no-ext-diff',
              '--no-textconv',
              '--unified=2',
              local,
              remote,
              '--',
              ...paths,
            ])
          ).text;
          const lines = diff.split('\n');
          const excerpt = [
            ...lines.slice(0, 4),
            ...lines.filter((line) => line.startsWith('-')).slice(1, 4),
            ...lines.filter((line) => line.startsWith('+')).slice(1, 4),
          ]
            .map((line) => line.slice(0, 120))
            .join('\n');
          conflict = {
            id: neoDerivedId(JSON.stringify([this.root, local, remote])),
            subject: {
              local,
              remote,
              paths,
              diverged,
              excerpt: excerpt.slice(0, 1000).replaceAll('`', '\u02cb'),
            },
            document: versions.length
              ? versions.join('\n\n────────────────\n\n')
              : `Local (${local})\n\nRemote (${remote})\n\nNo document differences; the branch histories diverge. Review the preserved histories with the human before reconciling.`,
          };
        }
        return {
          reason: {
            ok: false,
            ...(conflict ? { conflict } : {}),
            reason: `${conflict ? 'conflict' : 'sync_failed'}: isolated rebase not applied; local files preserved. ${diverged ? 'Branch histories diverge; review the question before reconciling.' : rebased.error}`,
          },
        };
      }
      for (const state of ['rebase-merge', 'rebase-apply'])
        if (
          await lstat(join(this.root, '.git', state)).catch((error) => {
            if (error.code !== 'ENOENT') throw error;
            return null;
          })
        )
          return {
            reason: {
              ok: false,
              reason: 'sync_failed: a home rebase began during synchronization; no update applied.',
            },
          };
      const applied = await this.git(
        ['merge', '--ff-only', '--no-overwrite-ignore', '--no-autostash', candidate],
        true
      );
      return applied.code
        ? {
            reason: {
              ok: false,
              reason: `sync_failed: unsafe home update refused; no cleanup or rollback attempted. ${applied.error}`,
            },
          }
        : { value: branch };
    } finally {
      await this.git(['worktree', 'remove', '--force', staging], true);
      await rmdir(staging).catch((error) => {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error;
      });
    }
  }

  private sequence<T>(run: () => Promise<T>): Promise<T> {
    const result = this.pending.then(run);
    this.pending = result.catch(() => {});
    return result;
  }

  init(remoteUrl?: string): Promise<HomeResult> {
    return this.sequence(async () => {
      if (remoteUrl) {
        const cloned = await this.clone(remoteUrl);
        if (cloned) return cloned;
      }
      return this.initialize();
    });
  }

  private async clone(remoteUrl: string): Promise<{ ok: false; reason: string } | null> {
    await mkdir(this.root, { recursive: true });
    const existing = await readdir(this.root);
    if (existing.includes('.git')) {
      const origin = await this.git(['remote', 'get-url', 'origin'], true);
      if (origin.code)
        return {
          ok: false,
          reason:
            'local_home_exists: this local history has no origin. Keep it; clone into a fresh data directory, or have the human reconcile it with the shared remote before retrying.',
        };
      return origin.text === remoteUrl
        ? null
        : { ok: false, reason: 'remote_exists: keep the existing home and its origin.' };
    }
    if (existing.some((name) => name !== '.coordinators'))
      return {
        ok: false,
        reason: 'home_exists: choose an empty home; existing files are preserved.',
      };
    const staging = await mkdtemp(join(dirname(this.root), '.neo-clone-'));
    const created: { path: string; directory: boolean }[] = [];
    const publish = async (source: string, target: string): Promise<void> => {
      const entry = await lstat(source);
      if (entry.isDirectory()) {
        await mkdir(target);
        created.push({ path: target, directory: true });
        for (const name of await readdir(source))
          await publish(join(source, name), join(target, name));
      } else {
        if (entry.isSymbolicLink()) await symlink(await readlink(source), target);
        else await copyFile(source, target, constants.COPYFILE_EXCL);
        created.push({ path: target, directory: false });
      }
    };
    try {
      const cloned = await this.git(
        ['clone', '--no-hardlinks', '--', remoteUrl, staging],
        true,
        true
      );
      if (cloned.code) return { ok: false, reason: `clone_failed: ${cloned.error}` };
      if ((await this.git(['-C', staging, 'rev-parse', '--verify', 'HEAD'], true)).code)
        return {
          ok: false,
          reason: 'empty_remote: select a home with a committed default branch.',
        };
      const entries = await readdir(staging, { withFileTypes: true });
      if (entries.some((entry) => entry.name === '.coordinators'))
        return {
          ok: false,
          reason: 'private_transcripts: remove coordinator transcripts from the remote first.',
        };
      for (const entry of entries.sort(
        (a, b) => Number(a.name === '.git') - Number(b.name === '.git')
      )) {
        await publish(join(staging, entry.name), join(this.root, entry.name));
      }
      return null;
    } catch (error) {
      for (const entry of created.reverse())
        await (entry.directory ? rmdir(entry.path) : unlink(entry.path)).catch(() => {});
      return {
        ok: false,
        reason: `clone_failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }

  createGithub(repository: string, reserve: () => boolean) {
    return this.sequence(async () => {
      const initialized = await this.initialize();
      if (!initialized.ok) return initialized;
      if (!(await this.git(['remote', 'get-url', 'origin'], true)).code)
        return { ok: false as const, reason: 'remote_exists: keep the configured origin.' };
      const refused = await this.publicationRefusal('HEAD');
      if (refused) return refused;
      if (!reserve())
        return {
          ok: false as const,
          reason:
            'creation_unconfirmed: reconcile the prior attempt with the human; never replay creation.',
        };
      const result = await this.github([
        'repo',
        'create',
        repository,
        '--private',
        '--source',
        '.',
        '--remote',
        'origin',
        '--push',
      ]);
      return result.code
        ? {
            ok: false as const,
            reason: `creation_unconfirmed: check GitHub/origin with the human before any retry. ${result.error}`,
          }
        : { ok: true as const };
    });
  }

  save(input: HomeSavePlan): Promise<HomeSaveResult> {
    return this.sequence(() => this.write(input));
  }

  private async publicationRefusal(range: string): Promise<HomeFailure | null> {
    const publication = requireHomeSave({
      path: 'home',
      message: 'Publish home',
      content: (await this.git([...publicationLog, range])).text,
    });
    return publication.reason ?? this.publicationApprovalRefusal(range);
  }

  private async publicationApprovalRefusal(range: string): Promise<HomeFailure | null> {
    const blocked = unapprovedHomeCommit(
      (await this.git([...publicationTrailers, range])).text,
      (id) => {
        const question = this.questions.getQuestion(id);
        return question?.state === 'answered' && question.answeredBy === 'button';
      }
    );
    if (!blocked) return null;
    const approval = blocked.approval;
    const question = approval && this.questions.getQuestion(approval.id);
    const sessionId = this.projects.defaultBinding()?.sessionId;
    if (
      approval &&
      sessionId &&
      question?.answeredBy === 'chat' &&
      this.questions.getMatter(question.askId)?.sessionId === sessionId
    ) {
      const option = approval.conflict
        ? homeConflictBinding(question, this.root) && recordedHomeChoice(question)
        : homeConfirmationOption(question);
      if (option && [question.answer].flat().join('\n') === option)
        this.questions.reopenChatApproval(question, [option], Date.now());
    }
    return {
      ok: false,
      reason: `button_required: outgoing home commit ${blocked.commit} requires its recorded button approval.`,
      ...(approval ? { questionId: approval.id } : {}),
    };
  }

  private async hasSymbolicLink(path: string): Promise<boolean> {
    const parts = path.split('/');
    for (let i = 0; i <= parts.length; i++) {
      const stat = await lstat(join(this.root, ...parts.slice(0, i))).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (stat?.isSymbolicLink()) return true;
    }
    return false;
  }

  withCommittedDocument<T>(
    path: string,
    revision: string,
    use: (content: string | null) => T | Promise<T>
  ): Promise<T> {
    return this.sequence(async () => use(await this.committedDocument(path, revision)));
  }

  private async committedDocument(path: string, revision: string): Promise<string | null> {
    if ('reason' in requireHomePath({ path }) || !/^[0-9a-f]{40}$/.test(revision)) return null;
    const metadata = await lstat(join(this.root, '.git')).catch(() => null);
    if (!metadata?.isDirectory() || (await this.hasSymbolicLink(path))) return null;
    if ((await this.git(['merge-base', '--is-ancestor', revision, 'HEAD'], true)).code) return null;
    const saved = await this.git(['show', `${revision}:${path}`], true);
    if (saved.code) return null;
    const current = await this.git(['show', `HEAD:${path}`], true);
    return !current.code && current.bytes.equals(saved.bytes) ? saved.bytes.toString('utf8') : null;
  }

  changedRevision(ref: string, revision: string | null): Promise<string | null> {
    return this.sequence(async () => {
      const path = ref.split('#')[0];
      if ('reason' in requireHomePath({ path }) || (await this.hasSymbolicLink(path))) return null;
      const metadata = await lstat(join(this.root, '.git')).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (!metadata?.isDirectory()) return null;
      const current = await this.git(
        ['--literal-pathspecs', 'log', '-1', '--format=%H', 'HEAD', '--', path],
        true
      );
      if (current.code || !current.text || current.text === revision) return null;
      if (revision) {
        const [head, previous] = await Promise.all([
          this.git(['rev-parse', '--verify', '--end-of-options', `HEAD:${path}`], true),
          this.git(['rev-parse', '--verify', '--end-of-options', `${revision}:${path}`], true),
        ]);
        if (!head.code && !previous.code && head.text === previous.text) return null;
      }
      return current.text;
    });
  }

  read(input: HomeReadInput): Promise<HomeReadResult> {
    return this.sequence(() => this.readDocument(input.path, input.includeRemote));
  }

  private async readDocument(path: string, includeRemote = false): Promise<HomeReadResult> {
    if (await this.hasSymbolicLink(path))
      return { ok: false, reason: 'invalid_path: symbolic link.' };
    const metadata = await lstat(join(this.root, '.git')).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!metadata) return { ok: false, reason: 'not_found: home is not initialized.' };
    if (!metadata.isDirectory()) return { ok: false, reason: 'invalid_path: home git directory.' };
    const synced = await this.synchronize();
    if ('reason' in synced) return synced.reason;
    if (await this.hasSymbolicLink(path))
      return { ok: false, reason: 'invalid_path: symbolic link.' };
    if (!(await this.git(['check-ignore', '-q', '--', path], true)).code)
      return { ok: false, reason: 'ignored_path: this document is git-ignored.' };
    const target = join(this.root, path);
    const stat = await lstat(target).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!stat) return { ok: false, reason: 'not_found: home document does not exist.' };
    if (!stat.isFile()) return { ok: false, reason: 'not_file: choose a regular home document.' };
    const bytes = await readFile(target);
    const content = bytes.toString('utf8');
    if (!Buffer.from(content, 'utf8').equals(bytes))
      return { ok: false, reason: 'invalid_content: home document is not UTF-8 text.' };
    return {
      ok: true,
      path,
      content,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      ...(includeRemote
        ? {
            remoteUrl: homeRemoteUrl(
              (await this.git(['config', '--get', 'remote.origin.url'], true)).text
            ),
          }
        : {}),
    };
  }

  private async replaceWithinHomeNoFollow(path: string, bytes: Buffer | null): Promise<void> {
    const target = join(this.root, path);
    if (bytes === null) {
      await rm(target, { force: true });
      return;
    }
    if (await this.hasSymbolicLink(path))
      throw Object.assign(new Error('invalid_path: symbolic link.'), { code: 'ELOOP' });
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes, {
      flag:
        constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0),
    });
  }

  private async write(input: HomeSavePlan): Promise<HomeSaveResult> {
    const paths = [input.path];
    if (input.confirmation) paths.push(join(dirname(input.path), 'decisions.md'));
    for (const path of paths)
      if (await this.hasSymbolicLink(path))
        return { ok: false, reason: 'invalid_path: symbolic link.' };
    const metadata = await lstat(join(this.root, '.git')).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (metadata && !metadata.isDirectory())
      return { ok: false, reason: 'invalid_path: home git directory.' };
    const checked = requireHomeSave(
      { ...input, content: [input.content, input.confirmation?.entry].join('\n') },
      !!metadata && !(await this.git(['remote', 'get-url', 'origin'], true)).code
    );
    if (checked.reason) return checked.reason;
    if (metadata)
      for (const path of paths)
        if (!(await this.git(['check-ignore', '-q', '--', path], true)).code)
          return {
            ok: false,
            reason: 'ignored_path: this document or decision log is git-ignored.',
          };
    if (input.resolution) {
      if (!metadata)
        return { ok: false, reason: 'stale_conflict: the home repository is missing.' };
      return applyHomeChoice(
        this.root,
        input,
        (args, failure, network, cwd) => this.git(args, failure, network, cwd),
        (range) => this.publicationRefusal(range)
      );
    }
    const initialized = await this.initialize();
    if (!initialized.ok) return initialized;
    const synced = await this.synchronize(true);
    if ('reason' in synced) return synced.reason;
    if (synced.value)
      for (const path of paths)
        if (await this.hasSymbolicLink(path))
          return { ok: false, reason: 'invalid_path: symbolic link.' };
    const originals = new Map<string, Buffer | null>();
    for (const path of paths) {
      if (!(await this.git(['check-ignore', '-q', '--', path], true)).code)
        return { ok: false, reason: 'ignored_path: this document is git-ignored.' };
      originals.set(
        path,
        await readFile(join(this.root, path)).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        })
      );
    }
    const content = Buffer.from(input.content, 'utf8');
    const committed = await this.git(['show', `HEAD:${input.path}`], true);
    if (committed.code || !committed.bytes.equals(content)) {
      const writes = new Map([[input.path, content]]);
      if (input.confirmation)
        writes.set(
          paths[1],
          Buffer.concat([
            originals.get(paths[1]) ?? Buffer.alloc(0),
            Buffer.from(input.confirmation.entry, 'utf8'),
          ])
        );
      const message = input.confirmation
        ? `${input.message}\n\nNeo-Confirmed-By: question ${input.confirmation.questionId}`
        : input.message;
      const replace = (path: string, bytes: Buffer | null) =>
        isSafeFsSupported()
          ? replaceFileWithinWorkspace(this.root, path.split('/'), bytes)
          : this.replaceWithinHomeNoFollow(path, bytes);
      try {
        for (const [path, bytes] of writes) {
          if (!isSafeFsSupported())
            await mkdir(dirname(join(this.root, path)), { recursive: true });
          await replace(path, bytes);
        }
        await this.git(['add', '--', ...paths]);
        await this.git(['commit', '--only', '-m', message, '--', ...paths]);
      } catch (error) {
        await this.git(['reset', '--', ...paths]).catch(() => {});
        for (const [path, before] of originals) await replace(path, before).catch(() => {});
        if (['ELOOP', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
          return { ok: false, reason: 'invalid_path: home path changed during save.' };
        throw error;
      }
    }
    const commit = (await this.git(['rev-parse', 'HEAD'])).text;
    if (synced.value) {
      const refused = await this.publicationRefusal(
        `${synced.value.replace('refs/heads/', 'refs/remotes/origin/')}..${commit}`
      );
      if (refused)
        return {
          ...refused,
          reason: `${refused.reason} local commit ${commit} is saved${refused.reason.startsWith('content_refused:') ? '; rewrite credential-like outgoing history before retrying publication.' : '.'}`,
        };
      const pushed = await this.git(['push', 'origin', `${commit}:${synced.value}`], true, true);
      if (pushed.code)
        return {
          ok: false,
          reason: `push_failed: local commit ${commit} is saved. ${pushed.error}`,
        };
    }
    return { ok: true, path: input.path, commit };
  }

  private async initialize(): Promise<HomeResult> {
    await mkdir(this.root, { recursive: true });
    await this.git(['init', '--quiet']);
    const hasHead = !(await this.git(['rev-parse', '--verify', 'HEAD'], true)).code;
    const ignores = (await this.git(['show', 'HEAD:.gitignore'], true)).text.split('\n');
    if (!hasHead || !HOME_RUNTIME_DIRS.every((dir) => ignores.includes(`${dir}/`))) {
      const documents = new Map([
        [
          'README.md',
          '# Neo home\n\nCurated direction and project documents. Activity stays in the daemon database.\n',
        ],
        ['direction.md', ''],
        ['.gitignore', `${HOME_RUNTIME_DIRS.map((dir) => `${dir}/`).join('\n')}\n`],
      ]);
      const created: string[] = [];
      for (const [path, content] of documents) {
        try {
          await writeFile(join(this.root, path), content, { flag: 'wx' });
          created.push(path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      }
      try {
        if (created.length) await this.git(['add', '--', ...created]);
        if (created.length || !hasHead)
          await this.git(['commit', '--allow-empty', '-om', 'Initialize Neo home', ...created]);
      } catch (error) {
        if (created.length) await this.git(['reset', '--', ...created]).catch(() => {});
        for (const path of created)
          await rm(join(this.root, path), { force: true }).catch(() => {});
        throw error;
      }
    }
    const projects = await this.projects.reserveHomeProjects();
    for (const project of projects)
      await mkdir(join(this.root, project.homePath), { recursive: true });
    return { ok: true, path: this.root, projects };
  }
}
