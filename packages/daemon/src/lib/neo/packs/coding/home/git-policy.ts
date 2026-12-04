export const publicationLog = [
  'log',
  '--format=raw',
  '-m',
  '-p',
  '-a',
  '--no-ext-diff',
  '--no-textconv',
];

export const publicationTrailers = [
  'log',
  '--format=%H%x00%(trailers:key=Neo-Confirmed-By,key=Neo-Conflict-Choice,unfold,separator=%x0a)%x00',
];

export function unapprovedHomeCommit(log: string, approved: (questionId: string) => boolean) {
  const fields = log.split('\0');
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const trailers = fields[index + 1];
    if (!trailers) continue;
    for (const trailer of trailers.split('\n')) {
      const match = trailer.match(/^Neo-(Confirmed-By|Conflict-Choice):\s+question (\S+)$/i);
      if (!match) return { commit: fields[index].trim(), approval: null };
      if (!approved(match[2]))
        return {
          commit: fields[index].trim(),
          approval: { id: match[2], conflict: match[1].toLowerCase() === 'conflict-choice' },
        };
    }
  }
  return null;
}

export function homeRemoteUrl(remote: string): string | null {
  try {
    const scp = remote.match(/^[^@/]+@([^:]+):(.+)$/);
    let url = new URL(scp ? `https://${scp[1]}/${scp[2]}` : remote);
    if (url.protocol === 'ssh:') url = new URL(`https://${url.hostname}${url.pathname}`);
    if (!['https:', 'http:'].includes(url.protocol)) return null;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    url.pathname = url.pathname.replace(/\.git\/?$/, '');
    return url.href.replace(/\/$/, '');
  } catch {
    return null;
  }
}
