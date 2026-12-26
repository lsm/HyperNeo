import type { MessageHub } from '@hyperneo/shared';
import {
  credentialFingerprint,
  GITHUB_CREDENTIAL_ACCOUNT,
  GITHUB_CREDENTIAL_SERVICE,
  type GitHubEventExtension,
} from '../../../daemon/src/lib/external-events/github/github-event-extension.ts';
import type { GitHubWatchedRepo } from '../../../daemon/src/lib/external-events/github/github-repository.ts';
import type { ExternalEventExtensionContext } from '../../../daemon/src/lib/external-events/types.ts';
import { buildGitHubHealthSnapshot } from '../github/health-report.ts';
import { projectGitHubWatchedRepo } from '../github/watched-projection.ts';
import type { GitHubWebhooks } from '../github/webhooks/github-webhooks.ts';
import { Logger } from '../../../daemon/src/lib/logger.ts';
import { gatewayFor } from '../../../daemon/src/storage/db-gateway/db-gateway.ts';
import { gitHubFilterWrites } from '../../../daemon/src/storage/repositories/github-filter-write.ts';
import { gitHubPollingWrites } from '../../../daemon/src/storage/repositories/github-polling-enabled-write.ts';
import { gitHubTablesForScope } from '../../../daemon/src/storage/repositories/github-scope.ts';
import { gitHubSpaceEnabledWrites } from '../../../daemon/src/storage/repositories/github-space-enabled-write.ts';
import { gitHubWatchPollingWrite } from '../../../daemon/src/storage/repositories/github-watch-polling-write.ts';
import { gitHubWatchedConfigWrite } from '../../../daemon/src/storage/repositories/github-watched-config-write.ts';
import {
  gitHubHookCountRead,
  gitHubWatchedRepoRead,
} from '../../../daemon/src/storage/repositories/github-watched-repo-read.ts';

function gitHubChangedTables(spaceId: string): string[] {
  const tables = gitHubTablesForScope(spaceId);
  return tables ? [tables.watched] : [];
}

const log = new Logger('space-github-handlers');

const GITHUB_TOKEN_PREFIXES = ['ghp_', 'github_pat_', 'gho_'] as const;
const GITHUB_TOKEN_MIN_LENGTH = 16;

