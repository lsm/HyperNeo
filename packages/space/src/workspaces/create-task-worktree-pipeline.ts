import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { SpaceRepository } from '../storage/space-repository.ts';
import type { SpaceWorktreeRepository } from '../storage/space-worktree-repository.ts';
import type { Logger } from '../../../daemon/src/lib/logger.ts';
import {
  MAX_NETWORK_RETRIES,
  NETWORK_RETRY_DELAYS_MS,
  retryWithBackoff,
} from '../utils/retry-utils.ts';
import { worktreeSlug } from './worktree-slug.ts';
import { getWorktreeBaseDir } from '../../../daemon/src/lib/worktree-path-utils.ts';
import { nodeWorkspaceValidationIo } from './validation-pipeline.ts';
import {
  isLiveRegisteredWorktree,
  listWorktreeDirSlugs,
  readWorktreeClaim,
  registeredWorktreePaths,
  resolveRepoRoot,
  runWorktreeGit,
  worktreeCurrentBranch,
  writeWorktreeClaim,
} from './worktree-git-probes.ts';

export interface CreateTaskWorktreeCtx {
  worktreeRepo: SpaceWorktreeRepository;
  spaceRepo: SpaceRepository;
  logger: Logger;
  spaceId: string;
  taskId: string;
  taskTitle: string;
  taskNumber: number;
  baseBranch?: string;
  repoRoot?: string;
  workspacePath?: string;
  repo?: { commandCwd: string; dirKey: string };
  worktreesDir?: string;
  slug?: string;
  worktreePath?: string;
  branchName?: string;
  result?: { path: string; slug: string };
}

function createLoadSpace(ctx: CreateTaskWorktreeCtx): CreateTaskWorktreeCtx {
  const space = ctx.spaceRepo.getSpace(ctx.spaceId);
  if (!space) {
    throw new Error(`Space not found: ${ctx.spaceId}`);
  }
  return { ...ctx, workspacePath: space.workspacePath };
}

async function createResolveRepo(ctx: CreateTaskWorktreeCtx): Promise<CreateTaskWorktreeCtx> {
  return { ...ctx, repo: await resolveRepoRoot(ctx.repoRoot ?? ctx.workspacePath!) };
}

export class WorkspaceNotGitRepositoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceNotGitRepositoryError';
  }
}

async function createAssertGitRepoRoot(ctx: CreateTaskWorktreeCtx): Promise<CreateTaskWorktreeCtx> {
  const repoRoot = ctx.repoRoot ?? ctx.workspacePath!;
  const commandCwd = ctx.repo!.commandCwd;
  if (await nodeWorkspaceValidationIo.canHostTaskWorktree(commandCwd)) return ctx;
  throw new WorkspaceNotGitRepositoryError(
    `Workspace is not a git repository: ${repoRoot} (resolved as ${commandCwd}); ` +
      `task worktrees can only be created inside a registered git repository`
  );
}

function createFindExistingRecord(ctx: CreateTaskWorktreeCtx): CreateTaskWorktreeCtx {
  const existing = ctx.worktreeRepo.getByTaskId(ctx.spaceId, ctx.taskId);
  if (existing) {
    return { ...ctx, result: { path: existing.path, slug: existing.slug } };
  }
  return ctx;
}

async function createEnsureWorktreesDir(
  ctx: CreateTaskWorktreeCtx
): Promise<CreateTaskWorktreeCtx> {
  const worktreesDir = await getWorktreeBaseDir(ctx.repo!.dirKey, (msg) => ctx.logger.warn(msg));
  if (!existsSync(worktreesDir)) {
    mkdirSync(worktreesDir, { recursive: true });
  }
  return { ...ctx, worktreesDir };
}

function createWriteRepoCwdSentinel(ctx: CreateTaskWorktreeCtx): CreateTaskWorktreeCtx {
  try {
    writeFileSync(join(ctx.worktreesDir!, '..', '.hyperneo-repo-cwd'), ctx.repo!.commandCwd);
  } catch {}
  return ctx;
}

