import type { SDKControlGetContextUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import type {
  ContextAPIUsage,
  ContextCategoryBreakdown,
  ContextInfo,
  ContextMessageBreakdown,
  ModelInfo,
} from '@hyperneo/shared';
import { AUTO_COMPACT_PERCENT_MAX, resolveAutoCompactPercent } from '@hyperneo/shared';
import { Logger } from '../logger.ts';
import {
  captureContextCatalogGuard,
  getModelInfo,
  recordObservedContextWindow,
} from '../model-service.js';
import { scaledAutoCompactWindow } from './context-budget-decision.ts';
import type { QueryLike } from './query-like.ts';
import {
  buildProviderSettings,
  NATIVE_CONTEXT_WINDOW_PROVIDER_IDS,
} from './query-options-builder.js';

type ContextMetadata =
  | (Pick<
      ModelInfo,
      | 'id'
      | 'alias'
      | 'sdkModelIds'
      | 'contextWindow'
      | 'preferContextWindowMetadata'
      | 'autoCompactPercent'
      | 'provider'
    > & { autoCompactPercentOverride?: number })
  | null
  | undefined;

const NATIVE_CONTEXT_WINDOW_PROVIDERS = new Set(['anthropic', 'anthropic-copilot']);

const SDK_GENERIC_MODEL_IDS = new Set(['default', 'haiku', 'sonnet', 'opus']);
const ONE_MILLION_CONTEXT_WINDOW = 1_000_000;
const ONE_MILLION_MODEL_SUFFIX = /\[1m\]$/i;

function normalizeModelId(modelId: string): string {
  return modelId.replace(/(\[1m\])+$/, '[1m]');
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function isAutocompactCategory(name: string): boolean {
  return name.toLowerCase().includes('autocompact');
}

function resolveDisplayModel(
  responseModel: string | undefined,
  modelMetadata: ContextMetadata,
  matchesSdkModelId: boolean,
  sdkCapacity: number | undefined
): string | undefined {
  if (!responseModel) return undefined;
  if (matchesSdkModelId && modelMetadata?.id) return modelMetadata.id;
  const metadataCapacity = positiveInteger(modelMetadata?.contextWindow);
  const isOneMillionWindow =
    metadataCapacity === ONE_MILLION_CONTEXT_WINDOW || sdkCapacity === ONE_MILLION_CONTEXT_WINDOW;
  if (ONE_MILLION_MODEL_SUFFIX.test(responseModel) && !isOneMillionWindow) {
    return responseModel.replace(ONE_MILLION_MODEL_SUFFIX, '');
  }
  return responseModel;
}

export class ContextFetcher {
  private logger: Logger;

  private inFlightUsage: Promise<SDKControlGetContextUsageResponse> | null = null;

  private inFlightUsageStartedAt = 0;

  private usageRequestStaleMs = 10_000;

  overrideUsageRequestStaleMsForTest(ms: number): void {
    this.usageRequestStaleMs = ms;
  }

  constructor(private sessionId: string) {
    this.logger = new Logger(`ContextFetcher ${sessionId}`);
  }

  private static readonly CAPACITY_MISMATCH_WARN_FRACTION = 0.1;

  async fetch(
    query: QueryLike | null,
    modelMetadata?: ContextMetadata,
    cacheKey: string = 'global'
  ): Promise<ContextInfo | null> {
    if (!query?.getContextUsage) return null;
    if (this.inFlightUsage && Date.now() - this.inFlightUsageStartedAt < this.usageRequestStaleMs) {
      return null;
    }

    const catalogIsCurrent = captureContextCatalogGuard(cacheKey);
    let request: Promise<SDKControlGetContextUsageResponse>;
    try {
      request = query.getContextUsage({ detail: 'summary' });
    } catch (error) {
      this.logger.warn('query.getContextUsage() failed:', error);
      return null;
    }
    this.inFlightUsage = request;
    this.inFlightUsageStartedAt = Date.now();
    request
      .catch(() => {})
      .finally(() => {
        if (this.inFlightUsage === request) {
          this.inFlightUsage = null;
        }
      });
    try {
      const timedUsage = await ContextFetcher.withUsageTimeout(request);
      if (!timedUsage.ok) {
        if (this.inFlightUsage === request) {
          this.inFlightUsage = null;
        }
        this.logger.warn('query.getContextUsage() timed out; superseding the retained request');
        return null;
      }
      if (!catalogIsCurrent()) return null;
      const response = timedUsage.value;
      const resolvedMetadata = await ContextFetcher.resolveMetadataForResponse(
        response,
        modelMetadata,
        cacheKey
      );
      if (!catalogIsCurrent()) return null;
      const info = ContextFetcher.toContextInfo(response, resolvedMetadata);
      if (info) {
        ContextFetcher.settleCapacityMismatch(
          response,
          resolvedMetadata,
          info,
          this.logger,
          cacheKey
        );
      }
      return info;
    } catch (error) {
      this.logger.warn('query.getContextUsage() failed:', error);
      return null;
    }
  }

  private static async withUsageTimeout<T>(
    pending: Promise<T>
  ): Promise<{ ok: true; value: T } | { ok: false }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pending.then((value): { ok: true; value: T } => ({ ok: true, value })),
        new Promise<{ ok: false }>((resolve) => {
          timer = setTimeout(() => resolve({ ok: false }), 2000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private static async resolveMetadataForResponse(
    response: SDKControlGetContextUsageResponse,
    modelMetadata: ContextMetadata,
    cacheKey: string
  ): Promise<ContextMetadata> {
    const providerId = modelMetadata?.provider;
    const responseModel = response.model ? normalizeModelId(response.model) : undefined;
    if (!providerId || !responseModel) return modelMetadata;
    if (modelMetadata?.id && responseModel === normalizeModelId(modelMetadata.id)) {
      return modelMetadata;
    }
    if (
      SDK_GENERIC_MODEL_IDS.has(responseModel) &&
      !NATIVE_CONTEXT_WINDOW_PROVIDERS.has(providerId)
    ) {
      return modelMetadata;
    }

    const responseMetadata = await getModelInfo(responseModel, cacheKey, providerId);
    return responseMetadata && modelMetadata?.autoCompactPercentOverride !== undefined
      ? {
          ...responseMetadata,
          autoCompactPercent: modelMetadata.autoCompactPercentOverride,
          autoCompactPercentOverride: modelMetadata.autoCompactPercentOverride,
        }
      : (responseMetadata ?? modelMetadata);
  }

  private static settleCapacityMismatch(
    response: SDKControlGetContextUsageResponse,
    modelMetadata: ContextMetadata,
    info: ContextInfo,
    logger: Logger,
    cacheKey: string
  ): void {
    const providerId = modelMetadata?.provider;
    if (!providerId || !NATIVE_CONTEXT_WINDOW_PROVIDER_IDS.includes(providerId)) return;
    if (modelMetadata?.autoCompactPercentOverride !== undefined) return;
    const metadataCapacity = positiveInteger(modelMetadata?.contextWindow);
    if (!metadataCapacity) return;
    const sdkCapacity = positiveInteger(response.maxTokens);
    if (!sdkCapacity) return;
    const larger = Math.max(sdkCapacity, metadataCapacity);
    if (larger <= 0) return;
    const mismatch = Math.abs(sdkCapacity - metadataCapacity) / larger;
    if (mismatch <= ContextFetcher.CAPACITY_MISMATCH_WARN_FRACTION) return;
    if (modelMetadata?.preferContextWindowMetadata !== true) {
      ContextFetcher.reconcileContextWindow(providerId, modelMetadata, info, logger, cacheKey);
      return;
    }
    logger.warn(
      `Context capacity mismatch: SDK reports ${sdkCapacity} tokens for ` +
        `model=${response.model ?? '<unknown>'} but metadata declares ` +
        `${metadataCapacity} tokens (mismatch ${(mismatch * 100).toFixed(1)}%). ` +
        `Display will use metadata; SDK auto-compact may fire at the wrong threshold. ` +
        `Check PP() model recognition and CLAUDE_CODE_AUTO_COMPACT_WINDOW env var.`
    );
  }

  private static reconcileContextWindow(
    providerId: string,
    modelMetadata: ContextMetadata,
    info: ContextInfo,
    logger: Logger,
    cacheKey: string
  ): void {
    const modelId = modelMetadata?.id;
    const observedCapacity = positiveInteger(info.totalCapacity);
    if (!modelId || !observedCapacity) return;
    if (!recordObservedContextWindow(providerId, modelId, observedCapacity, cacheKey)) return;
    logger.info(
      `Adopted SDK context capacity ${observedCapacity} tokens for ` +
        `provider=${providerId} model=${modelId}, replacing stale metadata ` +
        `${modelMetadata?.contextWindow} tokens.`
    );
  }

  static toContextInfo(
    response: SDKControlGetContextUsageResponse,
    modelMetadata?: ContextMetadata
  ): ContextInfo {
    const breakdown: Record<string, ContextCategoryBreakdown> = {};
    const sdkRawCapacity = positiveInteger(response.rawMaxTokens);
    const sdkCapacity = positiveInteger(response.maxTokens);
    const rawResponseModel = response.model || undefined;
    const responseModel = rawResponseModel ? normalizeModelId(rawResponseModel) : undefined;
    const isNativeProvider =
      modelMetadata?.provider && NATIVE_CONTEXT_WINDOW_PROVIDERS.has(modelMetadata.provider);
    const isGenericSdkModel = responseModel ? SDK_GENERIC_MODEL_IDS.has(responseModel) : false;
    const sdkModelIds = modelMetadata?.sdkModelIds;
    const matchesSdkModelId =
      responseModel && sdkModelIds ? sdkModelIds.includes(responseModel) : false;
    const metadataMatchesResponse =
      !responseModel ||
      modelMetadata?.id === responseModel ||
      modelMetadata?.alias === responseModel ||
      matchesSdkModelId ||
      (!isNativeProvider && isGenericSdkModel);
    const metadataCapacity = metadataMatchesResponse
      ? positiveInteger(modelMetadata?.contextWindow)
      : undefined;
    const metadataCapacityAny = positiveInteger(modelMetadata?.contextWindow);
    const overrideArmed =
      modelMetadata?.autoCompactPercentOverride !== undefined && metadataCapacity !== undefined;
    const shouldPreferMetadata = modelMetadata?.preferContextWindowMetadata ?? !isNativeProvider;
    const hasStaleOneMillionSuffix =
      responseModel &&
      ONE_MILLION_MODEL_SUFFIX.test(responseModel) &&
      sdkCapacity !== undefined &&
      sdkCapacity < ONE_MILLION_CONTEXT_WINDOW;
    const sdkCapacityValue = hasStaleOneMillionSuffix
      ? sdkCapacity
      : (sdkRawCapacity ?? sdkCapacity);
    const sdkOverreporting =
      shouldPreferMetadata &&
      metadataCapacityAny !== undefined &&
      sdkCapacityValue !== undefined &&
      sdkCapacityValue > metadataCapacityAny;
    const sdkCapacityUnavailable =
      shouldPreferMetadata &&
      metadataCapacityAny !== undefined &&
      (sdkCapacityValue === undefined || sdkCapacityValue === 0);
    const useMetadata =
      overrideArmed ||
      (shouldPreferMetadata && metadataCapacity) ||
      sdkOverreporting ||
      sdkCapacityUnavailable;
    const capacity = useMetadata
      ? (metadataCapacityAny ?? 0)
      : (sdkCapacityValue ?? metadataCapacity ?? 0);
    for (const category of response.categories ?? []) {
      if (isAutocompactCategory(category.name)) continue;

      const percent = capacity > 0 ? Math.round((category.tokens / capacity) * 1000) / 10 : null;
      breakdown[category.name] = {
        tokens: category.tokens,
        percent,
      };
    }

    const usageEntries = Object.entries(breakdown)
      .filter(([name]) => !name.toLowerCase().includes('free space'))
      .map(([name, data]) => ({ name, tokens: data.tokens }));
    const totalUsageTokens = usageEntries.reduce((sum, entry) => sum + entry.tokens, 0);
    if (totalUsageTokens > 0) {
      const scaleFactor = response.totalTokens / totalUsageTokens;
      let normalizedSum = 0;
      for (const entry of usageEntries) {
        entry.tokens = Math.round(entry.tokens * scaleFactor);
        normalizedSum += entry.tokens;
      }
      const roundingError = response.totalTokens - normalizedSum;
      if (roundingError !== 0 && usageEntries.length > 0) {
        const largestEntry = usageEntries.reduce((max, entry) =>
          entry.tokens > max.tokens ? entry : max
        );
        largestEntry.tokens += roundingError;
      }
      for (const entry of usageEntries) {
        breakdown[entry.name] = {
          tokens: entry.tokens,
          percent: capacity > 0 ? Math.round((entry.tokens / capacity) * 1000) / 10 : null,
        };
      }
    }

    const autoCompactReservedTokens = (response.categories ?? []).find((category) =>
      isAutocompactCategory(category.name)
    )?.tokens;
    const armedAutoCompactWindow =
      (useMetadata || modelMetadata?.autoCompactPercentOverride !== undefined) &&
      modelMetadata?.provider &&
      positiveInteger(modelMetadata.contextWindow)
        ? buildProviderSettings(
            modelMetadata.provider,
            modelMetadata.autoCompactPercentOverride !== undefined
              ? capacity
              : modelMetadata.contextWindow,
            modelMetadata.id,
            modelMetadata.autoCompactPercent,
            modelMetadata.autoCompactPercentOverride
          )?.autoCompactWindow
        : undefined;
    const thresholdCapacity = armedAutoCompactWindow ?? capacity;

    if (
      useMetadata &&
      capacity > 0 &&
      (sdkCapacityValue !== capacity || thresholdCapacity !== capacity)
    ) {
      const reservedTokens =
        typeof autoCompactReservedTokens === 'number' && autoCompactReservedTokens > 0
          ? autoCompactReservedTokens
          : 0;
      const nonFreeSpaceTokens = Object.entries(breakdown)
        .filter(([name]) => !name.toLowerCase().includes('free space'))
        .reduce((sum, [, data]) => sum + data.tokens, 0);
      const freeSpaceKey = Object.keys(breakdown).find((name) =>
        name.toLowerCase().includes('free space')
      );
      if (freeSpaceKey) {
        const correctedTokens = Math.max(
          0,
          thresholdCapacity - reservedTokens - nonFreeSpaceTokens
        );
        breakdown[freeSpaceKey] = {
          tokens: correctedTokens,
          percent: Math.round((correctedTokens / capacity) * 1000) / 10,
        };
      }
    }

    const apiUsage: ContextAPIUsage | undefined = response.apiUsage
      ? {
          inputTokens: response.apiUsage.input_tokens,
          outputTokens: response.apiUsage.output_tokens,
          cacheReadTokens: response.apiUsage.cache_read_input_tokens,
          cacheCreationTokens: response.apiUsage.cache_creation_input_tokens,
        }
      : undefined;

    const messageBreakdown: ContextMessageBreakdown | undefined = response.messageBreakdown
      ? {
          toolCallTokens: response.messageBreakdown.toolCallTokens,
          toolResultTokens: response.messageBreakdown.toolResultTokens,
          attachmentTokens: response.messageBreakdown.attachmentTokens,
          assistantMessageTokens: response.messageBreakdown.assistantMessageTokens,
          userMessageTokens: response.messageBreakdown.userMessageTokens,
          redirectedContextTokens: response.messageBreakdown.redirectedContextTokens,
          unattributedTokens: response.messageBreakdown.unattributedTokens,
          toolCallsByType: response.messageBreakdown.toolCallsByType,
          attachmentsByType: response.messageBreakdown.attachmentsByType,
        }
      : undefined;

    const percentUsed =
      capacity > 0
        ? Math.min(100, Math.max(0, Math.round((response.totalTokens / capacity) * 100)))
        : Math.max(0, Math.round(response.percentage));
    const rawSdkAutoCompactThreshold = response.autoCompactThreshold;
    let autoCompactThreshold = rawSdkAutoCompactThreshold;
    if (
      typeof autoCompactReservedTokens === 'number' &&
      autoCompactReservedTokens > 0 &&
      thresholdCapacity > 0 &&
      autoCompactReservedTokens < thresholdCapacity
    ) {
      autoCompactThreshold = thresholdCapacity - autoCompactReservedTokens;
    } else if (
      typeof autoCompactThreshold === 'number' &&
      capacity > 0 &&
      response.maxTokens > 0 &&
      response.maxTokens !== capacity &&
      Math.abs(autoCompactThreshold - Math.floor(response.maxTokens * 0.9)) <= 1
    ) {
      autoCompactThreshold = Math.floor(capacity * 0.9);
    }
    const enforcementProvider = modelMetadata?.provider;
    let daemonBackstopActive = false;
    if (
      enforcementProvider &&
      (!NATIVE_CONTEXT_WINDOW_PROVIDER_IDS.includes(enforcementProvider) ||
        modelMetadata?.autoCompactPercentOverride !== undefined)
    ) {
      const effectivePercent = resolveAutoCompactPercent(modelMetadata?.autoCompactPercent);
      const budgetThreshold = scaledAutoCompactWindow(capacity, modelMetadata?.autoCompactPercent);
      const rawThresholdKnown =
        typeof rawSdkAutoCompactThreshold === 'number' &&
        Number.isFinite(rawSdkAutoCompactThreshold) &&
        rawSdkAutoCompactThreshold > 0;
      if (
        budgetThreshold !== undefined &&
        budgetThreshold > 0 &&
        budgetThreshold <= capacity &&
        effectivePercent < AUTO_COMPACT_PERCENT_MAX &&
        (response.isAutoCompactEnabled === false ||
          !rawThresholdKnown ||
          rawSdkAutoCompactThreshold > budgetThreshold)
      ) {
        autoCompactThreshold = budgetThreshold;
        daemonBackstopActive = true;
        const freeSpaceKey = Object.keys(breakdown).find((name) =>
          name.toLowerCase().includes('free space')
        );
        if (freeSpaceKey) {
          const nonFreeSpaceTokens = Object.entries(breakdown)
            .filter(([name]) => !name.toLowerCase().includes('free space'))
            .reduce((sum, [, data]) => sum + data.tokens, 0);
          const correctedTokens = Math.max(0, autoCompactThreshold - nonFreeSpaceTokens);
          breakdown[freeSpaceKey] = {
            tokens: correctedTokens,
            percent: capacity > 0 ? Math.round((correctedTokens / capacity) * 1000) / 10 : null,
          };
        }
      }
    }

    const resolvedModel = resolveDisplayModel(
      responseModel,
      modelMetadata,
      matchesSdkModelId,
      sdkCapacity
    );

    return {
      model: resolvedModel ?? null,
      totalUsed: response.totalTokens,
      totalCapacity: capacity,
      percentUsed,
      breakdown,
      apiUsage,
      autoCompactThreshold,
      sdkAutoCompactThreshold: rawSdkAutoCompactThreshold,
      autoCompactPercent: modelMetadata?.autoCompactPercent,
      autoCompactPercentOverride: modelMetadata?.autoCompactPercentOverride,
      daemonBackstopActive,
      isAutoCompactEnabled: response.isAutoCompactEnabled,
      messageBreakdown,
      lastUpdated: Date.now(),
      source: 'sdk-get-context-usage',
    };
  }
}
