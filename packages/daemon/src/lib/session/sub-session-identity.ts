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
