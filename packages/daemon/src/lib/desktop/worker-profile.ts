import { NEO_PACK_COMPUTER_USE_WORKER } from '@hyperneo/prompts';
import catalog from './tool-catalog.json' with { type: 'json' };

export const DESKTOP_WORKER_TEMPLATE_KEY = 'worker.desktop';

export function withoutDesktopWorkerEffort<T extends object>(request: T & { effort?: string }): T {
  const rest = { ...request };
  delete rest.effort;
  return rest;
}

export function isLocalDesktopStart(target: {
  verb: string;
  adapter?: string;
  place?: { daemon?: string };
}): boolean {
  return target.verb === 'start' && target.adapter === 'hyperneo' && !target.place?.daemon;
}

export const DESKTOP_MCP_SERVER_NAME = 'desktop';
export const DESKTOP_OPERATION_TOOLS = {
  blue_pill: 'context.self.handoff',
  schedule_self_create: 'schedule.self.create',
  schedule_self_list: 'schedule.self.list',
  schedule_self_delete: 'schedule.self.delete',
} as const;
export const DESKTOP_WORKER_TOOLS = [
  'report',
  ...Object.keys(DESKTOP_OPERATION_TOOLS),
  ...catalog.map(({ name }) => name),
].map((name) => `mcp__${DESKTOP_MCP_SERVER_NAME}__${name}`);

export const DESKTOP_WORKER_PROMPT = NEO_PACK_COMPUTER_USE_WORKER;
