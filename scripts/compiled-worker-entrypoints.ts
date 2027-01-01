export const COMPILED_WORKER_ENTRYPOINTS = [
  'packages/daemon/src/lib/event-loop-watchdog-worker.ts',
  'packages/daemon/src/lib/artifact-open-worker.ts',
  'packages/daemon/src/lib/drivers/copilot-sdk-worker.ts',
  'packages/daemon/src/lib/message-search-merge-worker.ts',
  'packages/daemon/src/lib/message-search-worker.ts',
  'packages/daemon/src/lib/neo/packs/coding/project-mirror-worker.ts',
  'packages/daemon/src/lib/runtime-spawn/spawn-worker.ts',
  'packages/daemon/src/lib/voice/stream-relay-worker.ts',
  'packages/daemon/src/lib/voice/opus-input-worker.ts',
  'packages/daemon/src/storage/db-gateway/db-gateway-worker.ts',
  'packages/daemon/src/storage/sdk-message-body-admission-worker.ts',
  'packages/daemon/src/storage/sdk-message-body-backup-worker.ts',
  'packages/daemon/src/storage/sdk-status-worker.ts',
];

const splittingArgs = (target?: string) =>
  target === 'bun-darwin-arm64'
    ? ['--splitting', '--format=esm', '--aot', '--aot-allow-code-from-disk']
    : [];

export const compileArgs = (target: string) => [
  'build',
  '--compile',
  '--compile-autoload-package-json',
  ...splittingArgs(target),
  '--root=packages',
  `--target=${target}`,
  ...(target === 'bun-darwin-x64' ? ['--external', '*onnxruntime_binding.node'] : []),
];

if (import.meta.main) {
  const [mode, target] = process.argv.slice(2);
  const values = mode === '--splitting-args' ? splittingArgs(target) : COMPILED_WORKER_ENTRYPOINTS;
  process.stdout.write(values.join(' '));
}
