import { z } from 'zod';
import { ask } from './target-broker.ts';
import { DESKTOP_BUILT_IN_TOOLS } from './worker-profile.ts';

const readable = (schema: Record<string, unknown>) => {
  try {
    return z.fromJSONSchema(schema as z.core.JSONSchema.JSONSchema) instanceof z.ZodObject;
  } catch {
    return false;
  }
};
const DriverTool = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]*$/),
  description: z.string(),
  inputSchema: z.looseObject({ type: z.literal('object') }).refine(readable),
});
export type DesktopDriverTool = z.infer<typeof DriverTool>;

function addedTools(listed: unknown[]): DesktopDriverTool[] {
  const taken = new Set(DESKTOP_BUILT_IN_TOOLS);
  return listed.flatMap((entry) => {
    const tool = DriverTool.safeParse(entry).data;
    if (!tool || taken.has(tool.name)) return [];
    taken.add(tool.name);
    return [tool];
  });
}

const Reply = z.object({
  ok: z.literal(true),
  result: z.object({
    version: z.string(),
    commit: z.string().regex(/^[0-9a-f]{40}$/),
    driverVersion: z.string().optional(),
    features: z.array(z.string()).default([]),
    driverTools: z.array(z.unknown()).transform(addedTools).optional().catch(undefined),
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
