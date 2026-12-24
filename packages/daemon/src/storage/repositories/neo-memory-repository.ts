import superpipe, { type PipelineAPI } from 'superpipe';
import { emitStructuredLogEvent, Logger } from '../../lib/logger.ts';
import type { DbGateway } from '../db-gateway/db-gateway.ts';
import { embedQueryOrNull } from '../vector-similarity.ts';
import type { AgentMemoryEmbedder } from './agent-memory-transformers.ts';
import { type NeoMemory, neoMemoryReads, neoMemoryWrites } from './neo-memory-worker.ts';

export type { NeoMemory } from './neo-memory-worker.ts';

const RRF_K = 60;
const INJECTION_VECTOR_BUDGET_MS = 3_000;
const log = new Logger('neo-memory-repository');
const sentences = new Intl.Segmenter('en', { granularity: 'sentence' });
const embeddingPrefix = /(?:(?:[\p{Script=Latin}\p{N}]{1,3}|\S)\s*){1,100}/u;

const splitQuery = (superpipe({})('memory.injection.splitQuery') as PipelineAPI)
  .input(['text', 'maxChunks'])
  .pipe((text: string) => sentences.segment(text), ['text'], 'segments')
  .pipe(
    (segments: Intl.Segments, maxChunks: number) => {
      const chunks: string[] = [];
      for (const { segment } of segments) {
        const prefix = segment.match(embeddingPrefix)?.[0];
        if (!prefix) continue;
        chunks.push(prefix.trimEnd());
        if (chunks.length === maxChunks) break;
      }
      return chunks;
    },
    ['segments', 'maxChunks'],
    'chunks'
  )
  .end('chunks') as (text: string, maxChunks: number) => string[];

function splitQueryForEmbedding(text: string, maxChunks = 4): string[] {
  return splitQuery(text, maxChunks);
}

export class NeoMemoryRepository {
  constructor(
    private readonly gateway: DbGateway,
    private readonly embedder: () => AgentMemoryEmbedder | undefined = () => undefined
  ) {}

  async save(input: { key: string; content: string; sessionId?: string }) {
    const memory = await this.gateway.call(neoMemoryWrites, 'save', input);
    this.startFill();
    return memory;
  }

  read(key: string) {
    return this.gateway.call(neoMemoryReads, 'read', key);
  }

  list() {
    return this.gateway.call(neoMemoryReads, 'list');
  }

  delete(key: string) {
    return this.gateway.call(neoMemoryWrites, 'delete', key);
  }

  async search(query: string, limit: number): Promise<NeoMemory[]> {
    const fts = await this.gateway.call(neoMemoryReads, 'search', query, limit);
    const vector = await this.searchVector([query], limit);
    return this.fuseResults(fts, vector, limit);
  }

  async searchForInjection(
    query: string,
    limit: number,
    budgetMs = INJECTION_VECTOR_BUDGET_MS
  ): Promise<NeoMemory[]> {
    const fts = await this.gateway.call(neoMemoryReads, 'search', query, limit);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), budgetMs);
    });
    const vector = await Promise.race([
      this.searchVector(splitQueryForEmbedding(query), limit),
      deadline,
    ]).finally(() => clearTimeout(timer));
    emitStructuredLogEvent({
      level: 'info',
      args: ['neo_memory.injection_vector'],
      source: 'logger',
      module: 'hyperneo:daemon:neo-memory-repository',
      metadata: { outcome: vector === null ? 'timed_out' : vector.length ? 'used' : 'no_hits' },
    });
    return vector === null ? fts : this.fuseResults(fts, vector, limit);
  }

  private fuseResults(fts: NeoMemory[], vector: NeoMemory[], limit: number): NeoMemory[] {
    const scores = new Map<string, { memory: NeoMemory; score: number }>();
    for (const hits of [fts, vector])
      hits.forEach((memory, index) => {
        const entry = scores.get(memory.key) ?? { memory, score: 0 };
        entry.score += 1 / (RRF_K + index + 1);
        scores.set(memory.key, entry);
      });
    return [...scores.values()]
      .sort((a, b) => b.score - a.score || b.memory.updatedAt - a.memory.updatedAt)
      .slice(0, limit)
      .map((entry) => entry.memory);
  }

  private async searchVector(chunks: string[], limit: number): Promise<NeoMemory[]> {
    const embedder = this.embedder();
    if (!embedder) return [];
    const vectors = (
      await Promise.all(chunks.map((chunk) => embedQueryOrNull(embedder, chunk)))
    ).filter((vector) => vector !== null);
    if (vectors.length === 0) return [];
    this.startFill();
    return this.gateway.call(neoMemoryReads, 'searchVector', vectors, embedder.model, limit);
  }

  private startFill(): void {
    this.fillVectors().catch((error) => log.error('Neo memory vector fill failed:', error));
  }

  private async fillVectors(): Promise<void> {
    const embedder = this.embedder();
    if (!embedder) return;
    for (let afterId = 0; ; ) {
      const rows = await this.gateway.call(neoMemoryReads, 'unembedded', embedder.model, afterId);
      if (rows.length === 0) return;
      for (const row of rows) {
        afterId = row.id;
        const passage = await embedQueryOrNull(
          { embedQuery: (text) => embedder.embedPassage(text) },
          row.text
        );
        if (passage)
          await this.gateway.call(
            neoMemoryWrites,
            'storeVector',
            row.id,
            row.content,
            embedder.model,
            passage
          );
      }
    }
  }
}
