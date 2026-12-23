import { signal } from '@preact/signals';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { GlobalSettings } from '@hyperneo/shared';

const { updateGlobalSettings, toastError } = vi.hoisted(() => ({
  updateGlobalSettings: vi.fn(async () => undefined),
  toastError: vi.fn(),
}));
vi.mock('../../../lib/state.ts', () => ({ globalSettings: signal(null) }));
vi.mock('../../../lib/api-helpers.ts', () => ({ updateGlobalSettings }));
vi.mock('../../../lib/toast.ts', () => ({ toast: { error: toastError } }));
vi.mock('../CodingPackSettings.tsx', () => ({
  CodingPackSettings: () => <p>Coding controls</p>,
}));
import { PacksSettings } from '../PacksSettings.tsx';
import { globalSettings } from '../../../lib/state.ts';

function settle(packs?: string[]) {
  (globalSettings as { value: GlobalSettings | null }).value = {
    neo: { standingRules: ['Keep PRs small'], ...(packs ? { packs } : {}) },
  } as GlobalSettings;
}
const states = () =>
  screen
    .getAllByRole('switch')
    .map((item) => [item.getAttribute('aria-label'), item.getAttribute('aria-checked')]);

beforeEach(() => {
  updateGlobalSettings.mockReset().mockResolvedValue(undefined);
  toastError.mockClear();
});
afterEach(cleanup);

test('PacksSettings lists every pack with the defaults Neo uses and writes nothing', () => {
  settle();
  render(<PacksSettings />);
  expect(states()).toEqual([
    ['Coding', 'true'],
    ['Life admin', 'false'],
    ['Automatic model choice', 'true'],
  ]);
  expect(screen.getByText('Coding controls')).toBeTruthy();
  expect(updateGlobalSettings).not.toHaveBeenCalled();
});

test('turning a pack on keeps the other packs and Neo settings', () => {
  settle();
  render(<PacksSettings />);
  fireEvent.click(screen.getByRole('switch', { name: 'Life admin' }));
  expect(updateGlobalSettings).toHaveBeenCalledWith({
    neo: {
      standingRules: ['Keep PRs small'],
      packs: ['coding', 'delegation', 'model-routing', 'life-admin'],
    },
  });
});

test('turning a pack off asks first', async () => {
  settle(['coding', 'delegation']);
  render(<PacksSettings />);
  fireEvent.click(screen.getByRole('switch', { name: 'Coding' }));
  expect(updateGlobalSettings).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
  await waitFor(() =>
    expect(updateGlobalSettings).toHaveBeenCalledWith({
      neo: { standingRules: ['Keep PRs small'], packs: ['delegation'] },
    })
  );
});

test('hides coding controls when the pack is off and lists a pack added from a file', () => {
  settle(['delegation', 'garden']);
  render(<PacksSettings />);
  expect(screen.queryByText('Coding controls')).toBeNull();
  expect(states().at(-1)).toEqual(['garden', 'true']);
});

test('shows why a change was refused', async () => {
  settle();
  updateGlobalSettings.mockRejectedValue(new Error('Only one enabled pack may rank model lines'));
  render(<PacksSettings />);
  fireEvent.click(screen.getByRole('switch', { name: 'Life admin' }));
  await waitFor(() =>
    expect(toastError).toHaveBeenCalledWith('Only one enabled pack may rank model lines')
  );
});
