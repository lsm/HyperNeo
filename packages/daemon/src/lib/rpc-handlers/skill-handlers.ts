import type { MessageHub } from '@hyperneo/shared';
import type {
  AppSkill,
  CreateSkillParams,
  UpdateSkillParams,
  InstallSkillFromGitParams,
} from '@hyperneo/shared';
import type { DaemonInternalEventMap, InternalEventBus } from '../internal-event-bus.ts';
import type { SkillsManager } from '../skills-manager.ts';
import { Logger } from '../logger.ts';

const log = new Logger('skill-handlers');

function emitChanged(internalEventBus: InternalEventBus<DaemonInternalEventMap>): void {
  internalEventBus.publish('skills.changed', { sessionId: 'global' }).catch((err) => {
    log.warn('Failed to emit skills.changed:', err);
  });
}

function requireId(id: string): void {
  if (!id) throw new Error('id is required');
}

export function registerSkillHandlers(
  messageHub: MessageHub,
  skillsManager: SkillsManager,
  internalEventBus: InternalEventBus<DaemonInternalEventMap>,
  workspaceRoot?: string
): void {
  const changed = <Reply>(message: string, reply: Reply): Reply => {
    emitChanged(internalEventBus);
    log.info(message);
    return reply;
  };

  messageHub.onRequest('skill.create', async (data) => {
    const { params } = data as { params: CreateSkillParams };

    if (!params) {
      throw new Error('params is required');
    }

    const skill = await skillsManager.addSkill(params);
    return changed<{ skill: AppSkill }>(`skill.create: created "${skill.name}" (${skill.id})`, {
      skill,
    });
  });

  messageHub.onRequest('skill.update', async (data) => {
    const { id, params } = data as { id: string; params: UpdateSkillParams };

    requireId(id);
    if (!params) {
      throw new Error('params is required');
    }

    const skill = await skillsManager.updateSkill(id, params);
    return changed<{ skill: AppSkill }>(`skill.update: updated "${skill.name}" (${id})`, { skill });
  });

  messageHub.onRequest('skill.delete', async (data) => {
    const { id } = data as { id: string };

    requireId(id);

    const removed = await skillsManager.removeSkill(id);
    if (!removed) {
      throw new Error(`Skill not found or cannot be removed: ${id}`);
    }

    return changed(`skill.delete: deleted ${id}`, { success: true });
  });

  messageHub.onRequest('skill.setEnabled', async (data) => {
    const { id, enabled } = data as { id: string; enabled: boolean };

    requireId(id);
    if (typeof enabled !== 'boolean') {
      throw new Error('enabled must be a boolean');
    }

    const skill = await skillsManager.setSkillEnabled(id, enabled);
    return changed<{ skill: AppSkill }>(`skill.setEnabled: set ${id} enabled=${enabled}`, {
      skill,
    });
  });

  messageHub.onRequest('skill.installFromGit', async (data) => {
    const { repoUrl, commandName } = data as InstallSkillFromGitParams;

    if (!repoUrl) {
      throw new Error('skill.installFromGit requires repoUrl');
    }
    if (!commandName) {
      throw new Error('skill.installFromGit requires commandName');
    }

    const skill = await skillsManager.installSkillFromGit(repoUrl, commandName, workspaceRoot);
    return changed<{ skill: AppSkill }>(
      `skill.installFromGit: installed "${skill.name}" from ${repoUrl}`,
      { skill }
    );
  });
}
