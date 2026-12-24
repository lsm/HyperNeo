export function segmentMatches(pattern: string, segment: string): boolean {
  if (pattern === segment) {
    return true;
  }
  if (!pattern.includes('*')) {
    return false;
  }

  const regex = new RegExp(`^${pattern.split('*').map(escapeRegex).join('[^/]*')}$`, 'i');
  return regex.test(segment);
}

export function topicMatchesPattern(pattern: string, topic: string): boolean {
  const want = pattern.toLowerCase().split('/');
  const have = topic.toLowerCase().split('/');
  return (
    want.length === have.length && want.every((segment, i) => segmentMatches(segment, have[i]))
  );
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
