import { lazy, Suspense } from 'preact/compat';
import { useEffect } from 'preact/hooks';
import { settingsPageLabel } from './settings-pages.ts';
import { currentSessionIdSignal, navSectionSignal, settingsSectionSignal } from '../lib/signals.ts';
import { navigateToSessions } from '../lib/router.ts';
import { webExtension, extensionNav } from '../lib/web-extensions.ts';
import { VoiceRecordingIndicator } from '../components/voice/VoiceRecordingIndicator.tsx';
import { VoiceSurfaceContext } from '../hooks/useVoiceRecorder';
import { MobileMenuButton } from '../components/ui/MobileMenuButton.tsx';

const ChatContainer = lazy(() => import('./ChatContainer.tsx'));
const SessionsPage = lazy(() =>
  import('./SessionsPage.tsx').then((m) => ({ default: m.SessionsPage }))
);

const PreferencesSettings = lazy(() =>
  import('../components/settings/PreferencesSettings.tsx').then((m) => ({
    default: m.PreferencesSettings,
  }))
);
const ProvidersSettings = lazy(() =>
  import('../components/settings/ProvidersSettings.tsx').then((m) => ({
    default: m.ProvidersSettings,
  }))
);
const VoiceSettings = lazy(() =>
  import('../components/settings/VoiceSettings.tsx').then((m) => ({ default: m.VoiceSettings }))
);
const DevicesPage = lazy(() =>
  import('../components/settings/DevicesPage.tsx').then((m) => ({ default: m.DevicesPage }))
);
const ConnectionsSettings = lazy(() =>
  import('../components/settings/ConnectionsSettings.tsx').then((m) => ({
    default: m.ConnectionsSettings,
  }))
);
const ToolsSettings = lazy(() =>
  import('../components/settings/ToolsSettings.tsx').then((m) => ({ default: m.ToolsSettings }))
);
const PacksSettings = lazy(() =>
  import('../components/settings/PacksSettings.tsx').then((m) => ({ default: m.PacksSettings }))
);
const NeoModelSettings = lazy(() =>
  import('../components/settings/NeoModelSettings.tsx').then((m) => ({
    default: m.NeoModelSettings,
  }))
);
const SessionsHarnessSettings = lazy(() =>
  import('../components/settings/SessionsHarnessSettings.tsx').then((m) => ({
    default: m.SessionsHarnessSettings,
  }))
);
const UsageLedger = lazy(() =>
  import('../components/settings/UsageLedger.tsx').then((m) => ({ default: m.UsageLedger }))
);
const AboutSection = lazy(() =>
  import('../components/settings/AboutSection.tsx').then((m) => ({ default: m.AboutSection }))
);
const ShortcutsSettings = lazy(() =>
  import('../components/settings/ShortcutsSettings.tsx').then((m) => ({
    default: m.ShortcutsSettings,
  }))
);

const lazyFallback = (
  <div class="flex-1 flex items-center justify-center bg-app-content">
    <div class="text-xs text-fg-faint">Loading...</div>
  </div>
);

export default function MainContent() {
  const sessionId = currentSessionIdSignal.value;
  const navSection = navSectionSignal.value;
  const settingsSection = settingsSectionSignal.value;

  const extensions = extensionNav();
  const sectionHasOwner =
    navSection === 'chats' ||
    navSection === 'settings' ||
    extensions.some((nav) => nav.section === navSection);

  useEffect(() => {
    if (!sectionHasOwner) navigateToSessions(true);
  }, [sectionHasOwner]);

  const extensionView = extensions.flatMap((nav) => {
    const key = nav.contentKey();
    return key ? [{ key, extension: nav.extension }] : [];
  })[0];
  const ExtensionContent = extensionView && webExtension(extensionView.extension)?.shell.Content;

  let contentKey: string;
  if (extensionView) {
    contentKey = extensionView.key;
  } else if (sessionId) {
    contentKey = `chat-${sessionId}`;
  } else if (navSection === 'chats') {
    contentKey = 'chats';
  } else if (navSection === 'settings') {
    contentKey = 'settings';
  } else {
    contentKey = 'home';
  }

  function renderContent() {
    if (extensionView) {
      return ExtensionContent ? <ExtensionContent fallback={lazyFallback} /> : lazyFallback;
    }

    if (sessionId) {
      return (
        <Suspense fallback={lazyFallback}>
          <ChatContainer key={sessionId} sessionId={sessionId} />
        </Suspense>
      );
    }

    if (navSection === 'chats') {
      return (
        <Suspense fallback={lazyFallback}>
          <SessionsPage />
        </Suspense>
      );
    }

    if (navSection === 'settings') {
      return (
        <div class="flex-1 flex flex-col bg-app-content overflow-hidden">
          <div
            class="relative z-10 flex h-[52px] flex-shrink-0 items-center bg-app-content px-4"
            data-tauri-drag-region
          >
            <div class="flex min-w-0 flex-1 items-center gap-3" data-tauri-drag-region>
              <MobileMenuButton />
              <h2 class="min-w-0 truncate text-sm font-semibold text-fg" data-tauri-drag-region>
                <span class="text-fg-muted">Settings</span>
                <span class="px-1.5 text-fg-faint" aria-hidden="true">
                  /
                </span>
                {settingsPageLabel(settingsSection)}
              </h2>
              <a href="/" class="ml-auto flex-none text-sm font-medium text-accent hover:underline">
                Back to Neo
              </a>
            </div>
          </div>
          <div class="settings-theme scrollbar-dark min-h-0 flex-1 overflow-y-auto px-4 pt-5 pb-10 sm:px-8 sm:pt-7">
            <div class="mx-auto w-full max-w-3xl">
              <Suspense fallback={lazyFallback}>
                {settingsSection === 'preferences' && <PreferencesSettings />}
                {settingsSection === 'providers' && <ProvidersSettings />}
                {settingsSection === 'connectors' && <ConnectionsSettings />}
                {settingsSection === 'tools' && <ToolsSettings />}
                {settingsSection === 'packs' && <PacksSettings />}
                {settingsSection === 'devices' && <DevicesPage />}
                {settingsSection === 'voice' && <VoiceSettings />}
                {settingsSection === 'neo' && <NeoModelSettings />}
                {settingsSection === 'sessions' && <SessionsHarnessSettings />}
                {settingsSection === 'usage' && <UsageLedger />}
                {settingsSection === 'shortcuts' && <ShortcutsSettings />}
                {settingsSection === 'about' && <AboutSection />}
              </Suspense>
            </div>
          </div>
        </div>
      );
    }

    return lazyFallback;
  }

  return (
    <VoiceSurfaceContext.Provider
      value={{
        surfaceId: 'primary',
        scopeId: extensionNav().flatMap((nav) => nav.voiceScope() ?? [])[0] ?? null,
        taskId: null,
      }}
    >
      <div key={contentKey} class="flex-1 flex flex-col overflow-hidden animate-fadeIn-200">
        {renderContent()}
      </div>
      <VoiceRecordingIndicator />
    </VoiceSurfaceContext.Provider>
  );
}
