import superpipe, { type PipelineAPI } from 'superpipe';
import { parentPort } from 'node:worker_threads';
import { openCopilotWorker } from './copilot-worker.ts';
import { failures, inputPathFor, write, type Request } from './copilot-thread.ts';

const port = parentPort!;
let session: Awaited<ReturnType<typeof openCopilotWorker>>;

async function run({ method, args }: Request) {
  switch (method) {
    case 'list': {
      const { listInCopilotThread } = await import('./copilot-discovery.ts');
      return listInCopilotThread(...args);
    }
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

const dispatch = (superpipe({})('copilot-sdk-request') as PipelineAPI)
  .input(['request'])
  .pipe(run, 'request', 'result')
  .pipe(
    ({ id }: Request, result: unknown) =>
      port.postMessage({ id, result, status: session?.peekStatus() }),
    ['request', 'result'],
    'sent'
  )
  .endAsync('sent') as (request: Request) => Promise<void>;

port.on('message', async (data: Request) => {
  const { id } = data;
  try {
    await dispatch(data);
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
});
