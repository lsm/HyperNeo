import type { NeoDesktopApp } from './neo-ask.ts';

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

export const isBrowserBundle = (bundleId: string) => BROWSERS.has(bundleId.toLowerCase());

export const withBrowserHelpers = <App extends Pick<NeoDesktopApp, 'bundleId'>>(
  apps: readonly App[]
): (App | NeoDesktopApp)[] =>
  apps.some((app) => isBrowserBundle(app.bundleId))
    ? [
        ...apps,
        ...BROWSER_HELPERS.filter(
          (helper) => !apps.some((app) => app.bundleId.toLowerCase() === helper.bundleId)
        ),
      ]
    : [...apps];
