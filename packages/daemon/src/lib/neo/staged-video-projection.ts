import type {
  NeoConversationAsk,
  NeoConversationAskPageItem,
} from '@hyperneo/shared/types/neo-conversation-ask';
import { ArtifactFileReadRepository } from '../../storage/repositories/artifact-file-read-repository.ts';
import type { NeoConversationAskRepository } from '../../storage/repositories/neo-conversation-ask-repository.ts';
import type { Database } from '../../storage/sqlite-compat.ts';
import { hasStagedVideoPrefix, stagedVideoText } from './staged-video-text.ts';

type Ask = NeoConversationAsk | NeoConversationAskPageItem;
type Block = { type: string; text?: string };
export type StagedVideoFact = {
  artifactId: string;
  sourcePath: string;
  snapshot: string;
  displayName: string;
};

export function splitStagedVideos<T extends Ask>(
  ask: T,
  videos: readonly StagedVideoFact[]
): { ask: T; at: number[]; from: number[] } {
  if (!videos.length || !Array.isArray(ask.content)) return { ask, at: [], from: [] };
  const remaining = videos.map((video) => ({
    video,
    current: stagedVideoText(video.sourcePath, video.artifactId),
    legacy: stagedVideoText(video.sourcePath),
  }));
  const ordered: StagedVideoFact[] = [];
  const at: number[] = [];
  const from: number[] = [];
  let kept = 0;
  const content = ask.content.filter((block: Block, position: number) => {
    if (block.type !== 'text' || !block.text) {
      kept += 1;
      from.push(position);
      return true;
    }
    const index = remaining.findIndex(
      ({ current, legacy }) => block.text === current || block.text === legacy
    );
    if (index < 0) {
      kept += 1;
      from.push(position);
      return true;
    }
    const [match] = remaining.splice(index, 1);
    ordered.push(match.video);
    at.push(kept);
    return false;
  });
  const split = {
    ...ask,
    content,
    videoAttachments: [...ordered, ...remaining.map(({ video }) => video)].map(
      ({ artifactId, snapshot, displayName }) => ({
        artifactId,
        snapshot,
        displayName,
        state: 'available' as const,
      })
    ),
  };
  return { ask: split, at, from };
}

export function presentStagedVideos<T extends Ask>(ask: T, videos: readonly StagedVideoFact[]): T {
  return splitStagedVideos(ask, videos).ask;
}

type Presenter<R> = (ask: Ask, videos: readonly StagedVideoFact[]) => R;

export function stagedVideoProjection(
  database: Database,
  ledger: NeoConversationAskRepository,
  page?: readonly Ask[]
): <T extends Ask>(ask: T) => T;
export function stagedVideoProjection<R>(
  database: Database,
  ledger: NeoConversationAskRepository,
  page: readonly Ask[],
  present: Presenter<R>
): (ask: Ask) => R;
export function stagedVideoProjection(
  database: Database,
  ledger: NeoConversationAskRepository,
  page: readonly Ask[] = [],
  present: Presenter<unknown> = presentStagedVideos
) {
  const artifacts = new ArtifactFileReadRepository(database);
  const inPage = new Map(page.map((ask) => [ask.requestId, ask]));
  const roots = new Map<string, string>();

  function originalRequest(ask: Ask) {
    const visited = new Set<string>();
    let current = ask;
    while (current.retryOf && !roots.has(current.requestId)) {
      if (visited.has(current.requestId)) return null;
      visited.add(current.requestId);
      const parent =
        inPage.get(current.retryOf) ?? ledger.find(ask.conversationId, current.retryOf);
      if (!parent) return null;
      current = parent;
    }
    const root = roots.get(current.requestId) ?? current.requestId;
    for (const id of visited) roots.set(id, root);
    return root;
  }

  return (ask: Ask) => {
    if (
      !Array.isArray(ask.content) ||
      !ask.content.some(
        (block: Block) => block.type === 'text' && block.text && hasStagedVideoPrefix(block.text)
      )
    )
      return present(ask, []);
    const requestId = originalRequest(ask);
    if (!requestId) return present(ask, []);
    const rows = artifacts.list(
      { kind: 'message', id: requestId },
      undefined,
      Number.MAX_SAFE_INTEGER
    );
    return present(
      ask,
      (rows ?? []).map((row) => ({
        artifactId: row.artifact_id,
        sourcePath: row.source_path,
        snapshot: row.sha256,
        displayName: JSON.parse(row.receipt).artifact.title as string,
      }))
    );
  };
}
