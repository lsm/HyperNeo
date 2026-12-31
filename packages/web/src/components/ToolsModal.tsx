import { ChevronRightGlyph } from './icons/common-glyphs.tsx';
import { useSignal, useComputed } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import { connectionManager } from '../lib/connection-manager.ts';
import { toast } from '../lib/toast.ts';
import { Modal } from './ui/Modal.tsx';
import { SessionToolChoices } from './SessionToolChoices.tsx';
import type {
  Session,
  ToolsConfig,
  GlobalToolsConfig,
  SessionMcpListResponse,
  SessionMcpServerEntry,
  GetSessionToolInventoryResponse,
} from '@hyperneo/shared';
import { skillsStore } from '../lib/skills-store.ts';
import { globalSettings } from '../lib/state.ts';

const RUNTIME_MCP_LABELS: Record<string, { title: string; description: string }> = {
  'agent-memory': {
    title: 'Agent memory',
    description: 'Persistent agent memory read/write/search',
  },
  'db-query': {
    title: 'Database queries',
    description: 'Read-only SQLite access',
  },
};
import { buildDisabledSkillsList, computeObservedRuntimeState } from './ToolsModal.utils.ts';

interface ToolsModalProps {
  isOpen: boolean;
  onClose: () => void;
  session: Session | null;
}

