import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import type { NeoDesktopApp, NeoDesktopSiteSubject } from '@hyperneo/shared/types/neo-ask';
import { isBrowserBundle, withBrowserHelpers } from '@hyperneo/shared/types/neo-desktop-apps';
import { z } from 'zod';
import { getDataDir } from '../data-dir.ts';
import { WINDOWS_DESKTOP_OFFLINE } from './host-transport.ts';
import { ask } from './target-broker.ts';

const run = promisify(execFile);
const BUNDLE_ID = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

export const DesktopAppsSchema = z.array(z.string().regex(BUNDLE_ID)).min(1).max(5);

export const HttpsOrigin = z
  .url({ protocol: /^https$/ })
  .refine((site) => URL.parse(site)?.origin === site);

export const DesktopSitesSchema = z.array(HttpsOrigin).min(1).max(10);

const disconnected = `desktop_app_not_connected: ${WINDOWS_DESKTOP_OFFLINE}` as const;
type DesktopLookupFailure = { reason: 'desktop_busy' | 'guards_unavailable' | typeof disconnected };
export type DesktopAppName = (bundleId: string) => Promise<string | null | DesktopLookupFailure>;

const LAUNCH_SERVICES = `function run(argv) {
  ObjC.import('AppKit');
  const url = $.NSWorkspace.sharedWorkspace.URLForApplicationWithBundleIdentifier(argv[0]);
  return url.isNil() ? '' : url.path.js;
}`;

export const macDesktopAppName: DesktopAppName = async (bundleId) => {
  if (process.platform !== 'darwin' || !BUNDLE_ID.test(bundleId)) return null;
  const found = await run('osascript', ['-l', 'JavaScript', '-e', LAUNCH_SERVICES, bundleId], {
    timeout: 5000,
  }).catch(() => null);
  const path = found?.stdout.trim() ?? '';
  return path.endsWith('.app') ? basename(path, '.app') : null;
};

const windowsDesktopAppName: DesktopAppName = async (bundleId) => {
  const pid = /^windows\.(\d+)\.\d+$/.exec(bundleId)?.[1];
  if (!pid) return null;
  const line = await ask(
    getDataDir(),
    {
      action: 'resolve',
      tool: 'list_windows',
      arguments: { pid: Number(pid) },
    },
    2000
  );
  if (line === null) return { reason: disconnected };
  try {
    const reply = JSON.parse(line);
    if (reply?.ok === false && reply.error === 'desktop_busy') return { reason: 'desktop_busy' };
    if (reply?.ok !== true) return { reason: 'guards_unavailable' };
    if (reply.result?.reason === 'target_unverified') return null;
    const app = reply.result?.value;
    if (typeof app?.bundle_id !== 'string' || typeof app.name !== 'string' || !app.name)
      return { reason: 'guards_unavailable' };
    return app.bundle_id === bundleId ? app.name : null;
  } catch {
    return { reason: 'guards_unavailable' };
  }
};

export async function resolveDesktopApps(
  bundleIds: readonly string[],
  name: DesktopAppName = process.platform === 'win32' ? windowsDesktopAppName : macDesktopAppName
): Promise<{ value: NeoDesktopApp[] } | { missing: string } | DesktopLookupFailure> {
  const apps: NeoDesktopApp[] = [];
  for (const bundleId of new Set(bundleIds)) {
    const found = await name(bundleId);
    if (!found) return { missing: bundleId };
    if (typeof found !== 'string') return found;
    apps.push({ bundleId, name: found });
  }
  return { value: apps };
}

export function withDesktopSites(
  apps: readonly NeoDesktopApp[],
  sites: readonly string[] | undefined
): { value: NeoDesktopApp[] } | { reason: string } {
  if (!sites) return { value: [...apps] };
  if (!apps.some((app) => isBrowserBundle(app.bundleId)))
    return { reason: 'desktop_sites_need_browser: list a browser in desktopApps.' };
  const list = [...new Set(sites)];
  return {
    value: apps.map((app) => (isBrowserBundle(app.bundleId) ? { ...app, sites: list } : app)),
  };
}

export const DesktopInputsSchema = z.enum(['task', 'step']);

export type DesktopInputs = z.infer<typeof DesktopInputsSchema>;

export const withDesktopInputs = (
  apps: readonly NeoDesktopApp[],
  inputs: DesktopInputs | undefined
): NeoDesktopApp[] =>
  inputs === 'task' ? apps.map((app) => ({ ...app, inputs: 'task' })) : [...apps];

export function desktopTaskGrant(
  apps: readonly NeoDesktopApp[]
): Record<string, string[]> | undefined {
  const task = apps.filter((app) => app.inputs === 'task');
  if (!task.length) return undefined;
  return Object.fromEntries(
    task
      .filter((app) => isBrowserBundle(app.bundleId))
      .map((app) => [app.bundleId, app.sites ?? []])
  );
}

export const NEO_DESKTOP_SITE = 'desktop-site';
export const SITE_LISTED = 'site_listed: the matter already lists this site.';
export const SITE_WITH_ACTION =
  'site_with_action: send the action and the site as separate reports.';

export const DesktopSiteRequest = z.strictObject({
  app: z.string().regex(BUNDLE_ID),
  site: HttpsOrigin,
});

export function withAddedSite(
  apps: readonly NeoDesktopApp[],
  { app, site }: NeoDesktopSiteSubject,
  own: readonly NeoDesktopApp[] = []
): { value: NeoDesktopApp[] } | { reason: string } {
  const find = (list: readonly NeoDesktopApp[]) =>
    list.find(
      ({ bundleId }) => bundleId.toLowerCase() === app.toLowerCase() && isBrowserBundle(bundleId)
    );
  const listed = find(apps);
  const browser = listed ?? find(own);
  if (!browser) return { reason: 'site_needs_browser: the matter does not list this browser.' };
  if (browser.sites?.includes(site)) return { reason: SITE_LISTED };
  if (!listed)
    return { value: [...apps, { bundleId: browser.bundleId, name: browser.name, sites: [site] }] };
  return {
    value: apps.map((entry) =>
      entry === listed ? { ...entry, sites: [...(entry.sites ?? []), site] } : entry
    ),
  };
}

const scopeKey = (apps: readonly NeoDesktopApp[] = []) =>
  apps
    .map(({ bundleId, sites = [] }) => [bundleId, ...[...sites].sort()].join(' '))
    .sort()
    .join('\n');

export const sameDesktopScope = (
  left: readonly NeoDesktopApp[] | undefined,
  right: readonly NeoDesktopApp[] | undefined
) => scopeKey(left) === scopeKey(right);

export const desktopAppNames = (apps: readonly NeoDesktopApp[]) =>
  withBrowserHelpers(apps)
    .map((app) => (app.sites?.length ? `${app.name} (${app.sites.join(', ')})` : app.name))
    .join(', ');
