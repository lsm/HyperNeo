import { loginOf, type NeoLineRanking } from './rank.ts';
import { sizeEffort, type Task, taskSize } from './size.ts';

type StartTarget = {
  verb: string;
  adapter?: string;
  provider?: string;
  model?: string;
  effort?: string;
  place?: { daemon?: string };
};
export type RoutingDraft = Task & {
  named?: Record<string, unknown> | null;
  title?: string;
  instruction?: string | null;
  doneWhen?: string;
};

export function dispatchLogin(
  ref: { adapter: string; daemon?: string } | null | undefined,
  provider: string | null | undefined
): string | null {
  if (!ref) return null;
  const line = { harness: ref.adapter, daemon: ref.daemon, provider: provider ?? '', model: '' };
  const login = loginOf(line);
  return login ? login : null;
}

export function routingRecord(
  draft: RoutingDraft,
  target: StartTarget | null | undefined,
  ranking: NeoLineRanking | null
) {
  if (target?.verb !== 'start' || !target.adapter) return null;
  const kind = typeof draft.named?.workKind === 'string' ? draft.named.workKind : 'general';
  const { size, rule } = taskSize(kind, draft.estimate, draft);
  const daemon = target.place?.daemon ?? null;
  const line = {
    harness: target.adapter,
    provider: target.provider ?? null,
    model: target.model ?? null,
    effort: target.effort ?? null,
    daemon,
  };
  const login = dispatchLogin(
    { adapter: target.adapter, daemon: daemon ?? undefined },
    line.provider
  );
  const first = ranking?.ranked[0];
  const rankedFirst = first
    ? {
        harness: first.line.harness ?? 'hyperneo',
        provider: first.line.provider,
        daemon: first.line.daemon ?? null,
        login: loginOf(first.line),
        reason: first.reason ?? null,
      }
    : null;
  return {
    size,
    rule,
    line,
    login,
    table: { effort: sizeEffort(size) },
    rankedFirst,
    admitted: rankedFirst && login ? login === rankedFirst.login : null,
  };
}