export function ToolsModal({ isOpen, onClose, session }: ToolsModalProps) {
  const saving = useSignal(false);
  const globalConfig = useSignal<GlobalToolsConfig | null>(null);

  const runtimeMcpGroupOpen = useSignal(true);
  const advancedOpen = useSignal(false);

  const inventory = useSignal<GetSessionToolInventoryResponse | null>(null);
  const refreshInventory = useSignal(0);
  const runtimeMcpServers = useComputed(
    () => inventory.value?.mcpServers.map((server) => server.name) ?? []
  );

  const sessionMcpEntries = useSignal<SessionMcpServerEntry[]>([]);

  const pendingDisabledSkills = useSignal<Set<string>>(new Set());

  const useClaudeCodePreset = useSignal(true);
  const settingSources = useSignal<import('@hyperneo/shared').SettingSource[]>([
    'user',
    'project',
    'local',
  ]);
  const initialSettingSources = useSignal<import('@hyperneo/shared').SettingSource[]>([
    'user',
    'project',
    'local',
  ]);

  const initialDisabledSkills = useSignal<Set<string>>(new Set());
  const initialClaudeCodePreset = useSignal(true);
  const hasChanges = useComputed(() => {
    const a = pendingDisabledSkills.value;
    const b = initialDisabledSkills.value;
    if (a.size !== b.size) return true;
    for (const id of a) {
      if (!b.has(id)) return true;
    }
    if (useClaudeCodePreset.value !== initialClaudeCodePreset.value) return true;
    if (JSON.stringify(settingSources.value) !== JSON.stringify(initialSettingSources.value))
      return true;
    return false;
  });

  useEffect(() => {
    if (isOpen && session) {
      loadConfig();
      void loadGlobalConfig();
      void loadSessionMcpEntries();
      void skillsStore.subscribe().catch(() => {
        toast.error('Failed to load App MCP Servers');
      });
    }
    return () => {
      skillsStore.unsubscribe();
    };
  }, [isOpen, session?.id]);

  useEffect(() => {
    inventory.value = null;
  }, [isOpen, session?.id]);

  useEffect(() => {
    if (!isOpen || !session) return;
    let live = true;
    let read = 0;
    let cleanups: Array<() => void> = [];
    void connectionManager
      .getHub()
      .then((hub) => {
        if (!live) return;
        const refresh = async () => {
          const current = ++read;
          try {
            const result = await hub.request<GetSessionToolInventoryResponse>(
              'session.getToolInventory',
              { sessionId: session.id }
            );
            if (live && current === read) inventory.value = result;
          } catch {}
        };
        cleanups = [
          hub.onConnection((state) => {
            if (state === 'connected') void refresh();
            else {
              read++;
              inventory.value = null;
            }
          }),
          hub.onEvent<{ sessionId: string }>('session.toolInventory.changed', (event) => {
            if (event.sessionId === session.id) void refresh();
          }),
          hub.onEvent('state.session', (_state, context) => {
            if (context?.channel === `session:${session.id}`) void refresh();
          }),
        ];
        void refresh();
      })
      .catch(() => {});
    return () => {
      live = false;
      cleanups.forEach((cleanup) => cleanup());
    };
  }, [isOpen, session?.id, refreshInventory.value]);

  const loadConfig = () => {
    if (!session) return;
    const tools = session.config.tools;
    useClaudeCodePreset.value = tools?.useClaudeCodePreset ?? true;
    initialClaudeCodePreset.value = useClaudeCodePreset.value;

    const disabled = new Set<string>(tools?.disabledSkills ?? []);
    pendingDisabledSkills.value = disabled;
    initialDisabledSkills.value = new Set(disabled);

    const sources = session.config.settingSources ??
      globalSettings.value?.settingSources ?? ['user', 'project', 'local'];
    settingSources.value = sources;
    initialSettingSources.value = [...sources];
  };

  const loadGlobalConfig = async () => {
    try {
      const hub = await connectionManager.getHub();
      const response = await hub.request<{ config: GlobalToolsConfig }>('globalTools.getConfig');
      globalConfig.value = response.config;
    } catch {}
  };

  const loadSessionMcpEntries = async () => {
    if (!session) {
      sessionMcpEntries.value = [];
      return;
    }
    try {
      const hub = await connectionManager.getHub();
      const response = await hub.request<SessionMcpListResponse>('session.mcp.list', {
        sessionId: session.id,
      });
      sessionMcpEntries.value = response.entries ?? [];
    } catch {
      sessionMcpEntries.value = [];
    }
  };

  const isClaudeCodePresetAllowed = useComputed(
    () => globalConfig.value?.systemPrompt?.claudeCodePreset?.allowed ?? true
  );

  const allSkills = useComputed(() =>
    [...skillsStore.skills.value].sort((a, b) =>
      a.displayName.localeCompare(b.displayName, undefined, { sensitivity: 'base' })
    )
  );

  const handleSave = async () => {
    if (!session || !hasChanges.value) return;
    try {
      saving.value = true;

      const toolsConfig: ToolsConfig = {
        ...session.config.tools,
        useClaudeCodePreset: useClaudeCodePreset.value,
        disabledSkills: buildDisabledSkillsList(allSkills.value, pendingDisabledSkills.value),
      };
      const hub = await connectionManager.getHub();
      const result = await hub.request<{ success: boolean; error?: string }>('tools.save', {
        sessionId: session.id,
        tools: toolsConfig,
      });
      if (!result.success) {
        toast.error(result.error || 'Failed to save tools configuration');
        return;
      }

      if (JSON.stringify(settingSources.value) !== JSON.stringify(initialSettingSources.value)) {
        await hub.request('session.update', {
          sessionId: session.id,
          config: { settingSources: settingSources.value },
        });
      }

      await loadSessionMcpEntries();
      toast.success('Tools configuration saved');
      onClose();
    } catch {
      toast.error('Failed to save tools configuration');
    } finally {
      saving.value = false;
    }
  };

  const handleCancel = () => {
    loadConfig();
    onClose();
  };

  if (!session) return null;

  return (
    <Modal isOpen={isOpen} onClose={handleCancel} title="Tools" size="md">
      <div class="space-y-4">
        <div class="text-xs text-fg-faint space-y-2">
          <button type="button" onClick={() => refreshInventory.value++}>
            Refresh running tools
          </button>
          <details>
            <summary>Observed tool names ({inventory.value?.tools.length ?? 0})</summary>
            <div class="break-words">
              {inventory.value?.tools.join(', ') || 'No running tool inventory confirmed'}
            </div>
          </details>
        </div>
        {runtimeMcpServers.value.length > 0 && (
          <>
            <div>
              <div class="flex items-center justify-between py-2 select-none group">
                <button
                  type="button"
                  class="flex items-center gap-2 flex-1 text-left hover:text-fg-soft transition-colors"
                  onClick={() => {
                    runtimeMcpGroupOpen.value = !runtimeMcpGroupOpen.value;
                  }}
                  aria-expanded={runtimeMcpGroupOpen.value}
                >
                  <ChevronRightGlyph
                    class={`w-3.5 h-3.5 text-fg-faint transition-transform ${runtimeMcpGroupOpen.value ? 'rotate-90' : ''}`}
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                  />
                  <span class="text-sm font-medium text-fg-soft">Observed MCP Servers</span>
                  <span class="text-xs text-fg-faint">({runtimeMcpServers.value.length})</span>
                </button>
                <span class="text-xs text-fg-faint font-medium">Observed</span>
              </div>
              {runtimeMcpGroupOpen.value && (
                <div class="mt-1 ml-5 space-y-1">
                  {runtimeMcpServers.value.map((name) => {
                    const label = RUNTIME_MCP_LABELS[name];
                    return (
                      <div
                        key={`runtime-${name}`}
                        class="flex items-center gap-2 p-2 rounded-lg bg-surface-raised/50 min-w-0"
                      >
                        <svg
                          class="w-3.5 h-3.5 text-success flex-shrink-0"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                        >
                          <path
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            stroke-width={2}
                            d="M13 10V3L4 14h7v7l9-11h-7z"
                          />
                        </svg>
                        <div class="flex-1 min-w-0">
                          <div class="text-sm text-fg-soft truncate">{label?.title ?? name}</div>
                          <div class="text-xs text-fg-faint truncate">
                            {computeObservedRuntimeState(inventory.value, name).label}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            <div hidden={!advancedOpen.value} class="border-t border-line-strong" />
          </>
        )}

        {isOpen && (
          <SessionToolChoices
            key={session.id}
            session={session}
            skills={allSkills.value}
            servers={sessionMcpEntries.value}
            inventory={inventory.value}
            onApplied={() => refreshInventory.value++}
          />
        )}

        <div hidden={!advancedOpen.value} class="border-t border-line-strong" />

        <div>
          <button
            type="button"
            class="flex items-center gap-2 w-full text-left py-1 hover:text-fg-soft transition-colors"
            onClick={() => {
              advancedOpen.value = !advancedOpen.value;
            }}
            aria-expanded={advancedOpen.value}
          >
            <ChevronRightGlyph
              class={`w-3.5 h-3.5 text-fg-faint transition-transform ${advancedOpen.value ? 'rotate-90' : ''}`}
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            />
            <span class="text-sm font-medium text-fg-faint">Advanced settings</span>
          </button>

          {advancedOpen.value && (
            <div class="mt-3 space-y-4 ml-5">
              <div>
                <h4 class="text-xs font-medium text-fg-faint uppercase tracking-wider mb-2">
                  System Prompt
                </h4>
                <label
                  class={`flex items-center justify-between p-2 rounded-lg bg-surface-raised/50 transition-colors ${isClaudeCodePresetAllowed.value ? 'hover:bg-surface-raised cursor-pointer' : 'opacity-50 cursor-not-allowed'}`}
                >
                  <div>
                    <div class="text-sm text-fg-soft">Claude Code Preset</div>
                    <div class="text-xs text-fg-faint">Use official Claude Code system prompt</div>
                  </div>
                  <input
                    type="checkbox"
                    checked={useClaudeCodePreset.value}
                    onChange={() => {
                      useClaudeCodePreset.value = !useClaudeCodePreset.value;
                    }}
                    disabled={!isClaudeCodePresetAllowed.value}
                    class="w-4 h-4 rounded border-line-strong text-accent"
                  />
                </label>
              </div>
              <div>
                <h4 class="text-xs font-medium text-fg-faint uppercase tracking-wider mb-2">
                  Setting Sources
                </h4>
                <div class="space-y-1.5">
                  <label class="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={settingSources.value.includes('user')}
                      onChange={() =>
                        (settingSources.value = settingSources.value.includes('user')
                          ? settingSources.value.filter((s) => s !== 'user')
                          : [...settingSources.value, 'user'])
                      }
                      class="w-4 h-4 rounded border-line-strong text-accent focus:ring-accent focus:ring-offset-dark-900"
                    />
                    <span class="text-sm text-fg-soft">User settings</span>
                    <span class="text-xs text-fg-faint">(~/.claude/settings.json)</span>
                  </label>
                  <label class="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={settingSources.value.includes('project')}
                      onChange={() =>
                        (settingSources.value = settingSources.value.includes('project')
                          ? settingSources.value.filter((s) => s !== 'project')
                          : [...settingSources.value, 'project'])
                      }
                      class="w-4 h-4 rounded border-line-strong text-accent focus:ring-accent focus:ring-offset-dark-900"
                    />
                    <span class="text-sm text-fg-soft">Project settings + CLAUDE.md</span>
                    <span class="text-xs text-fg-faint">(.claude/settings.json)</span>
                  </label>
                  <label class="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={settingSources.value.includes('local')}
                      onChange={() =>
                        (settingSources.value = settingSources.value.includes('local')
                          ? settingSources.value.filter((s) => s !== 'local')
                          : [...settingSources.value, 'local'])
                      }
                      class="w-4 h-4 rounded border-line-strong text-accent focus:ring-accent focus:ring-offset-dark-900"
                    />
                    <span class="text-sm text-fg-soft">Local settings</span>
                    <span class="text-xs text-fg-faint">(.claude/settings.local.json)</span>
                  </label>
                </div>
              </div>
            </div>
          )}
        </div>

        <div class="pt-4 border-t border-line-strong flex gap-3 justify-end">
          <button
            type="button"
            onClick={handleCancel}
            class="px-4 py-2 text-sm font-medium text-fg-soft hover:text-fg transition-colors"
          >
            {advancedOpen.value ? 'Cancel' : 'Close'}
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={!hasChanges.value || saving.value}
            class={`px-4 py-2 text-sm font-medium rounded-lg transition-colors ${
              hasChanges.value && !saving.value
                ? 'bg-accent text-accent-fg hover:bg-accent-hover'
                : 'bg-fill-strong text-fg-faint cursor-not-allowed'
            }`}
          >
            {saving.value ? (
              <span class="flex items-center gap-2">
                <div class="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                Saving...
              </span>
            ) : (
              'Save'
            )}
          </button>
        </div>
      </div>
    </Modal>
  );
}
