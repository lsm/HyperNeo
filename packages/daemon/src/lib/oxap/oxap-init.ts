import { generateUUID, type Session } from '@hyperneo/shared';
import type { SDKSystemMessage } from '@hyperneo/shared/sdk';
import type {
  OxapInitDetails,
  OxapPartialCatalog,
  OxapSkill,
} from '@hyperneo/shared/types/oxap-harnesses';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { OxapHubClient } from './oxap-hub-client.ts';
import { OXAP_VERSION } from './oxap-install.ts';
import { publishOxapMessage } from './oxap-notice.ts';
import {
  oxapChoiceCatalog,
  type OxapCapabilities as Capabilities,
  type OxapSource as Source,
  type OxapTool,
} from './oxap-tool-choices.ts';
import {
  sessionHarness,
  type OxapOpenPlan,
  type OxapReopenEvents,
  type OxapReopenStore,
} from './oxap-reopen.ts';

type State = { current_model_id?: string; sources?: Source[] };
type ToolCatalog = { tools?: OxapTool[]; sources?: Source[] };
type SkillCatalog = { skills?: OxapSkill[] };
type ModelCatalog = { models?: { id: string; context_window?: number }[] };
type CatalogRead = { input: Record<string, unknown>; partial?: OxapPartialCatalog };

function planCatalogRead(
  features: Capabilities['features'],
  sessionId: string,
  key: 'action.tools.list' | 'skills.list'
): CatalogRead | undefined {
  const feature = features?.[key];
  const scope = { session_id: sessionId };
  if (feature?.level === 'degraded')
    return {
      input: { ...scope, allow_degraded_features: [key] },
      partial: { reason: feature.reason },
    };
  if (feature?.level === 'native' || feature?.level === 'emulated') return { input: scope };
}

function planCatalogReads(capabilities: Capabilities | undefined, sessionId: string) {
  const features = capabilities?.features;
  return {
    tools: planCatalogRead(features, sessionId, 'action.tools.list'),
    skills: planCatalogRead(features, sessionId, 'skills.list'),
    models: ['native', 'emulated'].includes(features?.['models.list']?.level ?? '')
      ? { session_id: sessionId }
      : undefined,
  };
}

async function readPayload<T>(
  client: OxapHubClient,
  operation: string,
  input: Record<string, unknown>
): Promise<T | undefined> {
  const response = await client.request(operation, input).catch(() => undefined);
  return (response as { payload?: T } | undefined)?.payload;
}

type CatalogReadPlan = ReturnType<typeof planCatalogReads>;

async function fetchCatalogs(client: OxapHubClient, reads: CatalogReadPlan) {
  const [tools, skills, models] = await Promise.all([
    reads.tools && readPayload<ToolCatalog>(client, 'tools', reads.tools.input),
    reads.skills && readPayload<SkillCatalog>(client, 'skills', reads.skills.input),
    reads.models && readPayload<ModelCatalog>(client, 'models', reads.models),
  ]);
  return { tools, skills, models };
}

function describeCatalogs(
  { tools, skills, models }: Awaited<ReturnType<typeof fetchCatalogs>>,
  reads: CatalogReadPlan,
  state: State | undefined
) {
  return {
    models,
    tools: tools?.tools?.map(({ name }) => name),
    toolsPartial: tools?.tools && reads.tools?.partial,
    skills: skills?.skills,
    skillsPartial: skills?.skills && reads.skills?.partial,
    choices: {
      sources: tools?.tools ? (tools.sources ?? state?.sources) : undefined,
      tools: tools?.tools,
    },
    mcpServers: (tools?.sources ?? state?.sources)
      ?.filter(({ protocol }) => protocol === 'mcp')
      .map(({ id, display_name }) => ({ id, name: display_name || id })),
  };
}

const readCatalogs = (superpipe({})('oap.init.catalogs') as PipelineAPI)
  .input(['client', 'capabilities', 'sessionId', 'state'])
  .pipe(planCatalogReads, ['capabilities', 'sessionId'], 'reads')
  .pipe(fetchCatalogs, ['client', 'reads'], 'catalogs')
  .pipe(describeCatalogs, ['catalogs', 'reads', 'state'], 'details')
  .endAsync('details') as (
  client: OxapHubClient,
  capabilities: Capabilities | undefined,
  sessionId: string,
  state: State | undefined
) => Promise<ReturnType<typeof describeCatalogs>>;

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
  const catalogs = await readCatalogs(client, capabilities, session.id, state);
  const runModel = (eventPayload as { model_id?: unknown } | undefined)?.model_id;
  const model = (typeof runModel === 'string' && runModel) || state?.current_model_id;
  const contextWindow = catalogs.models?.models?.find(({ id }) => id === model)?.context_window;
  const harness = sessionHarness(session);
  const permissionMode = harness.approvalPolicy;
  const oxap: OxapInitDetails = {
    client: capabilities?.endpoint?.name || harness.label,
    version: OXAP_VERSION,
    contextWindow,
    toolsPartial: catalogs.toolsPartial,
    skills: catalogs.skills,
    skillsPartial: catalogs.skillsPartial,
    choices: oxapChoiceCatalog(
      capabilities?.features,
      catalogs.choices.sources,
      catalogs.choices.tools,
      catalogs.skills
    ),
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
    tools: catalogs.tools,
    mcp_servers: catalogs.mcpServers,
  } as unknown as SDKSystemMessage;
  await publishOxapMessage(session.id, message, db, hub, ensureLive);
}
