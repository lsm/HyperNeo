import { cleanup, render, screen } from '@testing-library/preact';
import { afterEach, expect, test, vi } from 'vitest';

vi.mock('../SkillsRegistry.tsx', () => ({ SkillsRegistry: () => <p>Skills</p> }));
vi.mock('../AppMcpServersSettings.tsx', () => ({ AppMcpServersSettings: () => <p>MCP</p> }));
vi.mock('../ExaSettings.tsx', () => ({ ExaSettings: () => <p>Search</p> }));
import { ToolsSettings } from '../ToolsSettings.tsx';

afterEach(cleanup);

test('ToolsSettings holds skills, MCP servers and web search on one page', () => {
  render(<ToolsSettings />);
  expect(screen.getAllByText(/./, { selector: 'p' }).map((item) => item.textContent)).toEqual([
    'Skills',
    'MCP',
    'Search',
  ]);
  expect(screen.queryByRole('navigation')).toBeNull();
});
