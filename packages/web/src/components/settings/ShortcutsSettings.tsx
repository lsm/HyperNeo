import { SettingsGroup, SettingsGroupCaption, SettingsSection } from './SettingsSection.tsx';
import {
  commandRegistry,
  categoryLabel,
  formatShortcutDisplay,
  type CommandDescriptor,
} from '../../lib/command-registry.ts';

function groupedCommands(): Array<[string, CommandDescriptor[]]> {
  const groups = new Map<string, CommandDescriptor[]>();
  for (const cmd of commandRegistry.list()) {
    if (!cmd.shortcut) continue;
    const key = categoryLabel(cmd.category);
    const list = groups.get(key) ?? [];
    list.push(cmd);
    groups.set(key, list);
  }
  return Array.from(groups.entries()).sort(([a], [b]) => a.localeCompare(b));
}

export function ShortcutsSettings() {
  const groups = groupedCommands();
  return (
    <SettingsSection description="Press ⌘K (or Ctrl+K) to open the command palette and run any command.">
      {groups.length === 0 ? (
        <p class="text-sm text-fg-faint">No shortcuts registered.</p>
      ) : (
        <div>
          {groups.map(([category, cmds]) => (
            <div key={category}>
              <SettingsGroupCaption>{category}</SettingsGroupCaption>
              <SettingsGroup>
                {cmds.map((cmd) => (
                  <li key={cmd.id} class="flex items-center justify-between gap-3 px-4 py-3">
                    <div class="min-w-0">
                      <div class="truncate text-[13px] font-[550] text-fg">{cmd.label}</div>
                      {cmd.description && (
                        <div class="truncate text-xs text-fg-muted">{cmd.description}</div>
                      )}
                    </div>
                    {cmd.shortcut && (
                      <kbd class="ml-3 flex-none px-1.5 py-0.5 text-xs font-mono rounded bg-fill-strong border border-line-strong text-fg-soft">
                        {formatShortcutDisplay(cmd.shortcut)}
                      </kbd>
                    )}
                  </li>
                ))}
              </SettingsGroup>
            </div>
          ))}
        </div>
      )}
    </SettingsSection>
  );
}
