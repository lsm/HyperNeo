import type { ArtifactRef } from '@hyperneo/shared/types/artifact-file';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import { captureSignoffFiles } from './pr-file-operation.ts';

export function signoffSummary(body: string) {
  const lines = body
    .replace(/<!--[\s\S]*?-->|<img\b[^>]*>|!\[[^\]]*\]\([^)]*\)/gi, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/<[^>]*>|\*\*|^\s*[-*#]+\s+/g, '').trim())
    .filter(
      (line) =>
        line &&
        !/^(\||Agent\s*:|Closes #|Co-authored-by:|https?:|\/|^\x60?\S+\/\S+\x60?$)/i.test(line) &&
        !line.includes('](')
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

export function signoffImages(url: string, body: string) {
  const repo = url.split('/pull/')[0].toLowerCase();
  const images: { sha: string; path: string; label: string }[] = [];
  let headers: string[] = [];
  const lines = body.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (/^\s*\|?\s*:?-{3,}\s*\|/.test(line)) headers = lines[index - 1]?.split('|') ?? [];
    if (!line.includes('|')) headers = [];
    for (const match of line.matchAll(
      /<img\b[^>]*?\ssrc\s*=\s*["']([^"']+)["'][^>]*>|!\[([^\]]*)\]\(\s*<?([^\s)>]+)>?[^)]*\)/gi
    )) {
      const blob =
        /^(https:\/\/github\.com\/[\w.-]+\/[\w.-]+)\/blob\/([a-f0-9]{40})\/([^?#]+)/i.exec(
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
        headers[column] || match[2] || /\salt=["']([^"']+)/i.exec(match[0])?.[1] || '';
      const label = /\bbefore\b/i.test(caption)
        ? 'Before'
        : /\bafter\b/i.test(caption)
          ? 'After'
          : '';
      images.push({ sha, path, label });
      if (images.length === 6) return images;
    }
  }
  return images;
}

export type MergePreview = { askId: string; artifacts: ArtifactRef[] };

export async function captureMergePreview(
  db: Database,
  askId: string,
  url: string,
  images: ReturnType<typeof signoffImages>,
  current: () => Promise<boolean>
) {
  const preview: MergePreview = { askId, artifacts: [] };
  for (const { sha, path, label } of images) {
    const result = await captureSignoffFiles(db, askId, url, sha, [path], current, label).catch(
      () => null
    );
    const file = result?.artifacts?.[0];
    if (file?.kind !== 'image') continue;
    preview.artifacts.push(file);
  }
  return preview;
}
