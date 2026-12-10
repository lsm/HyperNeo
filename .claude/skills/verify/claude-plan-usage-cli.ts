import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

const home = process.env.HOME!;
const plan = JSON.parse(readFileSync(join(home, 'claude-plan.json'), 'utf8'));
const log = (line: string) => appendFileSync(join(home, 'claude-calls.log'), `${line}\n`);
const args = process.argv.slice(2);

if (args.includes('--version')) {
  console.log('2.1.337 (Claude Code)');
} else if (args[0] === 'auth') {
  log('auth status');
  console.log(
    JSON.stringify(
      process.env.CLAUDE_CODE_OAUTH_TOKEN
        ? { loggedIn: true, authMethod: 'oauth_token' }
        : { loggedIn: true, authMethod: 'claude.ai', orgId: plan.org, email: 'person@example.test' }
    )
  );
} else if (args.includes('stream-json')) {
  for await (const line of createInterface({ input: process.stdin })) {
    const message = JSON.parse(line);
    if (message.type !== 'control_request') {
      log(`unexpected ${message.type}`);
      continue;
    }
    const usage = message.request.subtype === 'get_usage';
    if (usage) log('get_usage');
    const response = usage
      ? { subscription_type: 'max', rate_limits_available: true, rate_limits: plan.rateLimits }
      : { commands: [], models: [], account: {} };
    console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } }));
  }
} else {
  process.exit(1);
}
