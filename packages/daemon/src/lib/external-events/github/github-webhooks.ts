import { Logger } from '../../logger.ts';
import type { ExternalEventExtensionContext, ExternalEventReads } from '../types.ts';
import {
  GITHUB_API_BASE,
  GITHUB_POLL_REQUEST_TIMEOUT_MS,
  GitHubApiError,
  gitHubPollingHeaders,
} from './github-api.ts';
import type { GitHubPollingRepo, NormalizedGitHubEvent } from './github-normalizer.ts';
import { gitHubRepoPath, pickPrNumbersByHeadSha } from './github-pr-head-ref.ts';
import type { GitHubEventExtensionRepository, GitHubWatchedRepo } from './github-repository.ts';
import {
  runGithubWebhookAdmission,
  type WebhookAdmissionContext,
  type WebhookAdmissionDeps,
  type WebhookAdmissionInput,
  type WebhookPrResolution,
} from './webhook-admission-pipeline.ts';

const log = new Logger('github-event-extension');
const DEPLOYMENT_PR_RESOLUTION_TIMEOUT_MS = 5_000;
const WEBHOOK_EVENTS = [
  'push',
  'pull_request',
  'issue_comment',
  'pull_request_review',
  'pull_request_review_comment',
  'pull_request_review_thread',
  'check_run',
  'status',
  'check_suite',
  'deployment',
  'deployment_status',
  'branch_protection_rule',
  'merge_group',
];
const REQUIRED_WEBHOOK_EVENTS = WEBHOOK_EVENTS.filter(
  (event) => event !== 'push' && event !== 'merge_group'
);
const REPO_HOOK_WEBHOOK_EVENTS = WEBHOOK_EVENTS.filter((event) => event !== 'merge_group');
const WEBHOOK_PATH = '/webhook/github/space';

interface GitHubHookResponse {
  id: number;
  active: boolean;
  events?: string[];
  config?: {
    url?: string;
    content_type?: string;
  };
}

export interface GitHubWebhookHost {
  sourceId: string;
  repo: GitHubEventExtensionRepository;
  eventStore: ExternalEventReads | null;
  context(): ExternalEventExtensionContext | undefined;
  fetchImpl(): typeof fetch;
  githubFetch(path: string, init?: RequestInit): Promise<Response>;
  resolveToken(): Promise<string | undefined>;
  rateLimitedUntil(): number;
  loginSnapshot(): Promise<string>;
  publishEvent(
    spaceId: string,
    event: NormalizedGitHubEvent,
    context: ExternalEventExtensionContext,
    tokenLoginSnapshot: string
  ): Promise<boolean>;
}

export class GitHubWebhooks {
  readonly routes = [
    {
      method: 'POST',
      path: '/webhook/github/space',
      handle: (req: Request, _context: ExternalEventExtensionContext) => this.handleWebhook(req),
    },
  ] as const;

  private stopped = true;
  private reconcileSweepPromise?: Promise<void>;
  private webhookConfigQueues = new Map<string, Promise<void>>();

  constructor(
    private readonly host: GitHubWebhookHost,
    private readonly autoReconcile = false
  ) {}

