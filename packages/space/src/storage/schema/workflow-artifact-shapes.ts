import {
  type ArtifactShape,
  deriveArtifactKey,
  isArtifactShape,
  normalizeLinkData,
  resolveLegacyShape,
} from '@hyperneo/shared';
import type { Database as BunDatabase } from '../../../../daemon/src/storage/sqlite-compat.ts';
import { schemaTableExists } from '../../../../daemon/src/storage/schema/extensions.ts';

// Runs at every start: old workflow run artifacts get the current shapes.
export function migrateLegacyArtifactsToShapes(db: BunDatabase): void {
  if (!schemaTableExists(db, 'workflow_run_artifacts')) return;

  const legacyCount = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM workflow_run_artifacts
          WHERE artifact_type NOT IN ('link','commit_set','check','metric','decision','note')`
      )
      .get() as { n: number }
  ).n;
  if (legacyCount === 0) return;

  interface Row {
    id: string;
    run_id: string;
    node_id: string;
    artifact_type: string;
    artifact_key: string;
    data: string;
    created_at: number;
    updated_at: number;
  }
  interface Plan {
    id: string;
    runId: string;
    nodeId: string;
    type: string;
    key: string;
    data: string;
    changed: boolean;
    createdAt: number;
    updatedAt: number;
  }

  const rows = db
    .prepare(
      `SELECT id, run_id, node_id, artifact_type, artifact_key, data, created_at, updated_at
         FROM workflow_run_artifacts`
    )
    .all() as Row[];

  const plans: Plan[] = [];
  for (const row of rows) {
    if (isArtifactShape(row.artifact_type)) {
      plans.push({
        id: row.id,
        runId: row.run_id,
        nodeId: row.node_id,
        type: row.artifact_type,
        key: row.artifact_key,
        data: row.data,
        changed: false,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      });
      continue;
    }

    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(row.data) as Record<string, unknown>;
    } catch {
      data = {};
    }
    const originalType = row.artifact_type;
    const originalKey = row.artifact_key ?? '';
    const shape = resolveLegacyShape(originalType, data);

    let newType: string;
    let newKey: string;
    let newData: Record<string, unknown>;
    if (!shape) {
      newType = 'note';
      newKey = originalKey || originalType;
      newData = { ...data, _legacyType: originalType };
    } else {
      newType = shape;
      newData = data;
      if (shape === 'link') {
        newData = normalizeLinkData(data);
        if (originalType === 'pr' && !newData.kind) {
          newData = { ...newData, kind: 'pr' };
        } else if (originalType === 'result' && !newData.kind) {
          if (typeof data.pr_url === 'string' || typeof data.prUrl === 'string')
            newData = { ...newData, kind: 'pr' };
          else if (typeof data.review_url === 'string') newData = { ...newData, kind: 'review' };
        }
      } else if (shape === 'decision' && originalType === 'review' && !data.kind) {
        newData = { ...data, kind: 'review' };
      }
      if (originalType === 'progress') {
        newKey = 'current';
      } else {
        newKey = originalKey || deriveArtifactKey(shape as ArtifactShape, newData);
      }
    }

    plans.push({
      id: row.id,
      runId: row.run_id,
      nodeId: row.node_id,
      type: newType,
      key: newKey,
      data: JSON.stringify(newData),
      changed: true,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }

  const winnerById = new Map<string, Plan>();
  const loserIds: string[] = [];
  for (const plan of plans) {
    const groupKey = `${plan.runId}|${plan.nodeId}|${plan.type}|${plan.key}`;
    const existing = winnerById.get(groupKey);
    if (!existing) {
      winnerById.set(groupKey, plan);
      continue;
    }
    const keepsExisting =
      existing.updatedAt > plan.updatedAt ||
      (existing.updatedAt === plan.updatedAt && existing.createdAt >= plan.createdAt);
    if (keepsExisting) {
      loserIds.push(plan.id);
    } else {
      loserIds.push(existing.id);
      winnerById.set(groupKey, plan);
    }
  }

  const deleteStmt = db.prepare(`DELETE FROM workflow_run_artifacts WHERE id = ?`);
  for (const id of loserIds) deleteStmt.run(id);

  const updateStmt = db.prepare(
    `UPDATE workflow_run_artifacts SET artifact_type = ?, artifact_key = ?, data = ? WHERE id = ?`
  );
  for (const plan of winnerById.values()) {
    if (!plan.changed) continue;
    updateStmt.run(plan.type, plan.key, plan.data, plan.id);
  }
}
