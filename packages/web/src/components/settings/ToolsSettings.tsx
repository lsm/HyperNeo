import { AppMcpServersSettings } from './AppMcpServersSettings.tsx';
import { ExaSettings } from './ExaSettings.tsx';
import { SkillsRegistry } from './SkillsRegistry.tsx';

export function ToolsSettings() {
  return (
    <>
      <SkillsRegistry />
      <AppMcpServersSettings />
      <ExaSettings />
    </>
  );
}
