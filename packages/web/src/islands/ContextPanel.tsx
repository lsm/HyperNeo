import {
  navSectionSignal,
  contextPanelOpenSignal,
  settingsSectionSignal,
  type SettingsSection,
} from '../lib/signals.ts';
import { navigateToSettings } from '../lib/router.ts';
import { cn } from '../lib/utils.ts';
import { SectionSwitcher } from '../components/SectionSwitcher.tsx';
import { SETTINGS_PAGES } from './settings-pages.ts';
import { SessionsSidebar } from './SessionsSidebar.tsx';
import { extensionNav, shellExtensions } from '../lib/web-extensions.ts';

function SectionIcon({ type }: { type: string }) {
  switch (type) {
    case 'server':
      return (
        <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width={2}
            d="M5 12h14M5 12a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v4a2 2 0 01-2 2M5 12a2 2 0 00-2 2v4a2 2 0 002 2h14a2 2 0 002-2v-4a2 2 0 00-2-2m-2-4h.01M17 16h.01"
          />
        </svg>
      );
    case 'mic':
      return (
        <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width={2}
            d="M12 14a3 3 0 003-3V6a3 3 0 10-6 0v5a3 3 0 003 3zM17 11a5 5 0 01-10 0m5 5v4m-3 0h6"
          />
        </svg>
      );
    case 'plug':
      return (
        <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width={2}
            d="M13 10V3L4 14h7v7l9-11h-7z"
          />
        </svg>
      );
    case 'chart':
      return (
        <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width={2}
            d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z"
          />
        </svg>
      );
    case 'info':
      return (
        <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width={2}
            d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
          />
        </svg>
      );
    case 'sparkle':
      return (
        <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width={2}
            d="M5 3v4M3 5h4M6 17v4m-2-2h4m5-16l2.286 6.857L21 12l-5.714 2.143L13 21l-2.286-6.857L5 12l5.714-2.143L13 3z"
          />
        </svg>
      );
    case 'skills':
      return (
        <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width={2}
            d="M9 3H5a2 2 0 00-2 2v4m6-6h10a2 2 0 012 2v4M9 3v18m0 0h10a2 2 0 002-2V9M9 21H5a2 2 0 01-2-2V9m0 0h18"
          />
        </svg>
      );
    case 'link':
      return (
        <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width={2}
            d="M13.8 10.2a4 4 0 00-5.6 0l-4 4a4 4 0 105.6 5.6l1.1-1.1m-.7-4.9a4 4 0 005.6 0l4-4a4 4 0 00-5.6-5.6l-1.1 1.1"
          />
        </svg>
      );
    case 'box':
      return (
        <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width={2}
            d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4"
          />
        </svg>
      );
    case 'phone':
      return (
        <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width={2}
            d="M12 18h.01M8 21h8a2 2 0 002-2V5a2 2 0 00-2-2H8a2 2 0 00-2 2v14a2 2 0 002 2z"
          />
        </svg>
      );
    case 'keyboard':
      return (
        <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width={2}
            d="M3 8a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V8zm4 2h.01M11 10h.01M15 10h.01M7 14h10"
          />
        </svg>
      );
    case 'palette':
      return (
        <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width={2}
            d="M12 3a9 9 0 100 18c.83 0 1.5-.67 1.5-1.5 0-.39-.15-.74-.39-1.01-.23-.26-.38-.61-.38-.99 0-.83.67-1.5 1.5-1.5H16a5 5 0 005-5c0-4.42-4.03-8-9-8zm-5.5 9c-.83 0-1.5-.67-1.5-1.5S5.67 9 6.5 9 8 9.67 8 10.5 7.33 12 6.5 12zm3-4C8.67 8 8 7.33 8 6.5S8.67 5 9.5 5s1.5.67 1.5 1.5S10.33 8 9.5 8zm5 0c-.83 0-1.5-.67-1.5-1.5S13.67 5 14.5 5s1.5.67 1.5 1.5S15.33 8 14.5 8zm3 4c-.83 0-1.5-.67-1.5-1.5S16.67 9 17.5 9s1.5.67 1.5 1.5-.67 1.5-1.5 1.5z"
          />
        </svg>
      );
    default:
      return null;
  }
}

