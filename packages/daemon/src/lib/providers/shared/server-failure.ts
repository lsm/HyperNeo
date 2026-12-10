import { MODEL_SERVER_FAILED } from '@hyperneo/shared/provider/error-taxonomy';

const MAX_DETAIL_LENGTH = 300;

export function redactCredentials(text: string): string {
  return text
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[credentials]@')
    .replace(/\b(sk|rk|pk|ghp|gho|xox)[-_][A-Za-z0-9_-]{12,}\b/g, '[key]')
    .replace(/\bBearer\s+[A-Za-z0-9._+/=-]{12,}/gi, 'Bearer [token]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[jwt]');
}

function redactAddresses(text: string): string {
  return text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi, '[address]')
    .replace(/\[[0-9a-f]*:[0-9a-f:.]+\](?::\d+)?/gi, '[address]')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '[address]')
    .replace(/\b(?:localhost|(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*):\d+\b/gi, '[address]')
    .replace(/\b(?:[a-z0-9-]+\.)+(?:local|lan|internal|home|ts\.net)\b/gi, '[address]');
}

function redactNamedSecrets(text: string): string {
  return text.replace(
    /\b((?:[\w-]*(?:api[-_ ]?key|token|secret|password))["']?\s*[:=]\s*["']?)(?!\[)[^\s"',;&]+/gi,
    '$1[key]'
  );
}

export function serverFailureMessage(detail: string | undefined, status: number): string {
  const line = detail?.replace(/\s+/g, ' ').trim();
  if (!line || line.startsWith('<')) return `${MODEL_SERVER_FAILED}: HTTP ${status}`;
  const clean = redactNamedSecrets(redactAddresses(redactCredentials(line)));
  const short =
    clean.length > MAX_DETAIL_LENGTH ? `${clean.slice(0, MAX_DETAIL_LENGTH - 1)}…` : clean;
  return `${MODEL_SERVER_FAILED}: ${short}`;
}
