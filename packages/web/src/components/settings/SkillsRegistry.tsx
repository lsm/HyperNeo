import { useEffect, useState } from 'preact/hooks';
import type { AppSkill } from '@hyperneo/shared';
import { useSkills } from '../../hooks/useSkills';
import { skillsStore } from '../../lib/skills-store';
import { globalStore } from '../../lib/global-store';
import { saveCatalogToolDefault } from '../../lib/catalog-tool-defaults';
import { toast } from '../../lib/toast';
import { SettingsGroup, SettingsSection, SettingsToggle } from './SettingsSection';
import { ConfirmModal } from '../ui/ConfirmModal';
import { Button } from '../ui/Button';
import { cn } from '../../lib/utils';
import { AddSkillForm } from './AddSkillForm';
import { EditSkillForm } from './EditSkillForm';
import { InstallSkillFromGitForm } from './InstallSkillFromGitForm';

const SOURCE_TYPE_STYLES: Record<string, string> = {
  builtin: 'bg-success/20 text-success',
  plugin: 'bg-accent/20 text-accent',
};

const SOURCE_TYPE_LABELS: Record<string, string> = {
  builtin: 'built-in',
  plugin: 'plugin',
};

const isListedSkill = (skill: AppSkill) =>
  skill.config.type === 'plugin' || (skill.config.type === 'builtin' && !skill.config.spaceOnly);

const choiceKey = (skill: AppSkill) => `skill:${skill.id}` as const;

type SkillEditor = { kind: 'add' } | { kind: 'git' } | { kind: 'edit'; skillId: string };

export function SkillsRegistry() {
  const { skills: allSkills, isLoading: isLoadingVal, error: errorVal } = useSkills();
  const skillsList = allSkills.filter(isListedSkill);

  const settings = globalStore.settings.value;
  const defaults = settings?.toolSelectionDefaults;
  useEffect(() => {
    globalStore.refresh().catch(() => toast.error('Could not refresh new-session defaults'));
  }, [allSkills]);

  const [editor, setEditor] = useState<SkillEditor | null>(null);
  const closeEditor = () => setEditor(null);
  const [deletingSkill, setDeletingSkill] = useState<AppSkill | null>(null);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);

  const handleDelete = async () => {
    if (!deletingSkill) return;
    setIsDeleting(true);
    try {
      await skillsStore.removeSkill(deletingSkill.id);
      toast.success(`Deleted "${deletingSkill.displayName}"`);
      setShowDeleteConfirm(false);
      setDeletingSkill(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete skill');
    } finally {
      setIsDeleting(false);
    }
  };

  const handleToggle = async (skill: AppSkill, enabled: boolean) => {
    setTogglingId(choiceKey(skill));
    try {
      await saveCatalogToolDefault(choiceKey(skill), enabled);
      toast.success(`New-session default ${enabled ? 'on' : 'off'}: ${skill.displayName}`);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : `Failed to ${enabled ? 'enable' : 'disable'} skill`
      );
    } finally {
      setTogglingId(null);
    }
  };

  if (isLoadingVal && allSkills.length === 0) {
    return (
      <SettingsSection title="Skills">
        <div class="text-sm text-fg-faint py-2">Loading skills...</div>
      </SettingsSection>
    );
  }

  if (errorVal) {
    return (
      <SettingsSection title="Skills">
        <div class="text-sm text-danger py-2">Error: {errorVal}</div>
      </SettingsSection>
    );
  }

  return (
    <>
      <SettingsSection
        class="max-sm:[&>.st-sec-head]:flex-col max-sm:[&>.st-sec-head]:items-start"
        title="Skills"
        description="Defaults for new sessions. Existing sessions keep their own choices; change a session in Tools → Use here. Built-in skills ship with HyperNeo; plugin skills can be added from external sources. MCP servers are switched on the MCP Servers tab."
        actions={
          <>
            <Button variant="secondary" size="sm" onClick={() => setEditor({ kind: 'git' })}>
              Install from Git
            </Button>
            <Button variant="primary" size="sm" onClick={() => setEditor({ kind: 'add' })}>
              Add Skill
            </Button>
          </>
        }
      >
        {editor?.kind === 'add' && <AddSkillForm onClose={closeEditor} />}
        {editor?.kind === 'git' && <InstallSkillFromGitForm onClose={closeEditor} />}
        {skillsList.length === 0 ? (
          <div class="text-sm text-fg-faint py-4">No skills added yet. Add your first skill.</div>
        ) : (
          <SettingsGroup>
            {skillsList.map((skill) => (
              <div key={skill.id}>
                <div class="flex items-center justify-between gap-3 px-4 py-3">
                  <div class="flex-1 min-w-0">
                    <div class="flex items-center gap-2 flex-wrap">
                      <div class="text-sm text-fg-soft font-medium truncate">
                        {skill.displayName}
                      </div>
                      <span
                        class={cn(
                          'px-1.5 py-0.5 rounded text-[10px] uppercase font-medium',
                          SOURCE_TYPE_STYLES[skill.sourceType] ?? 'bg-fg-faint/20 text-fg-muted'
                        )}
                      >
                        {SOURCE_TYPE_LABELS[skill.sourceType] ?? skill.sourceType}
                      </span>
                      {skill.builtIn && (
                        <span class="px-1.5 py-0.5 rounded text-[10px] bg-warning/20 text-warning uppercase font-medium">
                          system
                        </span>
                      )}
                    </div>
                    {skill.description && (
                      <div class="text-xs text-fg-faint mt-1 truncate">{skill.description}</div>
                    )}
                  </div>

                  <div class="flex items-center gap-2 flex-shrink-0">
                    {!skill.builtIn && (
                      <button
                        onClick={() => setEditor({ kind: 'edit', skillId: skill.id })}
                        class="p-1.5 text-fg-muted hover:text-fg-soft hover:bg-fill-strong rounded transition-colors"
                        title="Edit"
                      >
                        <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            stroke-width={2}
                            d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"
                          />
                        </svg>
                      </button>
                    )}
                    {!skill.builtIn && (
                      <button
                        onClick={() => {
                          setDeletingSkill(skill);
                          setShowDeleteConfirm(true);
                        }}
                        class="p-1.5 text-fg-muted hover:text-danger hover:bg-fill-strong rounded transition-colors"
                        title="Delete"
                      >
                        <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            stroke-width={2}
                            d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
                          />
                        </svg>
                      </button>
                    )}
                    <SettingsToggle
                      aria-label={`New-session default: ${skill.displayName}`}
                      checked={defaults?.choices[choiceKey(skill)]?.selected ?? false}
                      onChange={(enabled) => handleToggle(skill, enabled)}
                      disabled={
                        !settings || defaults?.version !== 1 || togglingId === choiceKey(skill)
                      }
                    />
                  </div>
                </div>
                {editor?.kind === 'edit' && editor.skillId === skill.id && (
                  <div class="px-4 pb-3">
                    <EditSkillForm skill={skill} onClose={closeEditor} />
                  </div>
                )}
              </div>
            ))}
          </SettingsGroup>
        )}
      </SettingsSection>

      <ConfirmModal
        isOpen={showDeleteConfirm}
        onClose={() => {
          setShowDeleteConfirm(false);
          setDeletingSkill(null);
        }}
        onConfirm={handleDelete}
        title="Delete Skill"
        message={`Are you sure you want to delete "${deletingSkill?.displayName}"? This action cannot be undone.`}
        confirmText="Delete"
        confirmButtonVariant="danger"
        isLoading={isDeleting}
      />
    </>
  );
}
