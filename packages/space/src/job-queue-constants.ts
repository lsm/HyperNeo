export const MEMORY_CONSOLIDATION = 'memory_consolidation';
export const SPACE_CONVERSATION_FRICTION_ANALYZE = 'space.conversationFriction.analyze';
export const GOAL_AUTOMATION_EXECUTE = 'goalAutomation.execute';
export const TASK_SCHEDULE_FIRE = 'taskSchedule.fire';
export const LONG_HORIZON_AGENT_REMINDER_FIRE = 'longHorizonAgentReminder.fire';

export const SPACE_COMPLETED_JOB_MAX_AGES_MS: Readonly<Record<string, number>> = {
  [LONG_HORIZON_AGENT_REMINDER_FIRE]: 60 * 60 * 1000,
};