  start(): void {
    this.stopped = false;
    if (this.autoReconcile) {
      this.reconcileSweepPromise = this.reconcileManagedWebhooks()
        .catch((error) => {
          log.warn('GitHub webhook reconciliation sweep failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          this.reconcileSweepPromise = undefined;
        });
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.reconcileSweepPromise;
  }

  private async handleWebhook(req: Request): Promise<Response> {
    const signature = req.headers.get('X-Hub-Signature-256');
    const eventType = req.headers.get('X-GitHub-Event');
    const deliveryId = req.headers.get('X-GitHub-Delivery');
    let tokenLoginSnapshot: string | undefined;
    let dropped = 0;

    const deps: WebhookAdmissionDeps = {
      getContext: async () => {
        const context = this.host.context();
        if (!context) return null;
        return {
          getGlobalConfig: () => context.config.getGlobalConfig(this.host.sourceId),
          isSpaceEnabled: (spaceId: string) => this.host.repo.isSpaceEnabled(spaceId),
          publishEvent: async (spaceId: string, event) => {
            if (tokenLoginSnapshot === undefined) {
              tokenLoginSnapshot = await this.host.loginSnapshot();
            }
            const ok = await this.host.publishEvent(spaceId, event, context, tokenLoginSnapshot);
            if (!ok) dropped++;
          },
          storedEventPrNumber: (spaceId: string, dedupeKey: string) => {
            const prNumber = this.host.eventStore?.getByDedupe(
              spaceId,
              this.host.sourceId,
              dedupeKey
            )?.event.payload.prNumber;
            return typeof prNumber === 'number' ? prNumber : undefined;
          },
        } as WebhookAdmissionContext;
      },
      listWebhookValidationRepos: () => this.host.repo.listWebhookValidationRepos(),
      resolvePrNumbers: async (repo, sha) =>
        this.resolveWebhookPrNumbers(eventType ?? '', repo, sha),
      markWebhookReceived: (repoId: string) => this.host.repo.markWebhookReceived(repoId),
    };

    const input: WebhookAdmissionInput = {
      signature,
      eventType,
      deliveryId,
      readRaw: () => req.text(),
    };

    const result = await runGithubWebhookAdmission(deps, input);
    const spaces = result.body.spaces;
    if (typeof spaces === 'number' && dropped > 0) {
      result.body.spaces = spaces - dropped;
    }
    return Response.json(result.body, { status: result.status });
  }

  private async resolveWebhookPrNumbers(
    eventType: string,
    repo: GitHubPollingRepo,
    sha: string
  ): Promise<WebhookPrResolution> {
    if (eventType === 'status') {
      const prNumbers = await this.resolvePullRequestNumbersForCommit(repo.owner, repo.repo, sha);
      return { prNumbers, rateLimited: false, resolutionFailed: false };
    }
    if (Date.now() < this.host.rateLimitedUntil()) {
      return { prNumbers: [], rateLimited: true, resolutionFailed: false };
    }
    const { prNumbers, sawError } = await this.resolveDeploymentPrNumbers(repo, sha);
    return { prNumbers, rateLimited: false, resolutionFailed: sawError };
  }

  private async resolveDeploymentPrNumbers(
    repo: GitHubPollingRepo,
    sha: string
  ): Promise<{ prNumbers: number[]; sawError: boolean }> {
    if (!sha) return { prNumbers: [], sawError: false };
    const repoPath = gitHubRepoPath(repo.owner, repo.repo);
    const result = await this.fetchDeploymentPrList(
      `/repos/${repoPath}/commits/${encodeURIComponent(sha)}/pulls?per_page=100`
    );
    if (result.kind === 'error') return { prNumbers: [], sawError: true };
    return { prNumbers: pickPrNumbersByHeadSha(result.pulls, sha), sawError: false };
  }

  private async fetchDeploymentPrList(
    path: string
  ): Promise<{ kind: 'ok'; pulls: unknown } | { kind: 'error' }> {
    try {
      const response = await this.host.githubFetch(path, {
        signal: AbortSignal.timeout(DEPLOYMENT_PR_RESOLUTION_TIMEOUT_MS),
      });
      return { kind: 'ok', pulls: await response.json() };
    } catch {
      return { kind: 'error' };
    }
  }

  private async resolvePullRequestNumbersForCommit(
    owner: string,
    repo: string,
    sha: string
  ): Promise<number[]> {
    const fetchImpl = this.host.fetchImpl();
    const token = await this.host.resolveToken();
    const headers = gitHubPollingHeaders(token);
    const numbers: number[] = [];
    const seen = new Set<number>();
    for (let page = 1; page <= 5; page++) {
      let response: Response;
      try {
        response = await fetchImpl(
          `${GITHUB_API_BASE}/repos/${gitHubRepoPath(owner, repo)}/commits/${encodeURIComponent(sha)}/pulls?per_page=100&page=${page}`,
          { headers, signal: AbortSignal.timeout(GITHUB_POLL_REQUEST_TIMEOUT_MS) }
        );
      } catch {
        break;
      }
      if (!response.ok) break;
      let rows: unknown;
      try {
        rows = await response.json();
      } catch {
        break;
      }
      if (!Array.isArray(rows) || rows.length === 0) break;
      for (const row of rows) {
        const pr = row && typeof row === 'object' ? (row as Record<string, unknown>) : {};
        const head =
          pr.head && typeof pr.head === 'object' ? (pr.head as Record<string, unknown>) : {};
        const headSha = typeof head.sha === 'string' ? head.sha : '';
        const state = typeof pr.state === 'string' ? pr.state : '';
        if (headSha && headSha === sha && state === 'open') {
          const number = typeof pr.number === 'number' ? pr.number : 0;
          if (number && !seen.has(number)) {
            seen.add(number);
            numbers.push(number);
          }
        }
      }
      if (rows.length < 100) break;
    }
    return numbers;
  }

  async isWebhookDeliveryEnabled(): Promise<boolean> {
    const context = this.host.context();
    if (!context) return false;
    const global = await context.config.getGlobalConfig(this.host.sourceId);
    return global.globallyEnabled && global.capabilities.webhooks !== false;
  }

  runExclusiveWebhookConfig<T>(owner: string, repo: string, fn: () => Promise<T>): Promise<T> {
    const key = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
    const prev = this.webhookConfigQueues.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => {},
      () => {}
    );
    this.webhookConfigQueues.set(key, tail);
    tail.finally(() => {
      if (this.webhookConfigQueues.get(key) === tail) this.webhookConfigQueues.delete(key);
    });
    return run;
  }

  async autoConfigureWebhook(params: {
    spaceId: string;
    owner: string;
    repo: string;
  }): Promise<GitHubWatchedRepo> {
    if (!(await this.host.resolveToken())) {
      throw new Error('GITHUB_TOKEN is required to configure GitHub webhooks');
    }
    const webhookUrl = getConfiguredWebhookUrl();
    return this.runExclusiveWebhookConfig(
      params.owner,
      params.repo,
      async (): Promise<GitHubWatchedRepo> => {
        const existing = this.host.repo.getWatchedRepo(params.spaceId, params.owner, params.repo);
        const reusable = this.host.repo.getAutoRegisteredRepo(
          params.owner,
          params.repo,
          webhookUrl
        );
        const source = existing?.webhookAutoRegistered ? existing : reusable;
        const secret = existing?.webhookAutoRegistered
          ? generateWebhookSecret()
          : (reusable?.webhookSecret ?? generateWebhookSecret());
        try {
          const hook = await this.configureRemoteWebhook(params, source, webhookUrl, secret);
          const checkedAt = Date.now();
          const configuredAt = Date.now();
          const storedUrl = hook.config?.url ?? webhookUrl;
          if (source?.webhookRemoteId) {
            this.host.repo.updateSharedAutoHook({
              owner: params.owner,
              repo: params.repo,
              previousWebhookRemoteId: source.webhookRemoteId,
              webhookRemoteId: hook.id,
              webhookSecret: secret,
              webhookUrl: storedUrl,
              webhookActive: hook.active,
              webhookLastCheckedAt: checkedAt,
              webhookConfiguredAt: configuredAt,
            });
          }
          return this.host.repo.upsertWatchedRepo({
            spaceId: params.spaceId,
            owner: params.owner,
            repo: params.repo,
            webhookSecret: secret,
            webhookEnabled: true,
            webhookRemoteId: hook.id,
            webhookUrl: storedUrl,
            webhookAutoRegistered: true,
            webhookActive: hook.active,
            webhookLastCheckedAt: checkedAt,
            webhookLastError: null,
            webhookConfiguredAt: configuredAt,
          });
        } catch (error) {
          const hookConfirmedGone = (error as Error & { hookConfirmedDeleted?: boolean })
            .hookConfirmedDeleted;
          if (hookConfirmedGone && source && source.webhookRemoteId) {
            this.updateWebhookStatus(source, {
              active: false,
              lastCheckedAt: Date.now(),
              lastError: error instanceof Error ? error.message : String(error),
            });
          } else if (!(error instanceof GitHubApiError) && source && source.webhookRemoteId) {
            this.updateWebhookStatus(source, {
              lastCheckedAt: Date.now(),
              lastError: `webhook update uncertain: ${
                error instanceof Error ? error.message : String(error)
              }`,
            });
          }
          throw error;
        }
      }
    );
  }

  async checkWebhook(spaceId: string, owner: string, repo: string): Promise<GitHubWatchedRepo> {
    if (!(await this.host.resolveToken())) {
      throw new Error('GITHUB_TOKEN is required to check GitHub webhooks');
    }
    const watched = this.host.repo.getWatchedRepo(spaceId, owner, repo);
    if (!watched) throw new Error(`Repository ${owner}/${repo} is not watched`);
    if (!watched.webhookRemoteId)
      throw new Error(`Repository ${owner}/${repo} has no auto-configured webhook`);
    try {
      let hook = await this.getRemoteWebhook(watched);
      let error = validateRemoteHook(watched, hook);
      let effective = watched;
      let selfHealPatched = false;
      if (
        watched.webhookAutoRegistered &&
        watched.webhookRemoteId &&
        watched.webhookSecret &&
        missingRequiredEvents(hook).length > 0
      ) {
        try {
          const healed = await this.runExclusiveWebhookConfig(
            watched.owner,
            watched.repo,
            async () => {
              const current = this.host.repo.getWatchedRepo(
                watched.spaceId,
                watched.owner,
                watched.repo
              );
              if (!current?.webhookSecret) return { hook, row: effective, patched: false };
              if (!isOnlyMissingEvents(current, hook)) {
                return { hook, row: current, patched: false };
              }
              const patchedHook = await this.updateRemoteWebhook(
                current,
                current.webhookUrl ?? getConfiguredWebhookUrl(),
                current.webhookSecret
              );
              return { hook: patchedHook, row: current, patched: true };
            }
          );
          hook = healed.hook;
          effective = healed.row;
          selfHealPatched = healed.patched;
          error = validateRemoteHook(effective, hook);
        } catch (healError) {
          if (!(healError instanceof GitHubApiError)) {
            this.updateWebhookStatus(effective, {
              lastCheckedAt: Date.now(),
              lastError: `webhook update uncertain: ${
                healError instanceof Error ? healError.message : String(healError)
              }`,
            });
            const result = this.host.repo.getWatchedRepoById(effective.id);
            if (!result) throw new Error('Repository was removed during webhook check');
            return result;
          }
        }
      }
      const currentError =
        this.host.repo.getWatchedRepoById(effective.id)?.webhookLastError ?? null;
      const priorErrorIsUpdateUncertain = currentError?.includes('update uncertain') ?? false;
      this.updateWebhookStatus(effective, {
        active: !error,
        lastCheckedAt: Date.now(),
        lastError: priorErrorIsUpdateUncertain && !selfHealPatched ? currentError : error,
      });
    } catch (error) {
      const currentError = this.host.repo.getWatchedRepoById(watched.id)?.webhookLastError ?? null;
      const priorErrorIsUpdateUncertain = currentError?.includes('update uncertain') ?? false;
      this.updateWebhookStatus(watched, {
        active: error instanceof GitHubApiError && error.status === 404 ? false : undefined,
        lastCheckedAt: Date.now(),
        lastError: priorErrorIsUpdateUncertain
          ? currentError
          : error instanceof Error
            ? error.message
            : String(error),
      });
      throw error;
    }
    const result = this.host.repo.getWatchedRepoById(watched.id);
    if (!result) throw new Error('Repository was removed during webhook check');
    return result;
  }

  private updateWebhookStatus(
    watched: GitHubWatchedRepo,
    status: {
      active?: boolean | null;
      lastCheckedAt?: number | null;
      lastError?: string | null;
    }
  ): void {
    if (watched.webhookAutoRegistered && watched.webhookRemoteId) {
      this.host.repo.updateSharedWebhookStatus(
        watched.owner,
        watched.repo,
        watched.webhookRemoteId,
        status
      );
      return;
    }
    this.host.repo.updateWebhookStatus(watched.id, status);
  }

  private async reconcileWebhookEvents(
    watched: GitHubWatchedRepo
  ): Promise<{ hook: GitHubHookResponse; patched: boolean } | null> {
    if (!watched.webhookAutoRegistered || !watched.webhookRemoteId || !watched.webhookSecret) {
      return null;
    }
    let hook: GitHubHookResponse;
    try {
      hook = await this.getRemoteWebhook(watched);
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) {
        this.updateWebhookStatus(watched, {
          active: false,
          lastCheckedAt: Date.now(),
          lastError: error.message,
        });
      }
      throw error;
    }
    if (missingRequiredEvents(hook).length === 0) return { hook, patched: false };
    if (!isOnlyMissingEvents(watched, hook)) return { hook, patched: false };
    const webhookUrl = watched.webhookUrl ?? getConfiguredWebhookUrl();
    try {
      hook = await this.updateRemoteWebhook(watched, webhookUrl, watched.webhookSecret);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof GitHubApiError) {
        this.updateWebhookStatus(watched, {
          active: false,
          lastCheckedAt: Date.now(),
          lastError: message,
        });
      } else {
        this.updateWebhookStatus(watched, {
          lastCheckedAt: Date.now(),
          lastError: `webhook update uncertain: ${message}`,
        });
      }
      throw error;
    }
    return { hook, patched: true };
  }

  async reconcileManagedWebhooks(): Promise<void> {
    if (!(await this.host.resolveToken())) return;
    if (!(await this.isWebhookDeliveryEnabled())) return;
    if (Date.now() < this.host.rateLimitedUntil()) return;
    const seen = new Set<string>();
    const hooks = this.host.repo
      .listWebhookValidationRepos()
      .filter((r) => r.webhookAutoRegistered && r.webhookRemoteId && r.webhookSecret)
      .filter((r) => {
        const key = `${r.owner.toLowerCase()}/${r.repo.toLowerCase()}:${r.webhookRemoteId}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    for (const watched of hooks) {
      if (this.stopped) return;
      if (Date.now() < this.host.rateLimitedUntil()) return;
      try {
        await this.reconcileSharedHook(watched.spaceId, watched.owner, watched.repo);
      } catch (error) {
        if (Date.now() < this.host.rateLimitedUntil()) {
          log.warn('GitHub webhook reconcile paused — API rate-limited', {
            repo: `${watched.owner}/${watched.repo}`,
            status: error instanceof GitHubApiError ? error.status : undefined,
            retryAt: new Date(this.host.rateLimitedUntil()).toISOString(),
          });
          return;
        }
        log.warn('GitHub webhook reconcile failed', {
          repo: `${watched.owner}/${watched.repo}`,
          status: error instanceof GitHubApiError ? error.status : undefined,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private async reconcileSharedHook(spaceId: string, owner: string, repo: string): Promise<void> {
    await this.runExclusiveWebhookConfig(owner, repo, async () => {
      const current = this.host.repo.getWatchedRepo(spaceId, owner, repo);
      if (!current) return;
      const result = await this.reconcileWebhookEvents(current);
      if (!result) return;
      const { hook, patched } = result;
      const error = validateRemoteHook(current, hook);
      const currentError = this.host.repo.getWatchedRepoById(current.id)?.webhookLastError ?? null;
      const priorUncertain = currentError?.includes('update uncertain') ?? false;
      this.updateWebhookStatus(current, {
        active: !error,
        lastCheckedAt: Date.now(),
        lastError: patched || !priorUncertain ? error : currentError,
      });
    });
  }

  private async configureRemoteWebhook(
    params: { owner: string; repo: string },
    source: GitHubWatchedRepo | null,
    webhookUrl: string,
    secret: string
  ): Promise<GitHubHookResponse> {
    if (!source?.webhookRemoteId) {
      return await this.createRemoteWebhook(params.owner, params.repo, webhookUrl, secret);
    }
    try {
      return await this.updateRemoteWebhook(source, webhookUrl, secret);
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) {
        try {
          return await this.createRemoteWebhook(params.owner, params.repo, webhookUrl, secret);
        } catch (createError) {
          if (createError instanceof GitHubApiError) {
            (createError as Error & { hookConfirmedDeleted?: boolean }).hookConfirmedDeleted = true;
          }
          throw createError;
        }
      }
      throw error;
    }
  }

  private async createRemoteWebhook(
    owner: string,
    repo: string,
    webhookUrl: string,
    secret: string
  ): Promise<GitHubHookResponse> {
    const repoPath = gitHubRepoPath(owner, repo);
    const response = await this.host.githubFetch(`/repos/${repoPath}/hooks`, {
      method: 'POST',
      body: JSON.stringify({
        name: 'web',
        active: true,
        events: REPO_HOOK_WEBHOOK_EVENTS,
        config: {
          url: webhookUrl,
          content_type: 'json',
          secret,
          insecure_ssl: '0',
        },
      }),
    });
    return (await response.json()) as GitHubHookResponse;
  }

  private async updateRemoteWebhook(
    watched: GitHubWatchedRepo,
    webhookUrl: string,
    secret: string
  ): Promise<GitHubHookResponse> {
    const repoPath = gitHubRepoPath(watched.owner, watched.repo);
    const response = await this.host.githubFetch(
      `/repos/${repoPath}/hooks/${watched.webhookRemoteId}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          active: true,
          events: REPO_HOOK_WEBHOOK_EVENTS,
          config: {
            url: webhookUrl,
            content_type: 'json',
            secret,
            insecure_ssl: '0',
          },
        }),
      }
    );
    return (await response.json()) as GitHubHookResponse;
  }

  private async getRemoteWebhook(watched: GitHubWatchedRepo): Promise<GitHubHookResponse> {
    const repoPath = gitHubRepoPath(watched.owner, watched.repo);
    const response = await this.host.githubFetch(
      `/repos/${repoPath}/hooks/${watched.webhookRemoteId}`
    );
    return (await response.json()) as GitHubHookResponse;
  }

  async deleteRemoteWebhookIfUnshared(watched: GitHubWatchedRepo): Promise<void> {
    if (!watched.webhookRemoteId) return;
    if (
      this.host.repo.countAutoRegisteredHookRefs(
        watched.owner,
        watched.repo,
        watched.webhookRemoteId
      ) > 1
    ) {
      return;
    }
    await this.deleteRemoteWebhook(watched);
  }

  private async deleteRemoteWebhook(watched: GitHubWatchedRepo): Promise<void> {
    if (!(await this.host.resolveToken())) {
      throw new Error('GITHUB_TOKEN is required to delete GitHub webhooks');
    }
    const repoPath = gitHubRepoPath(watched.owner, watched.repo);
    try {
      await this.host.githubFetch(`/repos/${repoPath}/hooks/${watched.webhookRemoteId}`, {
        method: 'DELETE',
      });
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) return;
      if (!(error instanceof GitHubApiError)) {
        this.updateWebhookStatus(watched, {
          lastCheckedAt: Date.now(),
          lastError: `webhook deletion uncertain: ${
            error instanceof Error ? error.message : String(error)
          }`,
        });
      }
      throw error;
    }
  }
}

