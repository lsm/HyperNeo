import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/preact';
import { SettingsRow, SettingsToggle } from '../SettingsSection.tsx';

afterEach(() => cleanup());

describe('SettingsRow', () => {
  it('stacks a wide control under its label on phone widths', () => {
    const { container } = render(
      <SettingsRow label="Model" description="Used for every new session.">
        <select aria-label="Model" />
      </SettingsRow>
    );
    const row = container.querySelector('.st-row')!;
    expect(row.className).toContain('max-sm:block!');
    expect(row.querySelector('.st-row-ctl')!.className).toContain('max-sm:w-full');
  });

  it('keeps a toggle on the right at every width', () => {
    const { container } = render(
      <SettingsRow label="Enabled" description="Turns it on.">
        <SettingsToggle checked={false} onChange={() => {}} />
      </SettingsRow>
    );
    const row = container.querySelector('.st-row')!;
    expect(row.className).not.toContain('max-sm:');
    expect(row.querySelector('.st-row-ctl')!.className).toBe('st-row-ctl');
  });

  it('leaves a stacked row to its stacked layout', () => {
    const { container } = render(
      <SettingsRow label="Endpoint" layout="stacked">
        <input aria-label="Endpoint" />
      </SettingsRow>
    );
    const row = container.querySelector('.st-row')!;
    expect(row.className).toContain('st-row-stacked');
    expect(row.className).not.toContain('max-sm:');
  });
});
