import type { WorkChatMatch } from '../../storage/work-chat-search.ts';
import type { Place, PlaceGroup, WorkSummary } from './types.ts';

export function placeKey(place: Place): string {
  const where = place.folder ?? (place.spaceId ? `space:${place.spaceId}` : `chats`);
  return `${place.daemon ?? place.machine}\u0000${where}`;
}

function joinGroups(groups: readonly PlaceGroup[]): PlaceGroup {
  if (groups.length === 1) return groups[0];
  return {
    place: groups[0].place,
    workspaces: groups.flatMap((group) => group.workspaces ?? [group.place]),
    lastActivityAt: groups.reduce((at, group) => Math.max(at, group.lastActivityAt), -Infinity),
    openCount: groups.reduce((count, group) => count + group.openCount, 0),
    archivedCount: groups.reduce((count, group) => count + group.archivedCount, 0),
    adapters: [...new Set(groups.flatMap((group) => group.adapters))].sort(),
    work: groups.flatMap((group) => group.work),
  };
}

function bestScore(group: PlaceGroup): number {
  return Math.max(-1, ...group.work.map((work) => work.score ?? -1));
}

function projectKeys(place: Place): string[] {
  if (place.toolProject) return [`tool:${place.daemon ?? place.machine}:${place.toolProject.id}`];
  if (place.codeIdentity) return [place.codeIdentity];
  return place.remotes?.length ? [`remote:${place.remotes[0]}`] : [];
}

function workspaceLocations(places: readonly Place[]): Place[] {
  const locations = new Map<string, Place>();
  for (const place of places) {
    locations.set(placeKey(place), {
      ...locations.get(placeKey(place)),
      ...Object.fromEntries(Object.entries(place).filter(([, value]) => value !== undefined)),
    } as Place);
  }
  return [...locations.values()];
}

export function mergePlaceGroups(
  groups: readonly PlaceGroup[],
  limit: number,
  identityKeys: (place: Place) => string[] = projectKeys
): PlaceGroup[] {
  const byPlace = new Map<string, PlaceGroup[]>();
  const aliases = new Map<string, string>();
  for (const group of groups) {
    const keys = (group.workspaces ?? [group.place]).flatMap((place) => [
      `folder:${placeKey(place)}`,
      ...identityKeys(place),
    ]);
    const matches = new Set(keys.flatMap((key) => aliases.get(key) ?? []));
    const [key = keys[0], ...others] = matches;
    let joined = byPlace.get(key) ?? [];
    byPlace.delete(key);
    for (const other of others) {
      joined = [...(byPlace.get(other) ?? []), ...joined];
      byPlace.delete(other);
    }
    if (others.length)
      for (const [alias, target] of aliases) if (matches.has(target)) aliases.set(alias, key);
    for (const alias of keys) aliases.set(alias, key);
    joined.push(group);
    byPlace.set(key, joined);
  }
  return [...byPlace.values()]
    .map(joinGroups)
    .map((group) => ({
      ...group,
      projectId:
        (group.workspaces ?? [group.place]).flatMap(identityKeys).sort()[0] ??
        `folder:${placeKey(group.place)}`,
      workspaces: workspaceLocations(group.workspaces ?? [group.place]),
      work: [...group.work].sort(
        (a, b) => (b.score ?? -1) - (a.score ?? -1) || b.lastActivityAt - a.lastActivityAt
      ),
    }))
    .sort(
      (a, b) =>
        bestScore(b) - bestScore(a) ||
        Number(b.openCount > 0 && b.work.length > 0) -
          Number(a.openCount > 0 && a.work.length > 0) ||
        b.lastActivityAt - a.lastActivityAt
    )
    .slice(0, limit);
}

export function stampDaemon(groups: readonly PlaceGroup[], daemon: string): PlaceGroup[] {
  return groups.map((group) => ({
    ...group,
    place: { ...group.place, daemon },
    ...(group.workspaces
      ? { workspaces: group.workspaces.map((place) => ({ ...place, daemon })) }
      : {}),
    work: group.work.map((work) => stampWork(work, daemon)),
  }));
}

export function stampWork<Work extends WorkSummary>(work: Work, daemon: string): Work {
  return { ...work, ref: { ...work.ref, daemon }, place: { ...work.place, daemon } };
}

export function withChatEvidence(work: WorkSummary, chat: WorkChatMatch | undefined): WorkSummary {
  if (!chat) return work;
  return {
    ...work,
    score: chat.score,
    hits: chat.hits,
    lastHitAt: chat.lastHitAt,
    snippets: chat.snippets.map((snippet) => ({
      match: snippet.match,
      at: snippet.at,
      role: snippet.role,
      text: snippet.text,
      ...(snippet.sessionId
        ? { handle: { sessionId: snippet.sessionId, messageId: snippet.messageId } }
        : {}),
    })),
  };
}
