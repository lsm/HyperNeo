import { generateUUID, type Session } from '@hyperneo/shared';
import type { SDKSystemMessage } from '@hyperneo/shared/sdk';
import type { OxapInitDetails } from '@hyperneo/shared/types/oxap-harnesses';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { OxapHubClient } from './oxap-hub-client.ts';
import { OXAP_VERSION } from './oxap-install.ts';
import { publishOxapMessage } from './oxap-notice.ts';
import {
  sessionHarness,
  type OxapOpenPlan,
  type OxapReopenEvents,
  type OxapReopenStore,
} from './oxap-reopen.ts';

type Source = { id: string; protocol?: string; display_name?: string };
type State = { current_model_id?: string; sources?: Source[] };
type Capabilities = {
  endpoint?: { name?: string };
  features?: Record<string, { level?: string }>;
};
type ToolCatalog = { tools?: { name: string }[]; sources?: Source[] };
type ModelCatalog = { models?: { id: string; context_window?: number }[] };

function selectMcpSources(tools: ToolCatalog | undefined, state: State | undefined) {
  return (tools?.sources ?? state?.sources)?.filter(({ protocol }) => protocol === 'mcp');
}

function nameMcpServers(sources: Source[] | undefined) {
  return sources?.map(({ id, display_name }) => ({ name: display_name || id }));
}

const listMcpServers = (superpipe({})('oap.init.mcpServers') as PipelineAPI)
  .input(['tools', 'state'])
  .pipe(selectMcpSources, ['tools', 'state'], 'sources')
  .pipe(nameMcpServers, ['sources'], 'servers')
  .end('servers') as (
  tools: ToolCatalog | undefined,
  state: State | undefined
) => ReturnType<typeof nameMcpServers>;

async function readPayload<T>(
  client: OxapHubClient,
  operation: string,
  input: Record<string, string>
): Promise<T | undefined> {
  const response = await client.request(operation, input).catch(() => undefined);
  return (response as { payload?: T } | undefined)?.payload;
}

export async function recordOxapInit(
  client: OxapHubClient,
  plan: OxapOpenPlan,
  session: Session,
  eventPayload: unknown,
  db: OxapReopenStore,
  hub: OxapReopenEvents,
  ensureLive: () => void
): Promise<void> {
  const scope = { session_id: session.id };
  const [capabilities, state] = await Promise.all([
    readPayload<Capabilities>(client, 'capabilities', { adapter: String(plan.request.adapter) }),
    readPayload<State>(client, 'state', scope),
  ]);
  const supports = (feature: string) =>
    ['native', 'emulated'].includes(capabilities?.features?.[feature]?.level ?? '');
  const [tools, models] = await Promise.all([
    supports('action.tools.list') ? readPayload<ToolCatalog>(client, 'tools', scope) : undefined,
    supports('models.list') ? readPayload<ModelCatalog>(client, 'models', scope) : undefined,
  ]);
  const runModel = (eventPayload as { model_id?: unknown } | undefined)?.model_id;
  const model = (typeof runModel === 'string' && runModel) || state?.current_model_id;
  const contextWindow = models?.models?.find(({ id }) => id === model)?.context_window;
  const harness = sessionHarness(session);
  const permissionMode = harness.approvalPolicy;
  const oxap: OxapInitDetails = {
    client: capabilities?.endpoint?.name || harness.label,
    version: OXAP_VERSION,
    contextWindow,
  };
  const message = {
    type: 'system',
    subtype: 'init',
    uuid: generateUUID(),
    session_id: session.sdkSessionId,
    cwd: plan.directory,
    model,
    permissionMode,
    oxap,
    tools: tools?.tools?.map(({ name }) => name),
    mcp_servers: listMcpServers(tools, state),
  } as unknown as SDKSystemMessage;
  await publishOxapMessage(session.id, message, db, hub, ensureLive);
}
