const USAGE_TIMEOUT_MS = 10_000;

export async function fetchUsageJson(options: {
  url: string;
  headers: Record<string, string>;
  providerName: string;
  fetchImpl: typeof fetch;
}): Promise<unknown> {
  const { url, headers, providerName, fetchImpl } = options;
  let response: Response;
  try {
    response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(USAGE_TIMEOUT_MS) });
  } catch {
    throw new Error(`${providerName} usage request failed.`);
  }
  if (response.status === 403) return null;
  if (!response.ok) {
    throw new Error(`${providerName} usage request failed with status ${response.status}.`);
  }
  const payload: unknown = await response.json().catch(() => null);
  if (payload === null) throw new Error(`${providerName} usage response was malformed.`);
  return payload;
}
