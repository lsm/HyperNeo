import { listInCopilotThread } from './copilot-discovery.ts';
import { openCopilotWorker } from './copilot-worker.ts';
import { failures, inputPathFor, write, type Request } from './copilot-thread.ts';

const port = globalThis as unknown as {
  onmessage: (event: MessageEvent<Request>) => Promise<void>;
  postMessage: (message: unknown) => void;
};
let session: Awaited<ReturnType<typeof openCopilotWorker>>;

async function run({ method, args }: Request) {
  switch (method) {
    case 'list':
      return listInCopilotThread(...args);
    case 'open': {
      const [{ directory, ...config }] = args;
      session = await openCopilotWorker({
        ...config,
        onInput: (id, input) => write(inputPathFor(directory, config.sessionId, id), input),
        onStatus: (status) => port.postMessage({ changed: true, status }),
      });
      void session.terminal.then(() => port.postMessage({ terminal: true }));
      return;
    }
    case 'submit':
      return session.submit(...args);
    case 'withdraw':
      return session.withdraw(...args);
    case 'rename':
      return session.rename(...args);
    default:
      return session[method]();
  }
}

port.onmessage = async ({ data }) => {
  const { id } = data;
  try {
    const result = await run(data);
    port.postMessage({ id, result, status: session?.peekStatus() });
  } catch (error) {
    const kind = failures.findIndex(
      (Failure) => error instanceof Failure && error.cause === undefined
    );
    port.postMessage({
      id,
      kind,
      error: error instanceof Error ? error.message : String(error),
      status: session?.peekStatus(),
    });
  }
};