export function setupSpaceGitHubHandlers(
  hub: MessageHub,
  github: GitHubEventExtension,
  webhooks: GitHubWebhooks,
  context: ExternalEventExtensionContext
): void {
  hub.onRequest('space.github.enable', async (data) => {
    await assertRpcConfigEnabled(context, github.sourceId);
    const params = data as { spaceId: string };
    if (!params.spaceId) throw new Error('spaceId is required');
    await gatewayFor(github.db).call(
      gitHubSpaceEnabledWrites,
      'persist',
      params.spaceId,
      true,
      Date.now()
    );
    const willReenablePollingRows = github.repo
      .listWatchedRepos(params.spaceId)
      .some((repo) => repo.pollingEnabled);
    if (willReenablePollingRows && github.getPollIntervalMs() > 0) {
      await github.enablePollingCapability(context);
      github.ensurePollingActive();
    }
    context.onSourceConfigChanged({
      source: github.sourceId,
      spaceId: params.spaceId,
      kind: 'space_enabled',
      tables: gitHubChangedTables(params.spaceId),
    });
    return { spaceId: params.spaceId, source: github.sourceId, enabled: true };
  });

  hub.onRequest('space.github.disable', async (data) => {
    await assertRpcConfigEnabled(context, github.sourceId);
    const params = data as { spaceId: string };
    if (!params.spaceId) throw new Error('spaceId is required');
    await gatewayFor(github.db).call(
      gitHubSpaceEnabledWrites,
      'persist',
      params.spaceId,
      false,
      Date.now()
    );
    context.onSourceConfigChanged({
      source: github.sourceId,
      spaceId: params.spaceId,
      kind: 'space_disabled',
      tables: gitHubChangedTables(params.spaceId),
    });
    return { spaceId: params.spaceId, source: github.sourceId, enabled: false };
  });

  hub.onRequest('space.github.watchRepo', async (data) => {
    await assertRpcConfigEnabled(context, github.sourceId);
    const params = data as {
      spaceId: string;
      owner: string;
      repo: string;
      webhookSecret?: string;
      webhookEnabled?: boolean;
      pollingEnabled?: boolean;
      enabled?: boolean;
    };
    if (!params.spaceId || !params.owner || !params.repo) {
      throw new Error('spaceId, owner and repo are required');
    }
    const watchedKey = { spaceId: params.spaceId, owner: params.owner, repo: params.repo };
    const existingForValidation = await gatewayFor(github.db).run(
      gitHubWatchedRepoRead,
      watchedKey
    );
    if (params.pollingEnabled && !existingForValidation?.pollingEnabled) {
      assertPollingIntervalEnabled(github);
    }
    const upsertParams = {
      spaceId: params.spaceId,
      owner: params.owner,
      repo: params.repo,
      webhookSecret: params.webhookSecret,
      webhookEnabled: params.webhookEnabled,
      pollingEnabled: params.pollingEnabled,
      enabled: params.enabled,
    };
    const watchedRepo = await webhooks.runExclusiveWebhookConfig(
      params.owner,
      params.repo,
      async (): Promise<GitHubWatchedRepo> => {
        const existing = await gatewayFor(github.db).run(gitHubWatchedRepoRead, watchedKey);
        const replacingAutoSecret = Boolean(
          params.webhookSecret && existing?.webhookAutoRegistered
        );
        const disablingAutoWebhook = Boolean(
          existing?.webhookAutoRegistered &&
            existing.webhookEnabled &&
            params.webhookEnabled === false
        );
        const manualSecretRotated =
          existing != null &&
          Boolean(params.webhookSecret) &&
          !existing.webhookAutoRegistered &&
          existing.webhookSecret !== params.webhookSecret;
        if ((replacingAutoSecret || disablingAutoWebhook) && existing?.webhookRemoteId) {
          await webhooks.deleteRemoteWebhookIfUnshared(existing);
        }
        return gatewayFor(github.db).run(gitHubWatchedConfigWrite, {
          params: upsertParams,
          clearRegistration: replacingAutoSecret || disablingAutoWebhook,
          clearSecret: disablingAutoWebhook,
          clearDelivery: manualSecretRotated,
        });
      }
    );
    await gatewayFor(github.db).run(gitHubWatchPollingWrite, {
      spaceId: watchedRepo.spaceId,
      pollingEnabled: watchedRepo.pollingEnabled,
      wasPolling: existingForValidation?.pollingEnabled ?? false,
    });
    if (watchedRepo.pollingEnabled) {
      if (github.getPollIntervalMs() > 0) {
        await github.enablePollingCapability(context);
        github.ensurePollingActive();
      }
    } else {
      await github.disablePollingCapabilityIfUnused(context);
      await github.stopIdlePollingOnReader();
    }
    context.onSourceConfigChanged({
      source: github.sourceId,
      spaceId: watchedRepo.spaceId,
      kind: 'watched_repo_changed',
      tables: gitHubChangedTables(watchedRepo.spaceId),
    });
    return {
      watchedRepo: sanitizeWatchedRepo(watchedRepo),
      webhookUrl: '/webhook/github/space',
    };
  });

  hub.onRequest('space.github.autoConfigureWebhook', async (data) => {
    await assertRpcConfigEnabled(context, github.sourceId);
    await assertWebhookCapabilityEnabled(context, github.sourceId);
    const params = data as {
      spaceId?: string;
      owner?: string;
      repo?: string;
    };
    if (!params.spaceId || !params.owner || !params.repo) {
      throw new Error('spaceId, owner and repo are required');
    }
    const watchedRepo = await webhooks.autoConfigureWebhook({
      spaceId: params.spaceId,
      owner: params.owner,
      repo: params.repo,
    });
    context.onSourceConfigChanged({
      source: github.sourceId,
      spaceId: watchedRepo.spaceId,
      kind: 'watched_repo_changed',
      tables: gitHubChangedTables(watchedRepo.spaceId),
    });
    return {
      watchedRepo: sanitizeWatchedRepo(watchedRepo),
      webhookUrl: watchedRepo.webhookUrl,
    };
  });

  hub.onRequest('space.github.checkWebhook', async (data) => {
    await assertRpcConfigEnabled(context, github.sourceId);
    await assertWebhookCapabilityEnabled(context, github.sourceId);
    const params = data as { spaceId?: string; owner?: string; repo?: string };
    if (!params.spaceId || !params.owner || !params.repo) {
      throw new Error('spaceId, owner and repo are required');
    }
    const watchedRepo = await webhooks.checkWebhook(params.spaceId, params.owner, params.repo);
    return { watchedRepo: sanitizeWatchedRepo(watchedRepo) };
  });

  hub.onRequest('space.github.listWatchedRepos', async (data) => {
    await assertRpcConfigEnabled(context, github.sourceId);
    const params = data as { spaceId?: string };
    if (!params.spaceId) throw new Error('spaceId is required');
    return {
      repositories: github.repo
        .listWatchedRepos(params.spaceId)
        .map((repo) => sanitizeWatchedRepo(repo)),
    };
  });

  hub.onRequest('space.github.unwatchRepo', async (data) => {
    await assertRpcConfigEnabled(context, github.sourceId);
    const params = data as { spaceId?: string; owner?: string; repo?: string };
    if (!params.spaceId || !params.owner || !params.repo) {
      throw new Error('spaceId, owner and repo are required');
    }
    const { spaceId, owner, repo } = params;
    const removed = await webhooks.runExclusiveWebhookConfig(owner, repo, async () => {
      const current = github.repo.getWatchedRepo(spaceId, owner, repo);
      if (current?.webhookRemoteId && current.webhookAutoRegistered) {
        await webhooks.deleteRemoteWebhookIfUnshared(current);
      }
      return github.repo.removeWatchedRepo(spaceId, owner, repo);
    });
    await github.disablePollingCapabilityIfUnused(context);
    await github.stopIdlePollingOnReader();
    context.onSourceConfigChanged({
      source: github.sourceId,
      spaceId: params.spaceId,
      kind: 'watched_repo_removed',
      tables: gitHubChangedTables(params.spaceId),
    });
    return { removed };
  });

  hub.onRequest('space.github.listConfig', async (data) => {
    await assertRpcConfigEnabled(context, github.sourceId);
    const params = data as { spaceId?: string };
    if (!params.spaceId) throw new Error('spaceId is required');
    return sourceConfig(github, params.spaceId);
  });

  hub.onRequest('space.github.pollOnce', async (data) => {
    await assertRpcConfigEnabled(context, github.sourceId);
    const global = await context.config.getGlobalConfig(github.sourceId);
    if (global.capabilities.polling === false) {
      throw new Error('GitHub polling capability is disabled');
    }
    if (github.getPollIntervalMs() <= 0) {
      throw new Error('GitHub polling is disabled (interval is 0)');
    }
    const params = (data ?? {}) as { spaceId?: string };
    const count = await github.runExclusivePoll(() =>
      github.pollEnabledScopes(undefined, params.spaceId || undefined)
    );
    if (Date.now() < github.rateLimitedUntil) {
      return { count, skipped: 'rate-limited' as const, retryAt: github.rateLimitedUntil };
    }
    const polledRepos = github.repo.listPollingRepos(params.spaceId);
    const errorCount = polledRepos.filter(
      (r) => r.pollCursor?.lastPollError || r.pollCursor?.lastPartialPollError
    ).length;
    return errorCount > 0 ? { count, errors: errorCount } : { count };
  });

  hub.onRequest('space.github.setToken', async (data) => {
    await assertRpcConfigEnabled(context, github.sourceId);
    if (!github.credentialStore) {
      throw new Error('Credential store is not available for GitHub tokens');
    }
    const params = data as { token?: string };
    const token = params.token?.trim();
    if (!token) throw new Error('token is required');
    validateGitHubTokenFormat(token);
    const fingerprintBefore = credentialFingerprint(await github.resolveToken());
    await github.credentialStore.set(GITHUB_CREDENTIAL_SERVICE, GITHUB_CREDENTIAL_ACCOUNT, token);
    if (fingerprintBefore !== credentialFingerprint(token)) {
      github.resetRateLimitObservation();
    }
    log.info('GitHub token updated', { source: 'keychain' });
    return { success: true };
  });

  hub.onRequest('space.github.getTokenStatus', async () => {
    await assertRpcConfigEnabled(context, github.sourceId);
    return await github.resolveTokenStatus(true);
  });

  hub.onRequest('space.github.health', async (data) => {
    await assertRpcConfigEnabled(context, github.sourceId);
    const params = data as { spaceId?: string; lightweight?: boolean };
    if (!params.spaceId) throw new Error('spaceId is required');
    return await buildGitHubHealthSnapshot(github, params.spaceId, {
      lightweight: params.lightweight === true,
    });
  });

  hub.onRequest('space.github.clearToken', async () => {
    await assertRpcConfigEnabled(context, github.sourceId);
    if (!github.credentialStore) {
      throw new Error('Credential store is not available for GitHub tokens');
    }
    const fingerprintBefore = credentialFingerprint(await github.resolveToken());
    await github.credentialStore.delete(GITHUB_CREDENTIAL_SERVICE, GITHUB_CREDENTIAL_ACCOUNT);
    const fingerprintAfter = credentialFingerprint(await github.resolveToken());
    if (fingerprintBefore !== fingerprintAfter) {
      github.resetRateLimitObservation();
    }
    log.info('GitHub token removed from credential store');
    return {
      success: true,
      autoRegisteredHookCount: await gatewayFor(github.db).run(gitHubHookCountRead, {}),
    };
  });

  hub.onRequest('space.github.setPollingEnabled', async (data) => {
    await assertRpcConfigEnabled(context, github.sourceId);
    const params = data as { spaceId?: string; enabled?: boolean };
    if (!params.spaceId || typeof params.enabled !== 'boolean') {
      throw new Error('spaceId and enabled are required');
    }
    if (params.enabled) {
      assertPollingIntervalEnabled(github);
    }
    await gatewayFor(github.db).run(gitHubPollingWrites, {
      spaceId: params.spaceId,
      enabled: params.enabled,
    });
    if (params.enabled) {
      await github.enablePollingCapability(context);
      github.ensurePollingActive();
    } else {
      await github.disablePollingCapabilityIfUnused(context);
      await github.stopIdlePollingOnReader();
    }
    context.onSourceConfigChanged({
      source: github.sourceId,
      spaceId: params.spaceId,
      kind: 'watched_repo_changed',
      tables: gitHubChangedTables(params.spaceId),
    });
    return { spaceId: params.spaceId, pollingEnabled: params.enabled };
  });

  hub.onRequest('space.github.setFilterCurrentUser', async (data) => {
    await assertRpcConfigEnabled(context, github.sourceId);
    const params = data as { spaceId?: string; enabled?: boolean };
    if (!params.spaceId || typeof params.enabled !== 'boolean') {
      throw new Error('spaceId and enabled are required');
    }
    await gatewayFor(github.db).call(
      gitHubFilterWrites,
      'persist',
      params.spaceId,
      params.enabled,
      Date.now()
    );
    context.onSourceConfigChanged({
      source: github.sourceId,
      spaceId: params.spaceId,
      kind: 'watched_repo_changed',
      tables: gitHubChangedTables(params.spaceId),
    });
    return { spaceId: params.spaceId, filterCurrentUser: params.enabled };
  });
}

