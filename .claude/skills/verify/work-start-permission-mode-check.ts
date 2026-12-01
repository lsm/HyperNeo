import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const evidence = process.argv[2]!;
const read = (name: string) => JSON.parse(readFileSync(join(evidence, name), 'utf8')).reply;
const launches = readFileSync(join(evidence, 'launch-args.jsonl'), 'utf8')
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line) as { kind: string; args?: string[]; argv?: string[] });
const launched = (title: string) =>
  launches.find((entry) => JSON.stringify(entry).includes(`"${title}"`));
const modeOf = (entry: ReturnType<typeof launched>) => {
  const args = entry?.args ?? entry?.argv ?? [];
  const at = args.indexOf('--permission-mode');
  return at < 0 ? JSON.stringify(entry) : args[at + 1];
};
const checks: [string, boolean, unknown][] = [];
const check = (name: string, pass: boolean, seen: unknown) => checks.push([name, pass, seen]);

const desktop = launched('desktop-bypass');
check(
  'Claude Desktop preparation runs with the requested bypassPermissions, not the auto default',
  JSON.stringify(desktop ?? {}).includes('"--permission-mode","bypassPermissions"'),
  desktop
);
const code = read('code-accept-edits.json');
check(
  'Claude Code claude --bg gets --permission-mode acceptEdits',
  modeOf(launched('code-accept-edits')) === 'acceptEdits',
  launched('code-accept-edits')
);
check(
  'Claude Code start reports permissionMode acceptEdits',
  code.ok === true && code.value?.permissionMode === 'acceptEdits',
  code
);
const hyperneo = read('hyperneo-accept-edits.json');
check(
  'HyperNeo start reports permissionMode acceptEdits',
  hyperneo.ok === true && hyperneo.value?.permissionMode === 'acceptEdits',
  hyperneo
);
const session = read('hyperneo-session.json');
check(
  'HyperNeo session config holds permissionMode acceptEdits',
  session?.session?.config?.permissionMode === 'acceptEdits',
  session?.session?.config?.permissionMode
);
const auto = read('hyperneo-auto.json');
check(
  'HyperNeo refuses auto without starting',
  auto.ok === false && auto.reason === 'unsupported' && auto.notSent === true,
  auto
);
const copilot = read('copilot-bypass.json');
check(
  'Copilot start reports permissionMode bypassPermissions',
  copilot.ok === true && copilot.value?.permissionMode === 'bypassPermissions',
  copilot
);
const copilotCalls = readFileSync(join(evidence, 'copilot-calls.jsonl'), 'utf8')
  .trim()
  .split('\n')
  .filter(Boolean)
  .map((line) => JSON.parse(line) as { method: string; params?: { mode?: string } })
  .filter((call) => call.method === 'session.permissions.setMode' || call.method === 'session.send')
  .map((call) =>
    call.method === 'session.send' ? call.method : `${call.method}:${call.params?.mode}`
  );
check(
  'Copilot runtime gets permission mode allow-all before the first prompt',
  JSON.stringify(copilotCalls) ===
    JSON.stringify(['session.permissions.setMode:allow-all', 'session.send']),
  copilotCalls
);
for (const [file, label, detail] of [
  ['copilot-auto.json', 'auto', 'permission mode auto'],
  ['copilot-desktop-default.json', 'default on Copilot Desktop', 'Copilot Desktop cannot'],
] as const) {
  const refused = read(file);
  check(
    `Copilot refuses ${label} without starting`,
    refused.ok === false &&
      refused.reason === 'unsupported' &&
      refused.notSent === true &&
      String(refused.detail).includes(detail),
    refused
  );
}
let failed = 0;
for (const [name, pass, seen] of checks) {
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}`);
  if (!pass) {
    failed++;
    console.log(`  saw: ${JSON.stringify(seen)}`);
  }
}
console.log(`${checks.length - failed}/${checks.length} checks passed; evidence: ${evidence}`);
process.exit(failed ? 1 : 0);
