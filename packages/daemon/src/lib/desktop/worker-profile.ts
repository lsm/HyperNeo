import { NEO_PACK_COMPUTER_USE_WORKER } from '@hyperneo/prompts';
import catalog from './tool-catalog.json' with { type: 'json' };

export const DESKTOP_WORKER_TEMPLATE_KEY = 'worker.desktop';

export function withoutDesktopWorkerIdentity<
  T extends { provider?: string; model?: string; effort?: string },
>(request: T): Omit<T, 'provider' | 'model' | 'effort'> {
  const { provider: _provider, model: _model, effort: _effort, ...rest } = request;
  return rest;
}

export const DESKTOP_MCP_SERVER_NAME = 'desktop';
export const DESKTOP_SELF_WAKE_TOOLS = {
  schedule_self_create: 'schedule.self.create',
  schedule_self_list: 'schedule.self.list',
  schedule_self_delete: 'schedule.self.delete',
} as const;
export const DESKTOP_WORKER_TOOLS = [
  'report',
  ...Object.keys(DESKTOP_SELF_WAKE_TOOLS),
  ...catalog.map(({ name }) => name),
].map((name) => `mcp__${DESKTOP_MCP_SERVER_NAME}__${name}`);

export const DESKTOP_WORKER_PROMPT = NEO_PACK_COMPUTER_USE_WORKER;
