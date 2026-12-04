#!/usr/bin/env bash
set -euo pipefail

run=$1
mkdir -p "$run"
bun run system-map effects > "$run/effects.log" 2>&1
bun run check:pipeline-ratchet > "$run/baseline.log" 2>&1
echo 'Committed baseline exit 0'
grep -F '  packages/daemon/src/lib/neo/operations.ts neo.restart restartNeo:' "$run/effects.log"
grep -F '  packages/daemon/src/lib/neo/operations.ts neo.todo.retarget ' "$run/effects.log"
grep -F '  packages/web/src/neo/neo-intake.ts submitNeoDraft' "$run/effects.log"

daemon=$(mktemp -d packages/daemon/src/ratchet-proof.XXXXXX)
web=''
cleanup() {
  if [[ -f "$daemon/probe.ts" ]]; then unlink "$daemon/probe.ts"; fi
  rmdir "$daemon"
  if [[ -n "$web" ]]; then
    if [[ -f "$web/probe.ts" ]]; then unlink "$web/probe.ts"; fi
    rmdir "$web"
  fi
}
trap cleanup EXIT
web=$(mktemp -d packages/web/src/ratchet-proof.XXXXXX)
cat > "$daemon/probe.ts" <<'TS'
import { writeFile as persist } from 'node:fs/promises';
import fs from 'node:fs/promises';
import pipe from 'superpipe';

export const directWrite = () => persist('unused', 'proof');
export const changeMode = () => fs.chmod('unused', 0o600);
export const createFile = () => fs.open('unused', 'wx');
export const readFile = () => fs.open('unused', 'r');
export async function changeFile() {
  const handle = await fs.open('unused', 'r+');
  const append = () => handle.appendFile('proof');
  return append();
}
export const directRequest = () => fetch('https://example.invalid');
export function sqlite(db: { exec(sql: string): void }) {
  db.exec('WITH incoming(id) AS (SELECT 1), ready AS (SELECT id FROM incoming) INSERT INTO tasks SELECT id FROM ready');
}
export function sqliteRead(db: { exec(sql: string): void }) {
  db.exec("WITH incoming AS (SELECT ') ; DELETE FROM tasks') SELECT * FROM incoming");
}
export const callbacks = [() => fetch('/first'), () => fetch('/second')];
export const coveredWrite = pipe({})('proof.covered')
  .pipe(() => persist('unused', 'proof'))
  .end();
function path(name: string, action: () => void) {
  return pipe({})(name).pipe(() => ({ value: true }), [], 'result:admission').pipe(action).end();
}
export const shell = path('proof.shell', () => {});
export const otherShell = path('proof.shell', () => {});
export const missingRunner = defineOperation({ name: 'proof.missing', execute: () => 1 });
TS
cat > "$web/probe.ts" <<'TS'
import pipe from 'superpipe';
const load = pipe({})('proof.load').pipe((client) => client.request('proof.load')).end();
export function coveredWeb(client) { return load(client); }
export function maybeCoveredWeb(client, enabled) { return enabled && load(client); }
export function directWeb(client: { request(name: string): void }) {
  client.request('proof.web');
}
TS

status=0
bun run check:pipeline-ratchet > "$run/regression.log" 2>&1 || status=$?
echo "Added business paths exit $status"
test "$status" -eq 1
for kind in outside shell web; do
  before=$(sed -n "s/^$kind: \([0-9]*\) (baseline [0-9]*)$/\1/p" "$run/baseline.log")
  extra=1
  if [[ "$kind" == outside ]]; then extra=9; fi
  if [[ "$kind" == shell ]]; then extra=2; fi
  grep -Fx "$kind: $((before + extra)) > baseline $before" "$run/regression.log"
done
grep -F "$daemon/probe.ts directWrite:" "$run/regression.log"
for name in changeMode createFile changeFile append; do
  grep -F "$daemon/probe.ts $name:" "$run/regression.log"
done
grep -F "$daemon/probe.ts directRequest:" "$run/regression.log"
grep -F "$daemon/probe.ts sqlite:" "$run/regression.log"
test "$(grep -Fc "$daemon/probe.ts <callback>:" "$run/regression.log")" -eq 2
grep -Fx 'missing: 1 > baseline 0' "$run/regression.log"
grep -F "$daemon/probe.ts missingRunner:" "$run/regression.log"
grep -F "$daemon/probe.ts proof.shell shell:" "$run/regression.log"
grep -F "$daemon/probe.ts proof.shell otherShell:" "$run/regression.log"
grep -F "$web/probe.ts coveredWeb:" "$run/regression.log"
if grep -F "$web/probe.ts maybeCoveredWeb:" "$run/regression.log"; then exit 1; fi
grep -F "$web/probe.ts directWeb:" "$run/regression.log"
if grep -F "$daemon/probe.ts coveredWrite" "$run/regression.log"; then exit 1; fi

cleanup
trap - EXIT
bun run check:pipeline-ratchet > "$run/restored.log" 2>&1
echo 'Restored baseline exit 0'
