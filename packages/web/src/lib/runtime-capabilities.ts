export const NATIVE_FOLDER_PICKER_TIMEOUT_MS = 10 * 60 * 1000 + 5 * 1000;

function nativeBridge() {
  return (
    window as Window & {
      __TAURI_INTERNALS__?: {
        invoke: (command: string, args: Record<string, string>) => Promise<unknown>;
      };
    }
  ).__TAURI_INTERNALS__;
}

export function hasNativeSessionLinkOpener(): boolean {
  return typeof nativeBridge()?.invoke === 'function';
}

export function openNativeSessionLink(url: string): Promise<unknown> | undefined {
  return nativeBridge()?.invoke('plugin:session-links|open', { url });
}

export async function confirmCombinedAction(message: string): Promise<boolean | undefined> {
  const bridge = nativeBridge();
  if (!bridge) return window.confirm(message);
  try {
    const answer = await bridge.invoke('plugin:approval|confirm', { message });
    return typeof answer === 'boolean' ? answer : undefined;
  } catch {
    return undefined;
  }
}

export function hasNativeFolderPicker(): boolean {
  if (typeof window === 'undefined') return false;
  return '__TAURI_INTERNALS__' in window || 'isTauri' in window;
}
