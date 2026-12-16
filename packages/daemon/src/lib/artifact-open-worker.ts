import { close } from 'node:fs';
import { acquireArtifact } from './safe-fs-backend.ts';

type Request = { id: number; root: string; segments: string[] };
const port = globalThis as unknown as {
  onmessage: (event: MessageEvent<Request>) => Promise<void>;
  postMessage: (message: unknown) => void;
};

port.onmessage = async ({ data: { id, root, segments } }) => {
  const result = await acquireArtifact(root, segments).catch(
    () => ({ accepted: false, reason: 'safe_open_unavailable' }) as const
  );
  try {
    port.postMessage({ id, result });
  } catch (error) {
    if (result.accepted) close(result.fd, () => {});
    throw error;
  }
};