function missingRequiredEvents(hook: GitHubHookResponse): string[] {
  const events = new Set(hook.events ?? []);
  if (events.has('*')) return [];
  return REQUIRED_WEBHOOK_EVENTS.filter((event) => !events.has(event));
}

function validateRemoteHook(watched: GitHubWatchedRepo, hook: GitHubHookResponse): string | null {
  if (!hook.active) return 'GitHub webhook is disabled';
  if (watched.webhookUrl && hook.config?.url !== watched.webhookUrl) {
    return 'GitHub webhook URL does not match this HyperNeo endpoint';
  }
  if (hook.config?.content_type !== 'json') {
    return 'GitHub webhook content type must be JSON';
  }
  const missingEvents = missingRequiredEvents(hook);
  if (missingEvents.length > 0) {
    return `GitHub webhook is missing events: ${missingEvents.join(', ')}`;
  }
  return null;
}

function isOnlyMissingEvents(watched: GitHubWatchedRepo, hook: GitHubHookResponse): boolean {
  if (!hook.active) return false;
  if (watched.webhookUrl && hook.config?.url !== watched.webhookUrl) return false;
  if (hook.config?.content_type !== 'json') return false;
  return missingRequiredEvents(hook).length > 0;
}

function generateWebhookSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function getConfiguredWebhookUrl(): string {
  const baseUrl = process.env.HYPERNEO_PUBLIC_URL ?? process.env.PUBLIC_URL;
  if (!baseUrl) {
    throw new Error('HYPERNEO_PUBLIC_URL is required to configure GitHub webhooks');
  }

  let url: URL;
  try {
    url = new URL(WEBHOOK_PATH, baseUrl);
  } catch {
    throw new Error('HYPERNEO_PUBLIC_URL must be a valid URL');
  }
  if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
    throw new Error('HYPERNEO_PUBLIC_URL must use HTTPS unless it points to localhost');
  }
  return url.toString();
}
