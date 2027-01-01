import { posix, win32 } from 'node:path';

export function runtimeWorkerUrl(
  source: string,
  compiled: string,
  moduleUrl: string
): string | URL {
  const modulePath = moduleUrl.startsWith('file:')
    ? decodeURIComponent(new URL(moduleUrl).pathname)
    : moduleUrl;
  const windowsModule = modulePath.replaceAll('\\', '/').replace(/^\/(?=[A-Za-z]:)/, '');
  if (/^[A-Za-z]:\/~BUN\/root\//.test(windowsModule)) {
    return win32.resolve(win32.dirname(windowsModule), compiled);
  }
  const embeddedRoot = '/$bunfs/root/';
  if (moduleUrl.includes(embeddedRoot)) {
    return new URL(compiled, new URL(embeddedRoot, moduleUrl));
  }
  return new URL(source, moduleUrl);
}

export function startRuntimeWorker(
  entry: string,
  moduleUrl: string,
  extensionEnv?: () => Record<string, string>
): Worker {
  const url = runtimeWorkerUrl(
    './' + posix.basename(entry),
    './daemon/src/' + entry,
    moduleUrl
  ).toString();
  return new Worker(
    url,
    extensionEnv
      ? ({ type: 'module', env: { ...process.env, ...extensionEnv() } } as WorkerOptions)
      : { type: 'module' }
  );
}
