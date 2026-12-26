export function isWorkflowSubSessionIdentity(sessionId: string): boolean {
  const segments = sessionId.split(':');
  return (
    segments.includes('task') && (segments.includes('exec') || segments.includes('post-approval'))
  );
}

export function hasRuntimeWorkerOperations(
  config: { workerOperations?: boolean } | undefined
): boolean {
  return config?.workerOperations === true;
}

export function workflowSessionUsable(
  sessionId: string,
  config: { workerOperations?: boolean } | undefined
): boolean {
  return !isWorkflowSubSessionIdentity(sessionId) || hasRuntimeWorkerOperations(config);
}

export function taskIdFromSubSessionIdentity(
  subSessionId: string,
  segment?: 'space' | 'task'
): string | null {
  const segments = subSessionId.split(':');
  const wanted = segment ?? 'task';
  const index = segments.indexOf(wanted);
  if (index === -1 || index + 1 >= segments.length) return null;
  return segments[index + 1] || null;
}

export function buildExecutionBaseSessionId(
  spaceId: string,
  taskId: string,
  executionId: string
): string {
  return `space:${spaceId}:task:${taskId}:exec:${executionId}`;
}

export function sanitizeAgentNameForId(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'agent'
  );
}

export function buildPostApprovalSessionId(
  spaceId: string,
  taskId: string,
  agentName: string
): string {
  return `space:${spaceId}:task:${taskId}:post-approval:${agentName}`;
}
