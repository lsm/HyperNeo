import assert from 'node:assert/strict';

type Output = {
  entryPoint?: string;
  imports: { path: string; kind: string }[];
  inputs: Record<string, { bytesInOutput: number }>;
};

const filename = process.argv[2];
assert(filename, 'Pass meta.json from the Apple Silicon daemon release build');
const { outputs } = (await Bun.file(filename).json()) as { outputs: Record<string, Output> };
const parent = Object.keys(outputs).find((path) =>
  outputs[path].entryPoint?.endsWith('/cli/src/daemon-server.ts')
);
const child = Object.keys(outputs).find((path) =>
  outputs[path].entryPoint?.endsWith('/repositories/agent-memory-embed-worker.ts')
);
assert(parent && child, 'Expected the daemon server and its embedding subprocess');

function sources(entry: string, includeDeferred: boolean): Set<string> {
  const visited = new Set<string>();
  const inputs = new Set<string>();
  const pending = [entry];
  for (const path of pending) {
    const output = outputs[path];
    if (!output || visited.has(path)) continue;
    visited.add(path);
    for (const [source, info] of Object.entries(output.inputs)) {
      if (info.bytesInOutput) inputs.add(source);
    }
    for (const dependency of output.imports) {
      if (includeDeferred || dependency.kind === 'import-statement') pending.push(dependency.path);
    }
  }
  return inputs;
}

const loadsModelRuntime = (source: string) => source.endsWith('/lib/runtime-transformers.ts');
assert([...sources(child, true)].some(loadsModelRuntime), 'The child has no embedding runtime');
const parentInputs = sources(parent, false);
assert(![...parentInputs].some(loadsModelRuntime), 'The daemon eagerly loads the embedding runtime');
console.log(`PASS: checked ${parentInputs.size} daemon startup inputs; only the child loads the embedding runtime`);