function assertPollingIntervalEnabled(github: GitHubEventExtension): void {
  if (github.getPollIntervalMs() <= 0) {
    throw new Error(
      'GitHub polling is disabled globally. Set GitHub polling interval above 0 in Connections & Services > Advanced to enable polling.'
    );
  }
}

function sourceConfig(github: GitHubEventExtension, spaceId: string) {
  return {
    spaceId,
    source: github.sourceId,
    enabled: github.repo.isScopeEnabled(spaceId),
    settings: {
      pollingIntent: github.repo.getPollingIntent(spaceId),
      filterCurrentUser: github.repo.getFilterCurrentUser(spaceId),
      watchedRepos: github.repo.listWatchedRepos(spaceId).map(projectGitHubWatchedRepo),
    },
  };
}

function sanitizeWatchedRepo(repo: GitHubWatchedRepo): Omit<GitHubWatchedRepo, 'webhookSecret'> & {
  webhookSecret: 'configured' | null;
} {
  return {
    ...repo,
    webhookSecret: repo.webhookSecret ? 'configured' : null,
  };
}

async function assertRpcConfigEnabled(
  context: ExternalEventExtensionContext,
  sourceId: string
): Promise<void> {
  const global = await context.config.getGlobalConfig(sourceId);
  if (!global.globallyEnabled || !global.capabilities.rpcConfig) {
    throw new Error('GitHub RPC configuration capability is disabled');
  }
}

async function assertWebhookCapabilityEnabled(
  context: ExternalEventExtensionContext,
  sourceId: string
): Promise<void> {
  const global = await context.config.getGlobalConfig(sourceId);
  if (!global.globallyEnabled || global.capabilities.webhooks === false) {
    throw new Error('GitHub webhook capability is disabled');
  }
}

function validateGitHubTokenFormat(token: string): void {
  if (token.length < GITHUB_TOKEN_MIN_LENGTH) {
    throw new Error(`GitHub token is too short (minimum ${GITHUB_TOKEN_MIN_LENGTH} characters)`);
  }
  const matchesPrefix = GITHUB_TOKEN_PREFIXES.some((prefix) => token.startsWith(prefix));
  if (!matchesPrefix) {
    throw new Error(`GitHub token must start with one of: ${GITHUB_TOKEN_PREFIXES.join(', ')}`);
  }
}