function isForeignLiveWorktreeDir(
  registered: Set<string>,
  worktreePath: string,
  spaceId: string,
  taskId: string
): boolean {
  let real: string | null = null;
  try {
    real = realpathSync(worktreePath);
  } catch {
    return false;
  }
  if (!registered.has(real)) return false;
  const claim = readWorktreeClaim(worktreePath);
  return !(claim?.spaceId === spaceId && claim.taskId === taskId);
}

async function createComputeSlug(ctx: CreateTaskWorktreeCtx): Promise<CreateTaskWorktreeCtx> {
  const slugPrefixes = [`${ctx.worktreesDir!}${sep}`];
  const currentDir = ctx.worktreesDir!;
  const registered = await registeredWorktreePaths(ctx.repo!.commandCwd);
  const existingSlugs = [
    ...ctx.worktreeRepo.listSlugs(ctx.spaceId),
    ...slugPrefixes.flatMap((prefix) => ctx.worktreeRepo.listSlugsUnderPath(prefix)),
    ...listWorktreeDirSlugs(currentDir).filter((name) =>
      isForeignLiveWorktreeDir(registered, join(currentDir, name), ctx.spaceId, ctx.taskId)
    ),
  ];
  return { ...ctx, slug: worktreeSlug(ctx.taskTitle, ctx.taskNumber, existingSlugs) };
}

function createDeriveTarget(ctx: CreateTaskWorktreeCtx): CreateTaskWorktreeCtx {
  return {
    ...ctx,
    worktreePath: join(ctx.worktreesDir!, ctx.slug!),
    branchName: `space/${ctx.slug}`,
  };
}

async function createRecoverStaleTarget(
  ctx: CreateTaskWorktreeCtx
): Promise<CreateTaskWorktreeCtx> {
  const repo = ctx.repo!;
  const worktreePath = ctx.worktreePath!;
  const branchName = ctx.branchName!;
  if (existsSync(worktreePath)) {
    if (await isLiveRegisteredWorktree(repo.commandCwd, worktreePath)) {
      const claim = readWorktreeClaim(worktreePath);
      const currentBranch = await worktreeCurrentBranch(worktreePath);
      if (
        claim?.spaceId === ctx.spaceId &&
        claim.taskId === ctx.taskId &&
        currentBranch === branchName
      ) {
        ctx.logger.warn(
          `Adopting orphaned worktree at ${worktreePath} left by a crashed creation for task ${ctx.taskId}`
        );
        ctx.worktreeRepo.create({
          spaceId: ctx.spaceId,
          taskId: ctx.taskId,
          slug: ctx.slug!,
          path: worktreePath,
        });
        return { ...ctx, result: { path: worktreePath, slug: ctx.slug! } };
      }
      throw new Error(
        `Worktree path ${worktreePath} is already in use by a live registered worktree; refusing to recreate it for task ${ctx.taskId}`
      );
    }
    ctx.logger.warn(
      `Stale worktree directory detected at ${worktreePath} — removing before recreating`
    );
    try {
      await runWorktreeGit(repo.commandCwd, 'worktree', 'remove', '--force', worktreePath);
    } catch {
      if (!(await isLiveRegisteredWorktree(repo.commandCwd, worktreePath))) {
        rmSync(worktreePath, { recursive: true, force: true });
      }
    }
  }
  return ctx;
}

async function createPruneWorktrees(ctx: CreateTaskWorktreeCtx): Promise<CreateTaskWorktreeCtx> {
  try {
    await runWorktreeGit(ctx.repo!.commandCwd, 'worktree', 'prune');
  } catch {}
  return ctx;
}

