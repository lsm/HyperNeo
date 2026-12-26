export const GITHUB_API_BASE = 'https://api.github.com';
export const GITHUB_POLL_REQUEST_TIMEOUT_MS = 30_000;

export class GitHubApiError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export function gitHubPollingHeaders(token: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'HyperNeo-Space-GitHub/1.0',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}
