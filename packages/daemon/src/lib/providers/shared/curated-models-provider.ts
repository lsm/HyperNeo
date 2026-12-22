import type { ModelInfo } from '@hyperneo/shared';
import type { CuratedModel } from '@hyperneo/shared/provider';
import { ApiKeyProvider } from './api-key-provider.ts';
import { ProviderDiscoveryCache } from './discovery-cache.js';

export abstract class CuratedModelsProvider extends ApiKeyProvider {
  protected readonly discoveryCache = new ProviderDiscoveryCache();
  private curatedModels: CuratedModel[] | undefined;

  protected abstract discoveryFingerprint(): string;
  protected abstract toRemoteModelInfo(model: { id: string; name?: string }): ModelInfo | null;
  abstract ownsModel(modelId: string): boolean;

  clearModelCache(): void {
    this.discoveryCache.clear();
  }

  setCuratedModels(models: CuratedModel[] | undefined): void {
    this.curatedModels = models;
  }

  isCuratedModelVisible(modelId: string): boolean {
    const discovered = this.discoveryCache.get(this.discoveryFingerprint());
    return !discovered?.length || discovered.some((model) => model.id === modelId);
  }

  protected cachedModels(knownModels: ModelInfo[]): ModelInfo[] | null {
    const discovered = this.discoveryCache.get(this.discoveryFingerprint());
    if (discovered?.length) return discovered;
    return this.curatedModels?.length ? this.mergeCuratedModels(knownModels) : null;
  }

  protected mergeCuratedModels(models: ModelInfo[]): ModelInfo[] {
    const merged = new Map(models.map((model) => [model.id, model]));
    for (const { id, name } of this.curatedModels ?? []) {
      const info = this.ownsModel(id) ? this.toRemoteModelInfo({ id, name }) : null;
      if (info && !merged.has(info.id)) merged.set(info.id, info);
    }
    return [...merged.values()];
  }
}
