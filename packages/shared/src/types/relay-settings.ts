export type RelaySettingsResult =
  | {
      kind: 'status';
      local: boolean;
      state: 'signed-out' | 'authorizing' | 'connecting' | 'connected' | 'offline' | 'retrying';
      detail?: string;
    }
  | { kind: 'authorization'; attempt: string; url: string }
  | { kind: 'refused'; detail: string };
