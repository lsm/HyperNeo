import { useEffect, useState } from 'preact/hooks';
import { NEO_STANDING_RULE_MAX_CHARS, NEO_STANDING_RULES_MAX } from '@hyperneo/shared';
import { connectionManager } from '../../lib/connection-manager';
import { invokeOperation } from '../../lib/operations.ts';
import { connectionState, globalSettings } from '../../lib/state.ts';
import { Button } from '../ui/Button';
import { SettingsBlock, SettingsGroup, SettingsSection } from './SettingsSection.tsx';

type RuleEdit = { add: [string] } | { remove: [string] };

export function NeoRulesSettings() {
  const savedRules = globalSettings.value?.neo?.standingRules;
  const [rules, setRules] = useState<string[]>(savedRules ?? []);
  const [text, setText] = useState('');
  const [edit, setEdit] = useState<RuleEdit | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => setRules(savedRules ?? []), [savedRules]);

  const rule = text.trim();
  const problem =
    rules.length >= NEO_STANDING_RULES_MAX
      ? `Neo keeps at most ${NEO_STANDING_RULES_MAX} rules; remove one first.`
      : rules.includes(rule)
        ? 'This rule is already saved.'
        : '';
  const busy = saving || edit !== null || connectionState.value !== 'connected';

  function ask(next: RuleEdit) {
    setError('');
    setEdit(next);
  }

  async function confirm() {
    if (!edit) return;
    setSaving(true);
    setError('');
    try {
      const hub = connectionManager.getHubIfConnected();
      if (!hub) throw new Error('Reconnect before changing Neo rules.');
      const result = await invokeOperation<
        { ok: true; standingRules: string[] } | { ok: false; reason: string }
      >(hub, 'neo.rule.save', edit);
      if (!result.ok) throw new Error(result.reason);
      setRules(result.standingRules);
      if ('add' in edit) setText('');
      setEdit(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save the Neo rule.');
    } finally {
      setSaving(false);
    }
  }

  function confirmation(change: RuleEdit) {
    const adding = 'add' in change;
    return (
      <div
        role="alertdialog"
        aria-label={adding ? 'Add Neo rule' : 'Remove Neo rule'}
        class="st-block bg-surface-raised"
      >
        <p class="text-[13px] text-fg-soft">
          {adding ? 'Neo will follow this rule from now on:' : 'Neo will stop following:'}
        </p>
        <p class="whitespace-pre-wrap break-words border-l-2 border-line-strong pl-3 text-[13px] text-fg">
          {adding ? change.add[0] : change.remove[0]}
        </p>
        {error ? <p class="text-xs text-danger">{error}</p> : null}
        <div class="flex justify-end gap-2">
          <Button variant="secondary" size="sm" disabled={saving} onClick={() => setEdit(null)}>
            Cancel
          </Button>
          <Button
            variant={adding ? 'primary' : 'danger'}
            size="sm"
            disabled={saving}
            onClick={confirm}
          >
            {adding ? 'Add' : 'Remove'}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div role="region" aria-label="Neo standing rules">
      <SettingsSection
        title="Standing rules"
        description="Lasting instructions Neo follows in every conversation. Each change is confirmed and saved one rule at a time."
        actions={
          <span class="text-xs text-fg-faint">
            {rules.length} of {NEO_STANDING_RULES_MAX} rules
          </span>
        }
      >
        {rules.length > 0 && (
          <ol class="st-group">
            {rules.map((saved, index) => (
              <li key={saved}>
                <div class="st-trow items-start">
                  <span class="w-5 shrink-0 text-xs font-medium leading-6 text-fg-faint">
                    {index + 1}.
                  </span>
                  <span class="min-w-0 flex-1 whitespace-pre-wrap break-words text-[13px] leading-6 text-fg-soft">
                    {saved}
                  </span>
                  <Button
                    variant="secondary"
                    size="xs"
                    disabled={busy}
                    aria-label={`Remove Neo rule ${index + 1}`}
                    onClick={() => ask({ remove: [saved] })}
                  >
                    Remove
                  </Button>
                </div>
                {edit && 'remove' in edit && edit.remove[0] === saved ? (
                  <div class="border-t border-line">{confirmation(edit)}</div>
                ) : null}
              </li>
            ))}
          </ol>
        )}
        <SettingsGroup>
          {rules.length === 0 && (
            <SettingsBlock>
              <p class="text-xs text-fg-faint">No standing rules saved.</p>
            </SettingsBlock>
          )}
          {edit && 'remove' in edit && !rules.includes(edit.remove[0]) ? confirmation(edit) : null}
          <SettingsBlock>
            <textarea
              aria-label="New Neo rule"
              rows={2}
              class="w-full rounded-md border border-line bg-surface px-2.5 py-1.5 text-[13px] text-fg focus:border-accent focus:outline-none"
              placeholder="Add one rule, e.g. Open every PR from a fresh worktree."
              value={text}
              disabled={edit !== null}
              onInput={(event) => setText(event.currentTarget.value)}
            />
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span
                class={`text-xs ${rule.length > NEO_STANDING_RULE_MAX_CHARS ? 'text-danger' : 'text-fg-faint'}`}
              >
                {rule.length} / {NEO_STANDING_RULE_MAX_CHARS} characters
              </span>
              <Button
                size="sm"
                disabled={
                  busy || !rule || rule.length > NEO_STANDING_RULE_MAX_CHARS || Boolean(problem)
                }
                onClick={() => ask({ add: [rule] })}
              >
                Add rule
              </Button>
            </div>
            {rule && problem ? <p class="text-xs text-warning">{problem}</p> : null}
          </SettingsBlock>
          {edit && 'add' in edit ? confirmation(edit) : null}
        </SettingsGroup>
      </SettingsSection>
    </div>
  );
}
