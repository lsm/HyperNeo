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

export function presentStagedVideos<T extends Ask>(ask: T, videos: readonly StagedVideoFact[]): T {
  if (!videos.length || !Array.isArray(ask.content)) return ask;
  const remaining = videos.map((video) => ({
    video,
    current: stagedVideoText(video.sourcePath, video.artifactId),
    legacy: stagedVideoText(video.sourcePath),
  }));
  const ordered: StagedVideoFact[] = [];
  const content = ask.content.filter((block: Block) => {
    if (block.type !== 'text' || !block.text) return true;
    const index = remaining.findIndex(
      ({ current, legacy }) => block.text === current || block.text === legacy
    );
    if (index < 0) return true;
    const [match] = remaining.splice(index, 1);
    ordered.push(match.video);
    return false;
  });
  return {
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
}

export function stagedVideoProjection(
  database: Database,
  ledger: NeoConversationAskRepository,
  page: readonly Ask[] = []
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

  return <T extends Ask>(ask: T): T => {
    if (
      !Array.isArray(ask.content) ||
      !ask.content.some(
        (block: Block) => block.type === 'text' && block.text && hasStagedVideoPrefix(block.text)
      )
    )
      return ask;
    const requestId = originalRequest(ask);
    if (!requestId) return ask;
    const rows = artifacts.list(
      { kind: 'message', id: requestId },
      undefined,
      Number.MAX_SAFE_INTEGER
    );
    return presentStagedVideos(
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
