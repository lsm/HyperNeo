import { useEffect, useState } from 'preact/hooks';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoPackSetting } from '@hyperneo/shared/types/neo-snapshot';
import { connectionManager } from '../../lib/connection-manager';
import { invokeOperation } from '../../lib/operations.ts';
import { locale } from '../../lib/i18n/index.ts';
import { SettingsGroup, SettingsRow, SettingsSection } from './SettingsSection.tsx';
import { useNeoLanguageSetting } from '../../neo/useNeoLanguageSetting.ts';

type Label = readonly [string, string];
type PackLabel = { en: string; 'zh-Hans': string };
type Field = { label: PackLabel; valueLabels: Record<string, PackLabel> };
const global = { kind: 'global', key: '' } as const;
const text = (label: Label) => label[locale.value === 'zh-Hans' ? 1 : 0];
const globalValues = (superpipe({})('pack.settings-values') as PipelineAPI)
  .input(['rows', 'pack'])
  .pipe(
    (rows: NeoPackSetting[], pack: string) =>
      Object.fromEntries(
        rows
          .filter((row) => row.pack === pack && row.scope.kind === 'global' && row.scope.key === '')
          .map((row) => [row.key, row.value])
      ),
    ['rows', 'pack'],
    'values'
  )
  .end('values') as (rows: NeoPackSetting[], pack: string) => Record<string, unknown>;

function EnumPackSettings({ pack, title }: { pack: string; title: Label }) {
  const [rows, setRows] = useState<NeoPackSetting[] | null>(null);
  const [fields, setFields] = useState<Record<string, Field>>({});
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const values = globalValues(rows ?? [], pack);
  const invoke = async <T,>(name: Parameters<typeof invokeOperation>[1], input: unknown) => {
    const hub = connectionManager.getHubIfConnected();
    if (!hub)
      throw new Error(
        text(['Reconnect before changing pack preferences.', '请重新连接后再修改偏好。'])
      );
    return invokeOperation<T>(hub, name, input);
  };
  useEffect(() => {
    invoke<{ preferences: NeoPackSetting[]; declarations?: Record<string, Field> }>(
      'pack.preferences.list',
      { pack }
    )
      .then((result) => {
        setFields(result.declarations ?? {});
        setRows(result.preferences);
      })
      .catch((cause) => setError(String(cause)));
  }, [pack]);
  async function save(key: string, value: string) {
    setSaving(true);
    setError('');
    try {
      const address = { pack, scope: global, key };
      const result = await invoke<{ ok: boolean; reason?: string }>('pack.preferences.set', {
        ...address,
        value,
      });
      if (!result.ok) throw new Error(result.reason);
      const { preference } = await invoke<{ preference: NeoPackSetting | null }>(
        'pack.preferences.get',
        address
      );
      if (!preference || globalValues([preference], pack)[key] !== value)
        throw new Error(text(['The saved value did not read back.', '未能确认保存的值。']));
      setRows((current) => [...(current ?? []).filter((row) => row.key !== key), preference]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  }
  return (
    <section aria-label={text(title)}>
      <SettingsSection
        title={text(title)}
        description={text([
          'Choose what the user does and what Neo does. This also covers the workers Neo starts. If a setting has not been changed, Neo may check with the user the first time it matters.',
          '选择哪些事由用户自己做，哪些交给 Neo。Neo 派出的工作会话也按这里的设置做。没改过的项目，第一次用到时 Neo 可能会先问用户。',
        ])}
      >
        {error && (
          <p role="alert" class="px-1 text-xs text-danger">
            {error}
          </p>
        )}
        {rows === null ? (
          <p class="px-1 text-xs text-fg-faint">{text(['Loading…', '加载中…'])}</p>
        ) : (
          <SettingsGroup>
            {Object.entries(fields).map(([key, field]) => (
              <SettingsRow
                key={key}
                label={field.label[locale.value === 'zh-Hans' ? 'zh-Hans' : 'en']}
              >
                <select
                  aria-label={field.label[locale.value === 'zh-Hans' ? 'zh-Hans' : 'en']}
                  class="st-select"
                  disabled={saving}
                  value={String(values[key] ?? Object.keys(field.valueLabels)[0] ?? '')}
                  onChange={(event) => void save(key, event.currentTarget.value)}
                >
                  {Object.keys(field.valueLabels).length === 0 && (
                    <option value="" disabled>
                      {text(['Not set', '未设置'])}
                    </option>
                  )}
                  {Object.entries(field.valueLabels).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label[locale.value === 'zh-Hans' ? 'zh-Hans' : 'en']}
                    </option>
                  ))}
                </select>
              </SettingsRow>
            ))}
          </SettingsGroup>
        )}
      </SettingsSection>
    </section>
  );
}

export function DelegationSettings() {
  useNeoLanguageSetting();
  return (
    <EnumPackSettings
      pack="delegation"
      title={['What Neo may do for the user', 'Neo 可以替用户做什么']}
    />
  );
}
