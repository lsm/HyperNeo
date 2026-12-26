import './lib/desktop-titlebar.ts';
import './styles.css';
import { adoptInstallPalette } from './lib/theme.ts';
import { render } from 'preact';
import { App } from './App.tsx';
import { BrowserJoinPage } from './components/pairing/BrowserJoinPage.tsx';
import { PairPage } from './components/pairing/PairPage.tsx';
import { SetupPage } from './components/pairing/SetupPage.tsx';
import { JoinApprovePage } from './components/pairing/JoinApprovePage.tsx';
import { connectionManager } from './lib/connection-manager.ts';
import { globalStore } from './lib/global-store.ts';
import { commandRegistry } from './lib/command-registry.ts';
import { SPACE_COMMANDS } from './lib/space-commands.ts';
import { registerRouteExtension } from './lib/router.ts';
import { spaceNav } from './components/space/space-nav.tsx';
import { spaceRoutes } from './lib/space-router.ts';
import { declareExtensionNav, loadWebExtensions } from './lib/web-extensions.ts';
import { installDesktopExternalLinks } from './lib/external-links.ts';

installDesktopExternalLinks();
globalStore.settings.subscribe(adoptInstallPalette);
declareExtensionNav(spaceNav);
registerRouteExtension(spaceRoutes);
commandRegistry.registerAll(SPACE_COMMANDS);

const openingSetup = location.pathname === '/setup' && !!location.hash;
const resumingSetup = location.pathname === '/setup' && history.state?.setupGranted === true;
const approvingJoin = location.pathname === '/join/approve';
if (!openingSetup && !resumingSetup && !approvingJoin) {
  void loadWebExtensions(() => connectionManager.getHub(), {
    space: () => import('./lib/space-web-extension.ts').then((m) => m.spaceWebExtension),
  });
}

if ('scrollRestoration' in history) {
  history.scrollRestoration = 'manual';
}

const root = document.getElementById('root');

if (!root) {
  throw new Error('Root element not found');
}

function renderApp() {
  if (openingSetup) return render(<SetupPage />, root!);
  if (approvingJoin) return render(<JoinApprovePage />, root!);
  if (location.pathname === '/pair') {
    return render(location.hash ? <PairPage /> : <BrowserJoinPage />, root!);
  }
  void fetch('/ws', { credentials: 'same-origin', cache: 'no-store' })
    .then((response) => {
      if (response.status === 401) return render(<BrowserJoinPage />, root!);
      if (resumingSetup && response.status === 204) return render(<SetupPage resuming />, root!);
      return render(<App />, root!);
    })
    .catch(() => render(<App />, root!));
}

renderApp();

if (import.meta.hot) {
  import.meta.hot.accept(() => {
    renderApp();
  });
}
