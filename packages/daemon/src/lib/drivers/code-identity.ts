import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { readGit } from '../read-git.ts';
import type { Place, PlaceGroup } from './types.ts';

type CodeIdentity = Pick<Place, 'codeIdentity' | 'remotes' | 'repoName'>;

export function repoNameFromRemote(remote: string | undefined): string | null {
  const name = remote
    ?.trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/, '')
    .split(/[/:]/)
    .at(-1);
  return name || null;
}

export function repoNameFromCommonDir(commonDir: string): string | null {
  const root = basename(commonDir) === '.git' ? dirname(commonDir) : commonDir;
  return basename(root).replace(/\.git$/, '') || null;
}

function remoteUrls(listed: string): string[] {
  const remotes = [...listed.matchAll(/^(\S+)\t(.*) \((?:fetch|push)\)/gm)];
  return [
    ...new Set(
      remotes
        .sort((a, b) => Number(b[1] === 'origin') - Number(a[1] === 'origin'))
        .flatMap(([, , url]) => url || [])
    ),
  ];
}

export async function readCodeIdentity(folder: string): Promise<CodeIdentity> {
  try {
    const shallow = await readGit(folder, ['rev-parse', '--is-shallow-repository']);
    const remotes = remoteUrls(await readGit(folder, ['remote', '-v']));
    const commonDir = (
      await readGit(folder, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    ).trim();
    const repoName = repoNameFromRemote(remotes[0]) ?? repoNameFromCommonDir(commonDir);
    const named = repoName ? { repoName } : {};
    if (shallow.trim() !== 'false') return remotes.length ? { remotes, ...named } : named;
    const roots = (
      await readGit(folder, ['--no-replace-objects', 'rev-list', '--max-parents=0', 'HEAD']).catch(
        () => ''
      )
    )
      .trim()
      .split(/\s+/)
      .filter((root) => /^[a-f0-9]{40,64}$/.test(root))
      .sort();
    if (!roots.length) return remotes.length ? { remotes, ...named } : {};
    return { codeIdentity: `git:${roots.join(':')}`, remotes, ...named };
  } catch {
    return {};
  }
}

export async function findMainCheckout(folder: string): Promise<string> {
  if (!(await stat(folder).catch(() => null))) return folder;
  for (let at = folder; ; at = dirname(at)) {
    const link = join(at, '.git');
    const found = await stat(link).catch(() => null);
    if (found?.isDirectory()) return at;
    if (found) {
      const pointer = (await readFile(link, 'utf8').catch(() => '')).match(
        /^gitdir:\s*(.+)$/m
      )?.[1];
      const admin = pointer && resolve(at, pointer.trim());
      const common = admin && (await readFile(join(admin, 'commondir'), 'utf8').catch(() => null));
      const shared = common && resolve(admin, common.trim());
      if (!shared || basename(shared) !== '.git') return at;
      const config = await readFile(join(shared, 'config'), 'utf8').catch(() => '');
      return /^\s*bare\s*=\s*true\b/im.test(config) ? at : dirname(shared);
    }
    if (at === dirname(at)) return folder;
  }
}

export function createCodeIdentityReader(read = readCodeIdentity, now = Date.now) {
  const cache = new Map<string, { until: number; value: Promise<CodeIdentity> }>();
  return async (folder: string, refresh = false) => {
    const checkout = await findMainCheckout(folder);
    const known = cache.get(checkout);
    if (!refresh && known && known.until > now()) return known.value;
    const value = read(checkout);
    cache.set(checkout, { until: now() + 60_000, value });
    if (cache.size > 1024) cache.delete(cache.keys().next().value!);
    return value;
  };
}

export const readWorkspaceIdentity = createCodeIdentityReader();

export async function identifyWorkspaces(
  groups: readonly PlaceGroup[],
  read: (folder: string) => Promise<CodeIdentity> = readWorkspaceIdentity
): Promise<PlaceGroup[]> {
  const identities = new Map<string, CodeIdentity>();
  const folders = [
    ...new Set(
      groups.flatMap((group) =>
        [...(group.workspaces ?? [group.place]), ...group.work.map((work) => work.place)].flatMap(
          (place) => place.folder ?? []
        )
      )
    ),
  ];
  for (let offset = 0; offset < folders.length; offset += 8) {
    await Promise.all(
      folders.slice(offset, offset + 8).map(async (folder) => {
        identities.set(folder, await read(folder));
      })
    );
  }
  const identify = (place: Place): Place => ({
    ...place,
    ...(place.folder ? identities.get(place.folder) : {}),
  });
  return groups.map((group) => ({
    ...group,
    place: identify(group.place),
    workspaces: (group.workspaces ?? [group.place])
      .concat(group.work.map((work) => work.place))
      .map(identify),
    work: group.work.map((work) => ({ ...work, place: identify(work.place) })),
  }));
}
