import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { NeoPackSetting } from '@hyperneo/shared/types/neo-snapshot';
import { connectionManager } from '../../lib/connection-manager';
import { invokeOperation } from '../../lib/operations.ts';
import { locale } from '../../lib/i18n/index.ts';
import { cn } from '../../lib/utils.ts';
import { GitHubPollingSettings } from './GitHubPollingSettings.tsx';
import { SettingsGroup, SettingsSection } from './SettingsSection.tsx';

type Scope = { kind: 'global' | 'repo'; key: string };
type Key = 'mergePolicy' | 'reviewBot' | 'humanSignoff' | 'watchedRepos' | `wait.${string}`;
type SaveStatus = 'saving' | 'saved' | 'error';
type Declaration = {
  label: { en: string; 'zh-Hans': string };
  type?: { min?: number; max?: number };
  default?: unknown;
};
const text = (en: string, zh: string) => (locale.value === 'zh-Hans' ? zh : en);
const isWait = (key: string): key is `wait.${string}` => key.startsWith('wait.');

const MERGE_POLICIES = [
  ['review_bot', 'CI and review bot approval'],
  ['ci_only', 'CI passes'],
  ['human', 'Human approval'],
] as const;
const GLOBAL: Scope = { kind: 'global', key: '' };
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const lines = (value: string) =>
  value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
const commitOnEnter = (event: KeyboardEvent) => {
  if (event.key === 'Enter') (event.currentTarget as HTMLInputElement).blur();
};

function StatusMark({ status }: { status?: SaveStatus }) {
  if (!status) return null;
  return (
    <span
      data-save-status={status}
      class={cn(
        'text-xs',
        status === 'saved' && 'text-success',
        status === 'error' && 'text-danger',
        status === 'saving' && 'text-fg-faint'
      )}
    >
      {status === 'saving'
        ? text('Saving…', '保存中…')
        : status === 'saved'
          ? text('Saved', '已保存')
          : text('Not saved', '未保存')}
    </span>
  );
}

const sameScope = (a: NeoPackSetting['scope'], b: Scope) =>
  a.kind === b.kind && a.key.toLowerCase() === b.key.toLowerCase();

function hub() {
  const current = connectionManager.getHubIfConnected();
  if (!current) throw new Error('Reconnect before changing Coding pack settings.');
  return current;
}

function WaitField({
  label,
  state,
  saved,
  own,
  range: { min = 1, max = Infinity },
  status,
  save,
}: {
  label: string;
  state: string;
  saved: string;
  own: boolean;
  range: NonNullable<Declaration['type']>;
  status?: SaveStatus;
  save: (value: number) => void;
}) {
  const [draft, setDraft] = useState(saved);
  const [edited, setEdited] = useState(false);
  const value = Number(draft);
  const valid = Number.isInteger(value) && value >= min && value <= max;
  return (
    <div role="group" aria-label={label} class="st-row">
      <div class="min-w-0">
        <div class="flex items-baseline gap-2">
          <span class="text-sm text-fg">{label}</span>
          <StatusMark status={status} />
        </div>
        <div data-state class="break-words text-xs text-fg-faint">
          {valid
            ? state
            : text(`Enter a whole number from ${min} to ${max}`, `请填 ${min} 到 ${max} 的整数`)}
        </div>
      </div>
      <div class="flex shrink-0 items-center gap-2">
        <input
          type="number"
          inputMode="numeric"
          min={min}
          max={max}
          step={1}
          aria-label={label}
          aria-invalid={!valid}
          class="w-20 rounded border border-line bg-surface px-2 py-1 text-right text-sm text-fg"
          value={draft}
          disabled={status === 'saving'}
          onInput={(event) => {
            setDraft(event.currentTarget.value);
            setEdited(true);
          }}
          onKeyDown={commitOnEnter}
          onBlur={() => {
            if (valid && (draft !== saved || (!own && edited))) save(value);
          }}
        />
      </div>
    </div>
  );
}

