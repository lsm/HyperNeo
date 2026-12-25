import { z } from 'zod';
import { ask } from './target-broker.ts';
import { DESKTOP_MCP_SERVER_NAME, DESKTOP_WORKER_TOOLS } from './worker-profile.ts';

const convertible = (schema: object) => {
  try {
    return z.fromJSONSchema(schema as z.core.JSONSchema.JSONSchema) instanceof z.ZodObject;
  } catch {
    return false;
  }
};
const DriverTool = z.object({
  name: z
    .string()
    .regex(/^[a-z][a-z0-9_]*$/)
    .refine((name) => !DESKTOP_WORKER_TOOLS.includes(`mcp__${DESKTOP_MCP_SERVER_NAME}__${name}`)),
  description: z.string(),
  inputSchema: z.looseObject({ type: z.literal('object') }).refine(convertible),
});
export type DesktopDriverTool = z.infer<typeof DriverTool>;

const usable = (entries: unknown[]) => {
  const tools = entries.flatMap((entry) => DriverTool.safeParse(entry).data ?? []);
  return [...new Map(tools.map((tool) => [tool.name, tool])).values()];
};

const Reply = z.object({
  ok: z.literal(true),
  result: z.object({
    version: z.string(),
    commit: z.string().regex(/^[0-9a-f]{40}$/),
    driverVersion: z.string().optional(),
    features: z.array(z.string()).default([]),
    driverTools: z.array(z.unknown()).transform(usable).optional(),
  }),
});
export type DesktopAppBuild = {
  version: string | null;
  commit: string | null;
  driverVersion?: string;
  features: string[];
  driverTools?: DesktopDriverTool[];
};

const parse = (line: string) => {
  try {
    return Reply.safeParse(JSON.parse(line));
  } catch {
    return null;
  }
};

export async function readDesktopAppBuild(dataDir: string): Promise<DesktopAppBuild | null> {
  const line = await ask(dataDir, { action: 'build' }, 500);
  if (line === null) return null;
  const reply = parse(line);
  return reply?.success ? reply.data.result : { version: null, commit: null, features: [] };
}

export async function readDesktopAppHealth(dataDir: string, daemonCommit: string) {
  const build = await readDesktopAppBuild(dataDir);
  return (
    build && {
      version: build.version,
      commit: build.commit,
      matchesDaemon: build.commit === daemonCommit,
    }
  );
}
