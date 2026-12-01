import type { NeoDesktopApp } from '@hyperneo/shared/types/neo-ask';
import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';

const run = promisify(execFile);
const BUNDLE_ID = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

export const DesktopAppsSchema = z.array(z.string().regex(BUNDLE_ID)).min(1).max(5);

export type DesktopAppName = (bundleId: string) => Promise<string | null>;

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

export async function resolveDesktopApps(
  bundleIds: readonly string[],
  name: DesktopAppName = macDesktopAppName
): Promise<{ value: NeoDesktopApp[] } | { missing: string }> {
  const apps: NeoDesktopApp[] = [];
  for (const bundleId of new Set(bundleIds)) {
    const found = await name(bundleId);
    if (!found) return { missing: bundleId };
    apps.push({ bundleId, name: found });
  }
  return { value: apps };
}

const BROWSERS = new Set([
  'com.apple.safari',
  'com.google.chrome',
  'com.google.chrome.canary',
  'org.mozilla.firefox',
  'org.mozilla.firefoxdeveloperedition',
  'company.thebrowser.browser',
  'com.microsoft.edgemac',
  'com.brave.browser',
  'com.vivaldi.vivaldi',
  'com.operasoftware.opera',
]);
const BROWSER_HELPERS: NeoDesktopApp[] = [
  { bundleId: 'com.1password.1password', name: '1Password' },
];

const browserHelpers = (apps: readonly string[]) =>
  apps.some((app) => BROWSERS.has(app.toLowerCase()))
    ? BROWSER_HELPERS.filter((helper) => !apps.some((app) => app.toLowerCase() === helper.bundleId))
    : [];

export const withBrowserHelpers = (apps: readonly string[]): string[] => [
  ...apps,
  ...browserHelpers(apps).map((helper) => helper.bundleId),
];

export const desktopAppsLine = (apps: readonly NeoDesktopApp[]) =>
  `🖥 ${[...apps, ...browserHelpers(apps.map((app) => app.bundleId))].map((app) => app.name).join(', ')}. The worker and its model will see everything these apps show, on every page.`;
