import type { ExternalEventExtensionContext, ExternalEventReads, Route } from '../types.ts';
import type { NormalizedGitHubEvent } from './github-normalizer.ts';
import type { GitHubEventExtensionRepository } from './github-repository.ts';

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
  isDeliveryEnabled(): Promise<boolean>;
  publishEvent(
    spaceId: string,
    event: NormalizedGitHubEvent,
    context: ExternalEventExtensionContext,
    tokenLoginSnapshot: string
  ): Promise<boolean>;
}

export interface GitHubWebhookPart {
  readonly routes: readonly Route[];
  start(): void;
  stop(): Promise<void>;
}

export type CreateGitHubWebhooks = (host: GitHubWebhookHost) => GitHubWebhookPart;
