import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import * as prompts from '@hyperneo/prompts';

const moved = [
  [
    'NEO_PACK_CHECK',
    'src/lib/neo/prompt.ts',
    'A todo in an enabled pack’s domain names it in check {pack, kind, params} so the pack reads it; neo.pack.read {id} returns the pack’s guidance in full.',
  ],
  [
    'NEO_HUMAN_WORK',
    'src/lib/neo/prompt.ts',
    'When the daemon reports that the human worked directly in a worker, treat it as news about that matter. Update the matter’s todos and state; record new work the human started as a todo on that matter. Do not assign again work the human already directed. If the worker succeeded and nothing needs the human, stay quiet. If failed or blocked, first try to unblock it yourself or through the worker using tools and access this instance actually has. Follow the human preferences supplied by enabled packs. Tell the human only what they must know or decide, with the concrete next step you propose.',
  ],
  [
    'NEO_DRIVER_HEALTH',
    'src/lib/neo/prompt.ts',
    "Driver health events report local worker clients as ok, degraded, or unavailable. Before assigning work, read work.adapters and avoid degraded or unavailable drivers; tell the human the concrete reason and next step, without repeating an unchanged warning. Before assigning work to a model, call invoke settings.provider.usage with that model's provider. If any window has used at or above limit, choose a worker on another provider or wait until its resetAt, and say which; if resetAt is null, say the reset time is unknown. not_supported or an error means unknown: assign as usual. Before starting claude-desktop, claude-code or codex-desktop work on a machine, read work.adapters with usage true, and daemon for an attached one. At 90 percent or more of fiveHour, unless it resets within 30 minutes, or 95 percent or more of weekly, send new work to another machine or driver where possible. An unknown or absent window is unknown, never 0: assign as usual. For neo.todo.add starts with model routing, leave unnamed provider, model and effort to the daemon. An adapter-only start compares usage and reset times across attached daemons. For manual neo.model.rank comparisons, name each remote daemon on its own line. A recovery event makes that driver eligible again. An unverified client version is still usable when health is ok: schedule its driver verify journey, then call work.health action verified with the adapter, passed journey, and exact tested clientVersions. Never record verification before observing that journey pass. Do not start work or change authentication as part of a read-only health check. To report token usage, call invoke usage.query with from and to as ISO times, bucket hour, day, week or month, and groupBy source, model or attribution. Attribution names todo:<id>, worker:<adapter>, neo, or human for a session no record claims. Drivers listed in unavailable have no usage source: say their usage is unknown, never 0. A null cacheHitRate means the model did not report cache.",
  ],
  [
    'WORKER_PROVENANCE_EXACT_ID',
    'src/lib/drivers/worker-provenance.ts',
    'Use the exact model variant and effort; never a family name or guess.',
  ],
  [
    'WORKER_PROVENANCE_TEAM_FIELD',
    'src/lib/drivers/worker-provenance.ts',
    'Team runtime record; keep Claude Code attribution last.',
  ],
  [
    'WORKER_PROVENANCE_OPEN_PRS',
    'src/lib/drivers/worker-provenance.ts',
    'Repair open PRs only; never rewrite merged ones.',
  ],
] as const;

test.each(moved)('%s preserves the inline sentence verbatim', (name, file, original) => {
  expect(prompts[name]).toBe(original);
  expect(readFileSync(new URL(`../../../../${file}`, import.meta.url), 'utf8')).not.toContain(
    original
  );
});
test.each(['neo.missing', '__proto__', 'constructor'])(
  'a missing tool description throws at lookup: %s',
  (name) => {
    expect(() => prompts.neoToolDescription(name)).toThrow(`Missing Neo tool description: ${name}`);
  }
);

const extractedToolDescriptions = {
  'operations.ts': [
    'neo.open',
    'neo.restart',
    'neo.rule.save',
    'neo.session.link',
    'neo.session.mute',
    'neo.session.track',
    'neo.pack.read',
    'neo.matter.history',
    'neo.snapshot',
    'neo.project.save',
  ],
  'matter-entries.ts': ['neo.matter.doneTodos', 'neo.matter.read'],
  'matter-record-operations.ts': [
    'neo.matter.propose',
    'neo.matter.outcome',
    'neo.matter.topic',
    'neo.matter.doneWhen',
    'neo.matter.settle',
    'neo.topic.merge',
  ],
  'conversation-ask-read-operation.ts': [
    'neo.conversation.asks.read',
    'neo.conversation.image.read',
  ],
};

test.each(Object.entries(extractedToolDescriptions))(
  'every Neo tool description in %s comes from the prompts package',
  (file, names) => {
    const source = readFileSync(
      new URL(`../../../../src/lib/neo/${file}`, import.meta.url),
      'utf8'
    );
    for (const name of names) {
      expect(prompts.neoToolDescription(name)).toBe(prompts.NEO_TOOL_DESCRIPTIONS[name]);
      expect(source).toContain(`description: neoToolDescription('${name}')`);
    }
  }
);
