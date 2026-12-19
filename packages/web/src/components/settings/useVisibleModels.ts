import { MODEL_LIST_REQUEST_TIMEOUT_MS, type CuratedModel } from '@hyperneo/shared/provider';
import { useEffect, useState } from 'preact/hooks';
import { listProviderRemoteModels } from '../../lib/api-helpers.ts';
import { connectionManager } from '../../lib/connection-manager.ts';
import { toast } from '../../lib/toast.ts';
import { mergeProviderConfig, readCuratedModels, saveProviderConfig } from './provider-config.ts';
import type { EnrichedProvider } from './provider-status.ts';

const CONFIG_LIMIT = 64 * 1024;

interface ListedModel {
  id?: unknown;
  display_name?: unknown;
  provider?: unknown;
}

export interface ModelsDraft {
  key: string;
  models: CuratedModel[];
  ids: ReadonlySet<string>;
}

interface Discovery {
  models: CuratedModel[];
  unlistedIds: ReadonlySet<string>;
  error: string | null;
}

function mergeModels(lists: ReadonlyArray<readonly CuratedModel[]>): CuratedModel[] {
  const merged = new Map<string, CuratedModel>();
  for (const { id, name } of lists.flat()) {
    const known = merged.get(id)?.name ?? name;
    merged.set(id, { id, ...(known ? { name: known } : {}) });
  }
  return [...merged.values()];
}

async function listDaemonModels(
  providerId: string,
  options: { useCache?: boolean }
): Promise<CuratedModel[]> {
  const hub = connectionManager.getHubIfConnected();
  if (!hub) throw new Error('Not connected');
  const reply = await hub.request<{ models?: ListedModel[] }>('models.list', options, {
    timeout: MODEL_LIST_REQUEST_TIMEOUT_MS,
  });
  return (reply.models ?? []).flatMap((model) =>
    model.provider === providerId && typeof model.id === 'string'
      ? [
          {
            id: model.id,
            ...(typeof model.display_name === 'string' ? { name: model.display_name } : {}),
          },
        ]
      : []
  );
}

async function discoverModels(provider: EnrichedProvider): Promise<Discovery> {
  const curated = readCuratedModels(provider) ?? [];
  try {
    const remote = await listProviderRemoteModels(provider.id, {
      ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
      force: true,
    });
    const listed = mergeModels([curated, remote.models]);
    const cached = await listDaemonModels(provider.providerId, { useCache: true }).catch(() => []);
    const listedIds = new Set(listed.map(({ id }) => id));
    return {
      models: mergeModels([listed, cached]),
      unlistedIds: new Set(cached.map(({ id }) => id).filter((id) => !listedIds.has(id))),
      error: null,
    };
  } catch (err) {
    return {
      models: curated,
      unlistedIds: new Set(),
      error: err instanceof Error ? err.message : 'Could not load the models',
    };
  }
}

export function useVisibleModels({
  provider,
  draft: stored,
  onDraft,
  onSaved,
}: {
  provider: EnrichedProvider;
  draft: ModelsDraft | undefined;
  onDraft: (draft: ModelsDraft | undefined) => void;
  onSaved: () => Promise<void>;
}) {
  const [discovery, setDiscovery] = useState<Discovery | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const { configJson, baseUrl, available, isEnabled } = provider;
  const key = JSON.stringify([configJson, baseUrl, available, isEnabled]);
  const source = JSON.stringify([
    mergeProviderConfig(provider, { models: undefined }),
    baseUrl,
    available,
    isEnabled,
  ]);
  const draft = stored?.key === key ? stored : undefined;

  useEffect(() => {
    setLoading(isEnabled);
    if (!isEnabled) return;
    let current = true;
    void discoverModels(provider).then((found) => {
      if (!current) return;
      setDiscovery(found);
      setLoading(false);
    });
    return () => {
      current = false;
    };
  }, [provider.id, source, attempt]);

  const curated = readCuratedModels(provider);
  const models = mergeModels([discovery?.models ?? [], curated ?? [], draft?.models ?? []]);
  const saved = new Set(
    (curated ?? models.filter(({ id }) => !discovery?.unlistedIds.has(id))).map(({ id }) => id)
  );
  const checked = draft?.ids ?? saved;
  const dirty = checked.size !== saved.size || [...checked].some((id) => !saved.has(id));

  const choose = (ids: readonly string[], visible: boolean) => {
    const next = new Set(checked);
    for (const id of ids) {
      if (visible) next.add(id);
      else next.delete(id);
    }
    onDraft({ key, models, ids: next });
  };

  const save = async () => {
    const chosen = models.filter(({ id }) => checked.has(id));
    if (mergeProviderConfig(provider, { models: chosen }).length > CONFIG_LIMIT) {
      toast.error('Too many models to save. Choose fewer.');
      return;
    }
    setSaving(true);
    try {
      await saveProviderConfig(provider.id, { models: chosen });
      onDraft(undefined);
      const shown = await listDaemonModels(provider.providerId, {}).catch(() => null);
      const shownIds = new Set(shown?.map(({ id }) => id));
      const applied =
        shown !== null &&
        (!isEnabled ||
          (shownIds.size === chosen.length && chosen.every(({ id }) => shownIds.has(id))));
      if (applied) toast.success('Models saved');
      else toast.warning('Models saved, but the model list has not caught up yet.');
      await onSaved();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save the models');
    } finally {
      setSaving(false);
    }
  };

  return {
    models,
    checked,
    dirty,
    loading,
    saving,
    error: discovery?.error ?? null,
    choose,
    discard: () => onDraft(undefined),
    refresh: () => setAttempt((count) => count + 1),
    save,
  };
}
