import { z } from 'zod';
import type { OperationName } from '@hyperneo/shared/types/operation-names';

export const NEO_RARE_OPERATION_NAMES = [
  'artifact.file.get',
  'artifact.file.html',
  'artifact.file.list',
  'artifact.file.read',
  'artifact.reference.resolve',
  'calendar.list',
  'daemon.session.inspect',
  'daemon.snapshot',
  'desktop.access.request',
  'desktop.call',
  'event.external.delivery.list',
  'event.external.get',
  'event.external.subscribe',
  'event.external.subscription.list',
  'event.external.unsubscribe',
  'file.handoff.read',
  'gmail.draft',
  'gmail.read_thread',
  'gmail.search',
  'goal.journal.list',
  'goal.session.create',
  'goal.session.get',
  'goal.session.list',
  'goal.session.update',
  'google.accounts',
  'handoff.publish',
  'handoff.read',
  'memory.delete',
  'memory.read',
  'memory.review.done',
  'memory.save',
  'memory.search',
  'message.send',
  'message.status',
  'microsoft.accounts',
  'neo.matter.doneTodos',
  'neo.matter.history',
  'neo.coding.assign',
  'neo.coding.merge.human',
  'neo.coding.merge.prepare',
  'neo.coding.merge.retry',
  'neo.coding.pr.file',
  'neo.coding.result',
  'neo.coding.smoke',
  'neo.model.rank',
  'neo.conversation.asks.read',
  'neo.conversation.image.read',
  'neo.conversation.read',
  'neo.helper.report',
  'neo.home.github',
  'neo.home.init',
  'neo.home.read',
  'neo.home.save',
  'neo.pack.read',
  'neo.plan.recheck',
  'neo.peer.accept',
  'neo.peer.invite',
  'neo.peer.list',
  'neo.peer.remove',
  'neo.peer.send',
  'neo.project.forget',
  'neo.project.move',
  'neo.project.save',
  'neo.project.section',
  'neo.projects.reorganize',
  'neo.publication.read',
  'neo.rule.applyAnswer',
  'neo.rule.ask',
  'neo.rule.save',
  'neo.session.follow',
  'neo.session.link',
  'neo.session.mute',
  'neo.session.unarchive',
  'neo.snapshot',
  'neo.todo.accounts',
  'neo.todo.retarget',
  'neo.workerOwnership.apply',
  'neo.workerOwnership.candidates',
  'neo.topic.merge',
  'outlook.calendar_list',
  'outlook.draft',
  'outlook.read_thread',
  'outlook.search',
  'pack.preferences.applyAnswer',
  'pack.preferences.ask',
  'pack.preferences.get',
  'pack.preferences.list',
  'schedule.check.preview',
  'schedule.check.save',
  'schedule.reminder.end',
  'schedule.reminder.preview',
  'schedule.reminder.run',
  'schedule.reminder.save',
  'schedule.session.create',
  'schedule.session.delete',
  'schedule.session.list',
  'schedule.session.pause',
  'schedule.session.resume',
  'schedule.session.runs',
  'usage.query',
  'voice.applyProviderPreset',
  'voice.setPart',
  'voice.testConnection',
  'voice.testLive',
  'voice.testSpeech',
  'work.folder.status',
  'work.health',
  'work.cleanup.sweep',
  'work.project.addFolder',
  'work.queue',
  'work.reconfigure',
  'work.remoteControl',
  'work.start',
  'work.stop',
  'work.turns',
  'work.withdraw',
] as const satisfies readonly OperationName[];

const rareOperations = new Set<string>(NEO_RARE_OPERATION_NAMES);

export const CompactDiscoverySchema = z.union([
  z.object({
    prefixes: z.array(z.object({ prefix: z.string(), count: z.number().int().nonnegative() })),
  }),
  z.object({
    total: z.number().int().nonnegative(),
    names: z.array(z.string()).max(20),
    next: z.string().nullable(),
  }),
]);

export function neoRareNames(operations: readonly { name: string }[]): string[] {
  return operations
    .map(({ name }) => name)
    .filter((name) => rareOperations.has(name))
    .sort();
}

export function compactNeoDiscovery(
  operations: readonly { name: string }[],
  prefix?: string,
  cursor?: string
): z.infer<typeof CompactDiscoverySchema> {
  const names = neoRareNames(operations);
  if (prefix === undefined) {
    const counts = new Map<string, number>();
    for (const name of names) {
      const namespace = name.split('.')[0];
      counts.set(namespace, (counts.get(namespace) ?? 0) + 1);
    }
    return { prefixes: [...counts].map(([prefix, count]) => ({ prefix, count })) };
  }
  const namespace = prefix.replace(/\.$/, '');
  const matched = names.filter((name) => name.startsWith(`${namespace}.`));
  const page = matched.filter((name) => cursor === undefined || name > cursor);
  return {
    total: matched.length,
    names: page.slice(0, 20),
    next: page.length > 20 ? page[19] : null,
  };
}
