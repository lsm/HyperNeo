import superpipe, { type PipelineAPI } from 'superpipe';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parentPort } from 'node:worker_threads';
import { openCopilotWorker } from './copilot-worker.ts';
import { failures, inputPathFor, type Request } from './copilot-thread.ts';

const port = parentPort!;
let session: Awaited<ReturnType<typeof openCopilotWorker>>;

function replaceInput(file: string, json: string) {
  const temporary = `${file}.tmp`;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(temporary, json, { mode: 0o600 });
  renameSync(temporary, file);
}

const saveInput = (superpipe({})('copilot-save-input') as PipelineAPI)
  .input(['file', 'input'])
  .pipe((input: unknown) => JSON.stringify(input), 'input', 'json')
  .pipe(replaceInput, ['file', 'json'], 'saved')
  .end('saved') as (file: string, input: unknown) => void;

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
        onInput: (id, input) => saveInput(inputPathFor(directory, config.sessionId, id), input),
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
