export interface RemoteModel {
  id: string;
  name?: string;
  contextWindow?: number;
}

export function extractAzureDeploymentModel(baseUrl: string): { id: string } | null {
  const parsed = new URL(baseUrl.trim());
  const match = parsed.pathname.match(/\/openai\/deployments\/([^/]+)/i);
  if (!match) return null;
  return { id: decodeURIComponent(match[1]) };
}

const OLLAMA_SUFFIXES = [/\/api\/chat$/i, /\/api\/tags$/i];
const API_SUFFIXES = [
  /\/chat\/completions$/i,
  /\/v1\/messages\/count_tokens$/i,
  /\/v1\/messages$/i,
  /\/v1\/models$/i,
  /\/v1$/i,
];

export function buildModelListUrl(baseUrl: string, type: string): string {
  const trimmed = baseUrl.trim();
  const parsed = new URL(trimmed);
  let path = parsed.pathname.replace(/\/+$/, '');

  const [suffixes, listPath] =
    type === 'ollama-native' ? [OLLAMA_SUFFIXES, '/api/tags'] : [API_SUFFIXES, '/v1/models'];
  for (const suffix of suffixes) path = path.replace(suffix, '');
  parsed.pathname = `${path}${listPath}`;
  return parsed.toString();
}

type ListedModel = {
  id?: string;
  model?: string;
  type?: string;
  object?: string;
  name?: unknown;
  display_name?: unknown;
  context_window?: unknown;
  context_length?: unknown;
};

function ollamaModel(m: ListedModel): RemoteModel | null {
  const id = (m.name as string | undefined) || m.model;
  return id ? { id } : null;
}

function anthropicModel(m: ListedModel): RemoteModel | null {
  const { id, type, object } = m;
  if (!id) return null;
  const isModel =
    type === 'model' || object === 'model' || (object === undefined && type === undefined);
  if (!isModel) return null;
  return m.display_name ? { id, name: m.display_name as string } : { id };
}

function openAiModel(m: ListedModel): RemoteModel | null {
  const id = m.id;
  if (!id || (m.object !== undefined && m.object !== 'model')) return null;
  const name = typeof m.name === 'string' ? m.name : m.display_name;
  const contextWindow = m.context_window ?? m.context_length;
  return {
    id,
    ...(typeof name === 'string' && name ? { name } : {}),
    ...(typeof contextWindow === 'number' &&
    Number.isSafeInteger(contextWindow) &&
    contextWindow > 0
      ? { contextWindow }
      : {}),
  };
}

export function normalizeModelList(type: string, data: unknown): RemoteModel[] {
  const body = data as { models?: ListedModel[]; data?: ListedModel[] } | undefined;
  const list = (type === 'ollama-native' ? body?.models : body?.data) ?? [];
  const toModel =
    type === 'ollama-native'
      ? ollamaModel
      : type === 'anthropic-messages'
        ? anthropicModel
        : openAiModel;
  return list.map(toModel).filter((m): m is RemoteModel => m !== null);
}

const DEFAULT_REMOTE_LIST_TIMEOUT_MS = 10_000;
const DEFAULT_REMOTE_LIST_CACHE_TTL_MS = 30_000;

export interface RemoteModelListEntry {
  models: RemoteModel[];
  fetchedAt: number;
}

export interface RemoteModelListParams {
  url: string;
  type?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  force?: boolean;
  cache?: Map<string, RemoteModelListEntry>;
  cacheTtlMs?: number;
  fetchImpl?: typeof fetch;
}

function remoteModelListCacheKey(params: RemoteModelListParams): string {
  return JSON.stringify([
    params.url,
    params.type ?? 'openai-chat',
    JSON.stringify(params.headers ?? {}),
  ]);
}

export async function fetchRemoteModelList(params: RemoteModelListParams): Promise<RemoteModel[]> {
  const type = params.type ?? 'openai-chat';
  const cacheTtlMs = params.cacheTtlMs ?? DEFAULT_REMOTE_LIST_CACHE_TTL_MS;

  if (params.cache && !params.force) {
    const cached = params.cache.get(remoteModelListCacheKey(params));
    if (cached && Date.now() - cached.fetchedAt < cacheTtlMs) {
      return cached.models;
    }
  }

  const timeoutMs = params.timeoutMs ?? DEFAULT_REMOTE_LIST_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await (params.fetchImpl ?? fetch)(params.url, {
      method: 'GET',
      headers: params.headers,
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Endpoint returned HTTP ${response.status}`);
    }
    const data: unknown = await response.json();
    const models = normalizeModelList(type, data);
    params.cache?.set(remoteModelListCacheKey(params), { models, fetchedAt: Date.now() });
    return models;
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
