import type { CustomEndpointConfig } from '@hyperneo/shared';
import { Button } from '../ui/Button.tsx';
import type { EnrichedProvider } from './provider-status.ts';
import { SettingsGroup, SettingsRow, SettingsSection } from './SettingsSection.tsx';

function savedServer(json: string | undefined): Partial<CustomEndpointConfig> {
  try {
    return (JSON.parse(json ?? '{}') as Partial<CustomEndpointConfig> | null) ?? {};
  } catch {
    return {};
  }
}

export function CustomServerModels({
  provider,
  onEdit,
}: {
  provider: EnrichedProvider;
  onEdit: () => void;
}) {
  const { models = [], defaultModelId } = savedServer(provider.customEndpointConfigJson);

  return (
    <SettingsSection
      title="Models"
      description="These models appear wherever you choose a model."
      actions={
        <Button size="sm" variant="secondary" onClick={onEdit}>
          Edit models
        </Button>
      }
    >
      {models.length > 0 ? (
        <SettingsGroup>
          {models.map(({ id, name, capabilities }) => (
            <SettingsRow key={id} label={name || id} description={name ? id : undefined}>
              <span class="text-sm tabular-nums text-fg-muted">
                {[
                  id === defaultModelId && 'Default',
                  capabilities?.maxContextTokens &&
                    `${Math.round(capabilities.maxContextTokens / 1000)}k context`,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </SettingsRow>
          ))}
        </SettingsGroup>
      ) : (
        <SettingsGroup>
          <div class="st-empty">No models chosen yet.</div>
        </SettingsGroup>
      )}
    </SettingsSection>
  );
}
