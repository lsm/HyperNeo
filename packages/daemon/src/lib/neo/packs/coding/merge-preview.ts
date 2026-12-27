export function signoffSummary(body: string) {
  const lines = body
    .replace(/<!--[\s\S]*?-->|<img\b[^>]*>|!\[[^\]]*\]\([^)]*\)/gi, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/<[^>]*>|\*\*|^\s*[-*#]+\s+/g, '').trim())
    .map((line) => {
      const links = /\[([^\]]*)\]\([^)]*\)/g;
      return /[\p{L}\p{N}]/u.test(line.replace(links, '')) ? line.replace(links, '$1') : '';
    })
    .filter(
      (line) =>
        line &&
        !/^(\||Agent\s*:|Closes #|Co-authored-by:|https?:|\/|^\x60?\S+\/\S+\x60?$)/i.test(line)
    );
  const verified = lines.find((line) => /^(verified|verification|tested)\b/i.test(line));
  return (
    [
      lines
        .filter((line) => line !== verified)
        .slice(0, 4)
        .join('\n')
        .slice(0, 500),
      verified?.slice(0, 300),
    ]
      .filter(Boolean)
      .join('\n') || null
  );
}

export function signoffImages(url: string, body: string, selection: 'all' | 'comparison' = 'all') {
  const repo = url.split('/pull/')[0].toLowerCase();
  const images: { sha: string; path: string; label: string }[] = [];
  let headers: string[] = [];
  let fence = '';
  const lines = body
    .replace(/<!--[\s\S]*?-->/g, '')
    .split(/\r?\n/)
    .map((line) => {
      if (fence) {
        const end = /^\s*(\x60{3,}|~{3,})\s*$/.exec(line)?.[1];
        if (end?.startsWith(fence)) fence = '';
        return '';
      }
      fence = /^\s*(\x60{3,}(?!\x60)(?=[^\x60]*$)|~{3,})/.exec(line)?.[1] ?? '';
      return fence ? '' : line.replace(/(?<!\x60)(\x60+)(?!\x60).*?(?<!\x60)\1(?!\x60)/g, ' ');
    });
  for (const [index, line] of lines.entries()) {
    if (/^\s*\|?\s*:?-{3,}\s*\|/.test(line)) headers = lines[index - 1]?.split('|') ?? [];
    if (!line.includes('|')) headers = [];
    for (const match of line.matchAll(
      /<img\b[^>]*?\ssrc\s*=\s*["']([^"']+)["'][^>]*>|!?\[([^\]]*)\]\(\s*<?([^\s)>]+)>?[^)]*\)/gi
    )) {
      const blob =
        /^(https:\/\/[\w.-]+(?::\d+)?\/[\w.-]+\/[\w.-]+)\/(?:blob|raw)\/([a-f0-9]{40})\/([^?#]+)/i.exec(
          match[1] ?? match[3]
        );
      if (!blob || blob[1].toLowerCase() !== repo) continue;
      let path: string;
      try {
        path = decodeURIComponent(blob[3]);
      } catch {
        continue;
      }
      const sha = blob[2].toLowerCase();
      if (
        !/\.(png|jpe?g|gif|webp)$/i.test(path) ||
        images.some((img) => img.sha === sha && img.path === path)
      )
        continue;
      const column = line.slice(0, match.index).split('|').length - 1;
      const caption =
        [headers[column], match[2], /\salt=["']([^"']+)/i.exec(match[0])?.[1]].find(
          (text) => text && /\b(before|after)\b/i.test(text)
        ) ?? '';
      const label = /\bbefore\b/i.test(caption)
        ? 'Before'
        : /\bafter\b/i.test(caption)
          ? 'After'
          : '';
      if (selection === 'comparison') {
        if (!label) continue;
        if (images.length === 5 && images.every((image) => image.label === label)) continue;
      }
      images.push({ sha, path, label });
      if (images.length === 6) return images;
    }
  }
  return images;
}

export function signoffComparison(url: string, body = '') {
  const images = signoffImages(url, body, 'comparison');
  const labels = new Set(images.map(({ label }) => label));
  return labels.has('Before') && labels.has('After') ? images : [];
}
