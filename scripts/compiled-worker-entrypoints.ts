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
  'packages/daemon/src/storage/repositories/agent-memory-embed-worker.ts',
  'packages/daemon/src/storage/sdk-message-body-admission-worker.ts',
  'packages/daemon/src/storage/sdk-message-body-backup-worker.ts',
  'packages/daemon/src/storage/sdk-status-worker.ts',
];

export const compileArgs = (target: string) => [
  'build',
  '--compile',
  '--compile-autoload-package-json',
  '--root=packages',
  `--target=${target}`,
  ...(target === 'bun-darwin-x64' ? ['--external', '*onnxruntime_binding.node'] : []),
];

if (import.meta.main) process.stdout.write(COMPILED_WORKER_ENTRYPOINTS.join(' '));
