import { randomUUID } from 'node:crypto';
import superpipe, { type PipelineAPI } from 'superpipe';

const INSTANCE_PATH = '/daemon-instance';
const PROBE_MS = 3000;
const instance = randomUUID();

export function answerInstanceProbe(req: Request): Response | null {
  if (req.method !== 'GET' || new URL(req.url).pathname !== INSTANCE_PATH) return null;
  return new Response(instance, { headers: { 'Cache-Control': 'no-store' } });
}

async function askInstance(address: string): Promise<string | null> {
  try {
    const reply = await fetch(new URL(INSTANCE_PATH, address), {
      redirect: 'error',
      signal: AbortSignal.timeout(PROBE_MS),
    });
    return await reply.text();
  } catch {
    return null;
  }
}

export const reachesThisDaemon = (superpipe({})('pairing.address.probe') as PipelineAPI)
  .input(['address'])
  .pipe(askInstance, 'address', 'answer')
  .pipe((answer: string | null) => answer === instance, 'answer', 'reaches')
  .endAsync('reaches') as (address: string) => Promise<boolean>;
