import type { DbOp } from '../../storage/db-gateway/db-op.ts';
import type { Database } from '../../storage/sqlite-compat.ts';
import { NeoRepository } from '../../storage/repositories/neo-repository.ts';
import { sep } from 'node:path';
import type { Place, PlaceGroup } from '../drivers/types.ts';
import type { NeoProjectFacts } from './project-cleanup.ts';

export interface NeoWorkspaceProject {
  aliases: string[];
  identityAliases: readonly string[];
  title: string;
  create: boolean;
}

export interface NeoProjectIdentityPolicy {
  readonly backfill: DbOp<null, boolean>;
  facts(projects: readonly NeoProjectFacts[]): NeoProjectFacts[];
  mirroredAliases(places: readonly PlaceGroup[], plumbing: (place: Place) => boolean): Set<string>;
}

export function neoIdentityOwner(
  held: string | null,
  carriers: readonly string[],
  tool: (projectId: string) => boolean
): string | null {
  const standalone = [held ?? [], ...carriers].flat().find((id) => !tool(id));
  return standalone ?? held ?? carriers[0] ?? null;
}

export function neoProjectFolders(
  aliases: readonly string[]
): { machine: string; folder: string }[] {
  return aliases.flatMap((alias) => {
    const at = alias.indexOf('\u0000');
    return alias.startsWith('folder:') && at > 0
      ? [{ machine: alias.slice('folder:'.length, at), folder: alias.slice(at + 1) }]
      : [];
  });
}

export function neoRepositoryIdentity(remote: string | undefined): string | null {
  const path = remote
    ?.trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?/i, '')
    .replace(/^[^@/:]+@([^:/]+):/, '$1/')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .toLowerCase();
  return path && /^[^/\s]+\/[^\s]+$/.test(path) ? `repository:${path}` : null;
}

export function isNeoPlumbingFolder(
  place: Pick<Place, 'folder' | 'machine' | 'daemon'>,
  local: {
    machine: string;
    neoFolder: string;
    isTemp(path: string): boolean;
    exists(path: string): boolean;
  }
): boolean {
  const folder = place.folder;
  if (!folder) return false;
  const here = !place.daemon && place.machine === local.machine;
  return (
    folder === local.neoFolder ||
    folder.startsWith(`${local.neoFolder}${sep}`) ||
    /[/\\]Neo[/\\]\.coordinators([/\\]|$)/.test(folder) ||
    local.isTemp(folder) ||
    (here && !local.exists(folder))
  );
}

export interface NeoWorkspaceChanges {
  created: { id: string; title: string }[];
  owners: (readonly [alias: string, projectId: string])[];
}

export const neoWorkspaceOwner = (db: Database) => {
  const read = db.prepare('SELECT project_id FROM neo_project_workspaces WHERE alias = ?');
  return (alias: string) => (read.get(alias) as { project_id: string } | null)?.project_id ?? null;
};

export function planNeoWorkspaceChanges(
  projects: readonly NeoWorkspaceProject[],
  held: (alias: string) => string | null
): NeoWorkspaceChanges {
  const created: NeoWorkspaceChanges['created'] = [];
  const planned = new Map<string, string>();
  const owner = (alias: string) => planned.get(alias) ?? held(alias);
  for (const project of projects) {
    const known = project.identityAliases.map(owner).find((id) => id !== null);
    if (!known && !project.create) continue;
    const id = known ?? `project:${crypto.randomUUID()}`;
    if (!known) created.push({ id, title: project.title });
    for (const alias of project.aliases)
      if (/^(folder|work):/.test(alias) || owner(alias) === null) planned.set(alias, id);
  }
  return { created, owners: [...planned].filter(([alias, id]) => held(alias) !== id) };
}

export function persistNeoWorkspaceProjects(
  db: Database,
  { created, owners }: NeoWorkspaceChanges
): boolean {
  const repo = new NeoRepository(db);
  for (const { id, title } of created)
    repo.saveProject({ id, title, summary: `Project: ${title}`, context: '' }, 0);
  const own = db.prepare(
    `INSERT INTO neo_project_workspaces (alias, project_id) VALUES (?, ?)
      ON CONFLICT(alias) DO UPDATE SET project_id = excluded.project_id`
  );
  for (const [alias, id] of owners) own.run(alias, id);
  return created.length > 0;
}