async function createCleanupStaleBranch(
  ctx: CreateTaskWorktreeCtx
): Promise<CreateTaskWorktreeCtx> {
  const branchName = ctx.branchName!;
  try {
    const branches = await runWorktreeGit(ctx.repo!.commandCwd, 'branch', '--list', branchName);
    if (branches.trim().length > 0) {
      ctx.logger.warn(`Stale branch detected: ${branchName} — deleting before recreating`);
      await runWorktreeGit(ctx.repo!.commandCwd, 'branch', '-D', branchName);
    }
  } catch (err) {
    ctx.logger.warn(
      `Failed to clean up stale branch ${branchName}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return ctx;
}

async function createAddWorktree(ctx: CreateTaskWorktreeCtx): Promise<CreateTaskWorktreeCtx> {
  const repo = ctx.repo!;
  const worktreePath = ctx.worktreePath!;
  const branchName = ctx.branchName!;
  try {
    await retryWithBackoff(
      () =>
        runWorktreeGit(
          repo.commandCwd,
          'worktree',
          'add',
          worktreePath,
          '-b',
          branchName,
          ctx.baseBranch ?? 'HEAD'
        ),
      {
        maxRetries: MAX_NETWORK_RETRIES,
        delaysMs: NETWORK_RETRY_DELAYS_MS,
        isRetryable: (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('already exists')) return false;
          if (msg.toLowerCase().includes('fatal:')) return false;
          return true;
        },
        onRetry: (attempt, err) => {
          ctx.logger.warn(
            `git worktree add failed (attempt ${attempt}), retrying: ` +
              `${err instanceof Error ? err.message : String(err)}`
          );
        },
      }
    );
  } catch (err) {
    if (
      existsSync(worktreePath) &&
      !(await isLiveRegisteredWorktree(repo.commandCwd, worktreePath))
    ) {
      try {
        rmSync(worktreePath, { recursive: true, force: true });
      } catch {}
    }
    throw new Error(
      `Failed to create worktree for task ${ctx.taskId}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return ctx;
}

function createPersistWorktree(ctx: CreateTaskWorktreeCtx): CreateTaskWorktreeCtx {
  writeWorktreeClaim(ctx.worktreePath!, ctx.spaceId, ctx.taskId);
  ctx.worktreeRepo.create({
    spaceId: ctx.spaceId,
    taskId: ctx.taskId,
    slug: ctx.slug!,
    path: ctx.worktreePath!,
  });
  ctx.logger.info(
    `Created worktree for task ${ctx.taskId} at ${ctx.worktreePath} (branch: ${ctx.branchName})`
  );
  return { ...ctx, result: { path: ctx.worktreePath!, slug: ctx.slug! } };
}

export const runCreateTaskWorktree = (
  superpipe({
    hasResult: (ctx: CreateTaskWorktreeCtx) => ctx.result !== undefined,
  })('create-task-worktree') as PipelineAPI
)
  .input(['ctx'])
  .pipe(createLoadSpace, 'ctx', 'ctx')
  .pipe(createResolveRepo, 'ctx', 'ctx')
  .pipe(createFindExistingRecord, 'ctx', 'ctx')
  .pipe('!hasResult', 'ctx')
  .pipe(createAssertGitRepoRoot, 'ctx', 'ctx')
  .pipe(createEnsureWorktreesDir, 'ctx', 'ctx')
  .pipe(createWriteRepoCwdSentinel, 'ctx', 'ctx')
  .pipe(createComputeSlug, 'ctx', 'ctx')
  .pipe(createDeriveTarget, 'ctx', 'ctx')
  .pipe(createRecoverStaleTarget, 'ctx', 'ctx')
  .pipe('!hasResult', 'ctx')
  .pipe(createPruneWorktrees, 'ctx', 'ctx')
  .pipe(createCleanupStaleBranch, 'ctx', 'ctx')
  .pipe(createAddWorktree, 'ctx', 'ctx')
  .pipe(createPersistWorktree, 'ctx', 'ctx')
  .endAsync('ctx') as (input: CreateTaskWorktreeCtx) => Promise<CreateTaskWorktreeCtx>;
