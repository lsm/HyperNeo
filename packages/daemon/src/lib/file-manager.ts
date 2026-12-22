import { join, normalize, relative } from 'node:path';
import { stat, readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';

export interface FileInfo {
  path: string;
  name: string;
  type: 'file' | 'directory';
  size?: number;
  mtime?: string;
}

const STAT_CONCURRENCY = 16;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export class FileManager {
  constructor(private workspacePath: string) {}

  private validatePath(targetPath: string): string {
    const normalizedWorkspace = normalize(this.workspacePath);
    const normalizedTarget = normalize(join(this.workspacePath, targetPath));

    const rel = relative(normalizedWorkspace, normalizedTarget);

    if (rel.startsWith('..') || rel === '..') {
      throw new Error('Path traversal detected - access denied');
    }

    return normalizedTarget;
  }

  async readFile(
    filePath: string,
    encoding: 'utf-8' | 'base64' = 'utf-8'
  ): Promise<{
    path: string;
    content: string;
    encoding: string;
    size: number;
    mtime: string;
  }> {
    const absolutePath = this.validatePath(filePath);

    if (!existsSync(absolutePath)) {
      throw new Error(`File not found: ${filePath}`);
    }

    const stats = await stat(absolutePath);
    if (stats.isDirectory()) {
      throw new Error(`Path is a directory, not a file: ${filePath}`);
    }

    let content: string;
    if (encoding === 'base64') {
      const bytes = await readFile(absolutePath);
      content = bytes.toString('base64');
    } else {
      content = await readFile(absolutePath, 'utf-8');
    }

    return {
      path: filePath,
      content,
      encoding,
      size: stats.size,
      mtime: stats.mtime.toISOString(),
    };
  }

  async listDirectory(dirPath: string = '.', recursive: boolean = false): Promise<FileInfo[]> {
    const absolutePath = this.validatePath(dirPath);

    if (!existsSync(absolutePath)) {
      throw new Error(`Directory not found: ${dirPath}`);
    }

    const stats = await stat(absolutePath);
    if (!stats.isDirectory()) {
      throw new Error(`Path is not a directory: ${dirPath}`);
    }

    const files: FileInfo[] = [];

    if (recursive) {
      await this.walkDirectory(absolutePath, files);
    } else {
      const entries = await readdir(absolutePath, { withFileTypes: true });
      const entryStats = await mapWithConcurrency(entries, STAT_CONCURRENCY, (entry) =>
        stat(join(absolutePath, entry.name))
      );

      for (const [index, entry] of entries.entries()) {
        const entryPath = join(absolutePath, entry.name);
        const relativePath = relative(this.workspacePath, entryPath);

        files.push({
          path: relativePath,
          name: entry.name,
          type: entry.isDirectory() ? 'directory' : 'file',
          size: entry.isFile() ? entryStats[index].size : undefined,
          mtime: entryStats[index].mtime.toISOString(),
        });
      }
    }

    return files.sort((a, b) => {
      if (a.type !== b.type) {
        return a.type === 'directory' ? -1 : 1;
      }
      return a.name.localeCompare(b.name);
    });
  }

  private async walkDirectory(dirPath: string, files: FileInfo[]): Promise<void> {
    const entries = await readdir(dirPath, { withFileTypes: true });
    const entryStats = await mapWithConcurrency(entries, STAT_CONCURRENCY, (entry) =>
      stat(join(dirPath, entry.name))
    );

    for (const [index, entry] of entries.entries()) {
      const entryPath = join(dirPath, entry.name);
      const relativePath = relative(this.workspacePath, entryPath);

      files.push({
        path: relativePath,
        name: entry.name,
        type: entry.isDirectory() ? 'directory' : 'file',
        size: entry.isFile() ? entryStats[index].size : undefined,
        mtime: entryStats[index].mtime.toISOString(),
      });

      if (entry.isDirectory()) {
        await this.walkDirectory(entryPath, files);
      }
    }
  }

  getWorkspacePath(): string {
    return this.workspacePath;
  }
}
