import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Window, type HTMLButtonElement } from 'happy-dom';
import { describe, expect, it, vi } from 'vitest';

const page = resolve('../desktop/src-tauri/loading/permissions.html');
const script = resolve('../desktop/src-tauri/loading/permissions.js');

describe('desktop permissions page', () => {
  it('guides through the five setup steps and keeps completed checks visible', async () => {
    const window = new Window();
    window.document.write(readFileSync(page, 'utf8'));
    let status = {
      accessibility: false,
      screenRecording: false,
      installed: false,
      guardianAccessibility: false,
      guardianInputMonitoring: false,
    };
    const invoke = vi.fn(async (command: string) =>
      command === 'desktop_setup_status' ? status : undefined
    );
    const poll = vi.fn<(refresh: () => Promise<void>, delay: number) => void>();
    Object.assign(window, { __TAURI_INTERNALS__: { invoke }, setTimeout: poll });
    const button = (id: string) => window.document.querySelector<HTMLButtonElement>(id)!;
    const refresh = async () => {
      await poll.mock.lastCall![0]();
    };
    try {
      window.eval(readFileSync(script, 'utf8'));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(poll).toHaveBeenLastCalledWith(expect.any(Function), 1000);
      const steps = [
        ['#open-accessibility', 'accessibility', 'open_desktop_permission_settings'],
        ['#open-screen-recording', 'screenRecording', 'open_desktop_permission_settings'],
        ['#install-locked-use', 'installed', 'setup_locked_use'],
        ['#open-guardian-accessibility', 'guardianAccessibility', 'setup_locked_use'],
        ['#open-guardian-input-monitoring', 'guardianInputMonitoring', 'setup_locked_use'],
      ] as const;
      for (const [index, [id, permission, command]] of steps.entries()) {
        expect(button(id).disabled).toBe(false);
        for (const [later] of steps.slice(index + 1)) {
          expect(button(later).disabled).toBe(true);
        }
        expect(button('#finish-setup').disabled).toBe(index < 2);
        expect(button('#finish-setup').textContent).toBe('Skip Locked Use');
        button(id).click();
        expect(invoke).toHaveBeenCalledWith(command, { permission });

        status = { ...status, [permission]: true };
        await refresh();
        expect(button(id).hidden).toBe(true);
        const check = button(id).closest('li')?.querySelector('[role="status"]');
        expect(check?.hasAttribute('hidden')).toBe(false);
        expect(check?.textContent).toBe('✓ Complete');
      }

      expect(invoke).not.toHaveBeenCalledWith('plugin:window|close');
      expect(button('#finish-setup').textContent).toBe('Done');
      button('#finish-setup').click();
      expect(invoke).toHaveBeenCalledWith('finish_desktop_setup', undefined);
    } finally {
      await window.happyDOM.close();
    }
  });
});
