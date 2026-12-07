export const REMOTE_CONTROL_STATES = ['on', 'off', 'connecting', 'refused'] as const;
export type RemoteControlState = (typeof REMOTE_CONTROL_STATES)[number];