export function ContextPanel() {
  const navSection = navSectionSignal.value;
  const isPanelOpen = contextPanelOpenSignal.value;
  const activeSettingsSection = settingsSectionSignal.value;
  const inExtensionContext = extensionNav().some((nav) => nav.contextTabs() !== null);
  const sidebars = shellExtensions().flatMap((extension) => extension.sidebar(navSection) ?? []);

  const handlePanelClose = () => {
    contextPanelOpenSignal.value = false;
  };

  const handleSettingsNav = (section?: SettingsSection) => {
    navigateToSettings(section);
    contextPanelOpenSignal.value = false;
  };

  return (
    <>
      {isPanelOpen && (
        <div
          class="fixed inset-0 bg-black/50 z-35 md:hidden cursor-pointer"
          onClick={handlePanelClose}
        />
      )}

      <div
        class={`
					fixed md:relative
					top-0 left-0 md:left-auto
					h-safe-screen md:h-full w-88 max-w-[calc(100vw-3rem)] md:w-70 md:max-w-none
					bg-app-sidebar
					flex flex-col
					pt-safe md:pt-0
					z-40 md:z-auto
					max-md:transition-transform max-md:duration-300 max-md:ease-in-out
					${isPanelOpen ? 'max-md:translate-x-0' : 'max-md:-translate-x-full'}
					overflow-hidden
				`}
      >
        <div class="desktop-titlebar-row" data-tauri-drag-region>
          <div class="desktop-traffic-light-space" aria-hidden="true" data-tauri-drag-region />
          <SectionSwitcher onClose={handlePanelClose} variant="titlebar" />
        </div>
        <div class="desktop-standard-switcher">
          <SectionSwitcher onClose={handlePanelClose} showDivider compact={inExtensionContext} />
        </div>

        <div
          key={navSection + (inExtensionContext ? '-extension-detail' : '')}
          class="flex-1 overflow-hidden flex flex-col animate-fadeIn"
        >
          {navSection === 'chats' && (
            <SessionsSidebar onSessionSelect={() => (contextPanelOpenSignal.value = false)} />
          )}
          {sidebars.map((Sidebar) => (
            <Sidebar key={navSection} onClose={handlePanelClose} />
          ))}
          {navSection === 'settings' && (
            <div class="flex-1 overflow-y-auto scrollbar-dark px-2 py-3">
              <div class="px-2 pb-2 text-[11px] font-semibold uppercase tracking-[0.16em] text-fg-muted">
                Settings
              </div>
              <nav class="space-y-1" aria-label="Settings sections">
                {SETTINGS_PAGES.map((section) => {
                  const isActive = activeSettingsSection === section.id;
                  return (
                    <button
                      key={section.id}
                      type="button"
                      onClick={() => handleSettingsNav(section.id)}
                      class={cn(
                        'w-full rounded-lg px-2.5 py-2 flex items-center gap-2.5 text-left transition-colors duration-150',
                        isActive
                          ? 'bg-fill text-fg'
                          : 'text-fg-muted hover:text-fg-soft hover:bg-fill-soft'
                      )}
                    >
                      <span
                        class={cn(
                          'flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md',
                          isActive ? section.accent : 'bg-white/[0.03] text-fg-muted'
                        )}
                      >
                        <SectionIcon type={section.icon} />
                      </span>
                      <span class="truncate text-sm font-medium">{section.label}</span>
                    </button>
                  );
                })}
              </nav>
            </div>
          )}
        </div>

        <div class="flex h-[53px] flex-shrink-0 items-center gap-2 px-2 border-t border-line">
          <button
            type="button"
            onClick={() => handleSettingsNav()}
            class={cn(
              'flex h-9 min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 text-sm font-medium transition-colors',
              navSection === 'settings'
                ? 'bg-fill text-fg'
                : 'text-fg-muted hover:bg-fill-soft hover:text-fg'
            )}
          >
            <svg class="w-4 h-4 text-current" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                stroke-width={2}
                d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
              />
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                stroke-width={2}
                d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
              />
            </svg>
            <span>Settings</span>
          </button>
        </div>
      </div>
    </>
  );
}
