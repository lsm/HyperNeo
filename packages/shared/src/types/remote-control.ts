export const REMOTE_CONTROL_STATES = ['on', 'off', 'connecting', 'refused'] as const;
export type RemoteControlState = (typeof REMOTE_CONTROL_STATES)[number];

export function isClaudeRemoteControlUrl(url: string | null | undefined): url is string {
  return !!url && /^https:\/\/claude\.ai\/code\/session_[A-Za-z0-9]+$/.test(url);
}
