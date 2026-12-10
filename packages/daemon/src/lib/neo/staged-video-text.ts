const STAGED_VIDEO_PREFIX = 'Attached video: ';
export const hasStagedVideoPrefix = (text: string) => text.startsWith(STAGED_VIDEO_PREFIX);
export const stagedVideoText = (path: string, artifactId?: string) =>
  `${STAGED_VIDEO_PREFIX}${path}${artifactId ? `\nAttachment ID: ${artifactId}` : ''}`;