export function CodingPackSettings() {
  const [rows, setRows] = useState<NeoPackSetting[] | null>(null);
  const [declarations, setDeclarations] = useState<Record<string, Declaration>>({});
  const [repo, setRepo] = useState('');
  const [error, setError] = useState('');
  const [status, setStatus] = useState<Record<string, SaveStatus>>({});
  const [watchDraft, setWatchDraft] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});

  async function load() {
    const result = await invokeOperation<{
      preferences: NeoPackSetting[];
      declarations?: Record<string, Declaration>;
    }>(hub(), 'pack.preferences.list', { pack: 'coding' });
    setRows(result.preferences);
    setDeclarations(result.declarations ?? {});
  }
  useEffect(() => {
    load().catch((cause) =>
      setError(cause instanceof Error ? cause.message : 'Could not load Coding pack settings.')
    );
  }, []);

  const watched = rows?.find((row) => row.key === 'watchedRepos' && sameScope(row.scope, GLOBAL));
  const savedWatches = Array.isArray(watched?.value)
    ? watched.value.filter((value): value is string => typeof value === 'string')
    : [];
  const watchText = watchDraft ?? savedWatches.join('\n');
  const repoName = repo.trim();
  const repos = [
    ...new Set([
      ...savedWatches,
      ...(rows?.filter((row) => row.scope.kind === 'repo').map((row) => row.scope.key) ?? []),
    ]),
  ];
  const scope: Scope = repoName
    ? {
        kind: 'repo',
        key: repos.find((key) => key.toLowerCase() === repoName.toLowerCase()) ?? repoName,
      }
    : GLOBAL;
  const scopeName = scope.kind === 'repo' ? scope.key : text('pack global', '全局设置');
  const notSet = text('Not set (default)', '未设置（默认）');
  const read = (key: Key, unset = notSet) => {
    const own = rows?.find((row) => row.key === key && sameScope(row.scope, scope));
    const inherited = rows?.find((row) => row.key === key && sameScope(row.scope, GLOBAL));
    const saved = own ?? inherited;
    return {
      value: saved?.value,
      own: own !== undefined,
      state: own
        ? text(`Saved for ${scopeName}`, `已保存：${scopeName}`)
        : saved
          ? text('Inherited from pack global', '沿用全局设置')
          : unset,
    };
  };
  const merge = read('mergePolicy');
  const reviewBot = read('reviewBot');
  const signoff = read('humanSignoff');
  const savedBot = typeof reviewBot.value === 'string' ? reviewBot.value : '';
  const savedGlobs = Array.isArray(signoff.value) ? signoff.value.join('\n') : '';
  const botDraft = `${scopeName}\nreviewBot\n${savedBot}`;
  const globsDraft = `${scopeName}\nhumanSignoff\n${savedGlobs}`;
  const bot = drafts[botDraft] ?? savedBot;
  const globs = drafts[globsDraft] ?? savedGlobs;
  const editDraft = (edited: string, sibling: string, text: string) =>
    setDrafts((current) => ({
      ...(current[sibling] === undefined ? {} : { [sibling]: current[sibling] }),
      [edited]: text,
    }));
  const setBot = (text: string) => editDraft(botDraft, globsDraft, text);
  const setGlobs = (text: string) => editDraft(globsDraft, botDraft, text);

  const statusKey = (key: Key, at: Scope) => `${at.kind}\n${at.key}\n${key}`;
  const statusOf = (key: Key) => status[statusKey(key, key === 'watchedRepos' ? GLOBAL : scope)];
  const mark = (key: Key, at: Scope, next: SaveStatus) =>
    setStatus((current) => ({ ...current, [statusKey(key, at)]: next }));

  async function save(key: Key, value: unknown, targetScope: Scope = scope) {
    mark(key, targetScope, 'saving');
    setError('');
    try {
      const address = { pack: 'coding', scope: targetScope, key };
      if (key === 'watchedRepos') {
        const { preference: current } = await invokeOperation<{
          preference: NeoPackSetting | null;
        }>(hub(), 'pack.preferences.get', address);
        if (JSON.stringify(current?.value ?? []) !== JSON.stringify(watched?.value ?? [])) {
          await load();
          setWatchDraft(null);
          throw new Error(
            'Watched repositories changed elsewhere. Review the refreshed list and save again.'
          );
        }
      }
      const result = await invokeOperation<{ ok: true } | { ok: false; reason: string }>(
        hub(),
        'pack.preferences.set',
        { ...address, value }
      );
      if (!result.ok) throw new Error(result.reason);
      const { preference } = await invokeOperation<{ preference: NeoPackSetting | null }>(
        hub(),
        'pack.preferences.get',
        address
      );
      if (
        !preference ||
        !sameScope(preference.scope, targetScope) ||
        JSON.stringify(preference.value) !== JSON.stringify(value)
      )
        throw new Error(
          `The saved ${key} did not read back for ${targetScope.kind === 'repo' ? targetScope.key : 'pack global'}.`
        );
      await load();
      mark(key, targetScope, 'saved');
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save the Coding pack setting.');
      mark(key, targetScope, 'error');
      return false;
    }
  }

  function field(key: Key, label: string, state: string, control: ComponentChildren) {
    return (
      <div class="st-block">
        <div role="group" aria-label={label} class="space-y-1.5">
          <div class="flex flex-wrap items-baseline justify-between gap-2">
            <span class="flex items-baseline gap-2">
              <span class="text-sm font-medium text-fg">{label}</span>
              <StatusMark status={statusOf(key)} />
            </span>
            <span data-state class="text-xs text-fg-faint">
              {state}
            </span>
          </div>
          {control}
        </div>
      </div>
    );
  }

  function waitField(
    key: `wait.${string}`,
    declaration: Declaration,
    range: NonNullable<Declaration['type']>
  ) {
    const { value, state, own } = read(key, text('Default', '默认'));
    const saved = String(value ?? declaration.default);
    return (
      <WaitField
        key={`${key} ${scopeName} ${saved}`}
        label={declaration.label[locale.value]}
        state={state}
        saved={saved}
        own={own}
        range={range}
        status={statusOf(key)}
        save={(next) => void save(key, next)}
      />
    );
  }

  const waits = Object.entries(declarations).flatMap(([key, declaration]) =>
    isWait(key) && declaration.type ? [waitField(key, declaration, declaration.type)] : []
  );
  const input = 'w-full rounded border border-line bg-surface px-2 py-1 text-sm text-fg';
  return (
    <section aria-label="Coding pack settings">
      {error ? (
        <p role="alert" class="px-1 pb-4 text-xs text-danger">
          {error}
        </p>
      ) : null}
      <SettingsSection
        title="Coding: repositories"
        description="The repositories Neo keeps an eye on. Changes save when you leave a field."
      >
        <SettingsGroup>
          {rows === null ? (
            <p class="st-block text-xs text-fg-faint">Loading…</p>
          ) : (
            field(
              'watchedRepos',
              'Watched repositories',
              '',
              <div class="space-y-1.5">
                <p class="text-xs text-fg-soft">
                  One owner/repository per line. Leave empty to watch nothing.
                </p>
                {savedWatches.length === 0 ? (
                  <p class="text-xs text-fg-soft">No repositories watched.</p>
                ) : null}
                <textarea
                  aria-label="Watched repositories"
                  rows={3}
                  class={input}
                  placeholder="owner/repository"
                  value={watchText}
                  disabled={statusOf('watchedRepos') === 'saving'}
                  onInput={(event) => setWatchDraft(event.currentTarget.value)}
                  onBlur={async () => {
                    if (watchDraft === null) return;
                    const values = [...new Set(lines(watchDraft.toLowerCase()))];
                    if (
                      (watched && sameJson(values, savedWatches)) ||
                      (await save('watchedRepos', values, GLOBAL))
                    )
                      setWatchDraft(null);
                  }}
                />
              </div>
            )
          )}
          <GitHubPollingSettings />
        </SettingsGroup>
      </SettingsSection>
      <SettingsSection
        title="Coding: merge rules"
        description="How Neo merges pull requests. Settings for a repository override pack global; a repository without its own setting uses pack global."
      >
        <SettingsGroup>
          <div class="st-block">
            <label class="block space-y-1">
              <span class="text-xs text-fg-soft">{text('Repository', '仓库')}</span>
              <input
                aria-label={text('Repository', '仓库')}
                list="coding-pack-repos"
                class={input}
                placeholder={text(
                  'owner/name — leave empty for pack global',
                  'owner/name，留空则修改全局设置'
                )}
                value={repo}
                onInput={(event) => {
                  setRepo(event.currentTarget.value);
                  setDrafts({});
                }}
              />
              <datalist id="coding-pack-repos">
                {repos.map((key) => (
                  <option key={key} value={key} />
                ))}
              </datalist>
            </label>
            <p class="text-xs text-fg-soft">
              {text(`Editing: ${scopeName}`, `正在修改：${scopeName}`)}
            </p>
          </div>
          {rows === null ? null : (
            <>
              {field(
                'mergePolicy',
                'Merge policy',
                merge.state,
                <select
                  aria-label="Merge policy"
                  class="st-select"
                  disabled={statusOf('mergePolicy') === 'saving'}
                  value={typeof merge.value === 'string' ? merge.value : ''}
                  onChange={(event) => void save('mergePolicy', event.currentTarget.value)}
                >
                  {merge.value === undefined ? (
                    <option value="" disabled>
                      {notSet}
                    </option>
                  ) : null}
                  {MERGE_POLICIES.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              )}
              {merge.value === 'review_bot'
                ? field(
                    'reviewBot',
                    'Review bot',
                    reviewBot.state,
                    <input
                      aria-label="Review bot"
                      class={input}
                      placeholder="GitHub login"
                      value={bot}
                      disabled={statusOf('reviewBot') === 'saving'}
                      onInput={(event) => setBot(event.currentTarget.value)}
                      onKeyDown={commitOnEnter}
                      onBlur={() => {
                        const edited = drafts[botDraft] !== undefined;
                        if (bot.trim() && (bot.trim() !== savedBot || (!reviewBot.own && edited)))
                          void save('reviewBot', bot.trim());
                      }}
                    />
                  )
                : null}
              {field(
                'humanSignoff',
                'Human sign-off paths or labels',
                signoff.state,
                <div class="space-y-1.5">
                  {Array.isArray(signoff.value) && signoff.value.length === 0 ? (
                    <p class="text-xs text-fg-soft">No extra human sign-off paths or labels</p>
                  ) : null}
                  <textarea
                    aria-label="Human sign-off paths or labels"
                    rows={3}
                    class={input}
                    placeholder="One path glob or label per line"
                    value={globs}
                    disabled={statusOf('humanSignoff') === 'saving'}
                    onInput={(event) => setGlobs(event.currentTarget.value)}
                    onBlur={() => {
                      if (drafts[globsDraft] === undefined) return;
                      const next = lines(globs);
                      if (
                        !signoff.own ||
                        !Array.isArray(signoff.value) ||
                        !sameJson(next, signoff.value)
                      )
                        void save('humanSignoff', next);
                    }}
                  />
                </div>
              )}
            </>
          )}
        </SettingsGroup>
      </SettingsSection>
      {rows !== null && waits.length > 0 ? (
        <SettingsSection
          title={text('Coding: pull request time limits', '写代码：拉取请求等待时限')}
          description={text(
            `How long a pull request may stay in each state before a reminder goes out. On the author's turn its worker is reminded first; otherwise Neo is told. Applies to ${scopeName}.`,
            `拉取请求在每种状态下最多等多久，超过就发提醒。轮到作者时先提醒负责的工作会话，其他情况告诉 Neo。作用于：${scopeName}。`
          )}
        >
          <SettingsGroup>{waits}</SettingsGroup>
        </SettingsSection>
      ) : null}
    </section>
  );
}
