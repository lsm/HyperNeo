import {
  SPACE_ENDED_TASK_SESSIONS,
  SPACE_MESSAGE_TASKS,
  SPACE_OWNED_SESSIONS,
  SPACE_TOOL_DEFAULTS,
  spaceOwnsWorkspace,
  spaceSlotSkillVetoes,
} from '../space-storage-hooks.ts';
import { SPACE_CALLER_ROLES } from '../../session-resolution/caller-roles.ts';
import { SPACE_INVENTORY_SOURCES } from '../space-inventory-sources.ts';
import type { Database as BunDatabase } from '../../../../daemon/src/storage/sqlite-compat.ts';
import type { SchemaExtension } from '../../../../daemon/src/storage/schema/extensions.ts';
import { migrateLegacyArtifactsToShapes } from './workflow-artifact-shapes.ts';
import { runSpaceMigration566 } from './m566-space-thinking-levels.ts';
import { createSpaceGitHubIndexes, createSpaceGitHubTables } from './space-github.ts';
import { createEvolutionTables } from './evolution.ts';
import { createLongHorizonAgentTables } from './long-horizon-agents.ts';
import { createSpaceSessionEventSubscriptionTables } from './space-session-event-subscriptions.ts';
import { createSpaceAgentTemplatesTable } from './space-agent-templates.ts';
import { createWorkflowEventSubscriptionTables } from './workflow-event-subscriptions.ts';
import { createTaskMessageRows } from './task-message-rows.ts';
import { runMigration419 } from './m419-task-message-body-triggers.ts';
import spaceBaseline from './baseline-space-v077.json' with { type: 'json' };

function createAgentMemoryTables(db: BunDatabase): void {
  db.exec(`
		CREATE TABLE IF NOT EXISTS space_agent_memory (
			id INTEGER PRIMARY KEY,
			key TEXT NOT NULL,
			space_id TEXT NOT NULL,
			content TEXT NOT NULL,
			tags TEXT NOT NULL DEFAULT '',
			created_by_session TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			access_count INTEGER NOT NULL DEFAULT 0,
			last_accessed_at INTEGER,
			embedding_status TEXT NOT NULL DEFAULT 'pending'
				CHECK(embedding_status IN ('pending', 'ready', 'failed')),
			embedding_model TEXT,
			embedding_updated_at INTEGER,
			embedding_error TEXT,
			embedding_revision INTEGER NOT NULL DEFAULT 0,
			embedding_token TEXT NOT NULL DEFAULT '',
			UNIQUE(space_id, key),
			FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE
		)
	`);
  db.exec(`
		CREATE VIRTUAL TABLE IF NOT EXISTS space_agent_memory_fts USING fts5(
			key,
			content,
			tags,
			content='space_agent_memory',
			content_rowid='id',
			tokenize='trigram'
		)
	`);
  db.exec(`
		CREATE TABLE IF NOT EXISTS memory_vectors (
			memory_id INTEGER PRIMARY KEY,
			embedding BLOB NOT NULL,
			dimensions INTEGER NOT NULL,
			model TEXT NOT NULL,
			updated_at INTEGER NOT NULL,
			FOREIGN KEY (memory_id) REFERENCES space_agent_memory(id) ON DELETE CASCADE
		)
	`);
  db.exec(`
		CREATE TABLE IF NOT EXISTS space_agent_core_memory (
			space_id TEXT NOT NULL,
			memory_id INTEGER NOT NULL,
			score REAL NOT NULL,
			rank INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY (space_id, memory_id),
			UNIQUE(space_id, rank),
			FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE,
			FOREIGN KEY (memory_id) REFERENCES space_agent_memory(id) ON DELETE CASCADE
		)
	`);
  db.exec(`
		CREATE TRIGGER IF NOT EXISTS space_agent_memory_ai
		AFTER INSERT ON space_agent_memory BEGIN
			INSERT INTO space_agent_memory_fts(rowid, key, content, tags)
			VALUES (new.id, new.key, new.content, new.tags);
		END
	`);
  db.exec(`
		CREATE TRIGGER IF NOT EXISTS space_agent_memory_ad
		AFTER DELETE ON space_agent_memory BEGIN
			INSERT INTO space_agent_memory_fts(space_agent_memory_fts, rowid, key, content, tags)
			VALUES ('delete', old.id, old.key, old.content, old.tags);
		END
	`);
  db.exec(`
		CREATE TRIGGER IF NOT EXISTS space_agent_memory_au
		AFTER UPDATE OF key, content, tags ON space_agent_memory BEGIN
			INSERT INTO space_agent_memory_fts(space_agent_memory_fts, rowid, key, content, tags)
			VALUES ('delete', old.id, old.key, old.content, old.tags);
			INSERT INTO space_agent_memory_fts(rowid, key, content, tags)
			VALUES (new.id, new.key, new.content, new.tags);
		END
	`);
}

function createSpaceTables(db: BunDatabase): void {
  createAgentMemoryTables(db);
  db.exec(`
      CREATE TABLE IF NOT EXISTS space_goals (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active'
          CHECK(status IN ('active', 'paused', 'completed', 'archived')),
        type TEXT NOT NULL DEFAULT 'one_shot'
          CHECK(type IN ('one_shot', 'measurable', 'recurring')),
        priority TEXT NOT NULL DEFAULT 'normal'
          CHECK(priority IN ('low', 'normal', 'high', 'urgent')),
        labels TEXT NOT NULL DEFAULT '[]',
        metrics TEXT NOT NULL DEFAULT '{}',
        summary TEXT NOT NULL DEFAULT '',
        progress INTEGER NOT NULL DEFAULT 0,
        next_steps TEXT NOT NULL DEFAULT '[]',
        preferred_workflow_id TEXT,
        task_schedule_id TEXT,
        auto_trigger_next INTEGER NOT NULL DEFAULT 0,
        pending_next_run INTEGER NOT NULL DEFAULT 0,
        active_task_id TEXT,
        last_task_id TEXT,
        last_check_in_at INTEGER,
        next_check_in_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER,
        revision INTEGER NOT NULL DEFAULT 0,
        owner_session_id TEXT,
        done_test TEXT,
        mandate_ref TEXT,
        mandate_rev TEXT,
        works_note TEXT,
        works_note_through INTEGER,
        facts_lines TEXT,
        FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE
      )
    `);
  db.exec(`
	      CREATE TABLE IF NOT EXISTS space_goal_events (
	        id TEXT PRIMARY KEY,
	        space_id TEXT,
	        goal_id TEXT NOT NULL,
	        event_type TEXT NOT NULL
	          CHECK(event_type IN ('created', 'updated', 'status_changed', 'task_triggered', 'task_queued', 'task_terminal', 'schedule_updated', 'journal_compacted')),
	        source TEXT NOT NULL
	          CHECK(source IN ('rpc', 'space_agent_tool', 'workflow_node_agent', 'scheduler', 'system', 'neo', 'human')),
	        source_task_id TEXT,
	        source_session_id TEXT,
	        previous_state TEXT,
	        new_state TEXT,
	        diff TEXT,
	        note TEXT,
	        created_at INTEGER NOT NULL,
	        FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE,
	        FOREIGN KEY (goal_id) REFERENCES space_goals(id) ON DELETE CASCADE,
	        FOREIGN KEY (source_task_id) REFERENCES space_tasks(id) ON DELETE SET NULL
	      )
	    `);
  db.exec(`
      CREATE TABLE IF NOT EXISTS space_goal_outcome_notifications (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        goal_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        terminal_generation INTEGER NOT NULL DEFAULT 0,
        goal_revision INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending', 'superseded', 'acknowledged', 'rejected')),
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(goal_id, task_id, terminal_generation),
        FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE,
        FOREIGN KEY (goal_id) REFERENCES space_goals(id) ON DELETE CASCADE,
        FOREIGN KEY (task_id) REFERENCES space_tasks(id) ON DELETE CASCADE
      )
    `);
  db.exec(`
      CREATE TABLE IF NOT EXISTS space_agent_inactivity_config (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0,
        threshold_ms INTEGER,
        prompt TEXT,
        config_revision INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(space_id, agent_id),
        FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE,
        FOREIGN KEY (agent_id) REFERENCES space_long_horizon_agents(id) ON DELETE CASCADE
      )
    `);
  db.exec(`
      CREATE TABLE IF NOT EXISTS space_agent_inactivity_claims (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        claim_key TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'accepted'
          CHECK(state IN ('none', 'accepted', 'in_flight')),
        window_anchored_at INTEGER NOT NULL,
        attempt_generation INTEGER NOT NULL DEFAULT 0,
        owner_token TEXT,
        config_revision INTEGER,
        degraded INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(space_id, agent_id),
        FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE,
        FOREIGN KEY (agent_id) REFERENCES space_long_horizon_agents(id) ON DELETE CASCADE
      )
    `);
  createSpaceGitHubTables(db);
  createEvolutionTables(db);
  createLongHorizonAgentTables(db);
  createSpaceSessionEventSubscriptionTables(db);
  createSpaceAgentTemplatesTable(db);
  createWorkflowEventSubscriptionTables(db);
  createTaskMessageRows(db);
  runMigration419(db);
}

function createSpaceIndexes(db: BunDatabase): void {
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_space_agent_memory_space ON space_agent_memory(space_id)`
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_space_agent_memory_updated ON space_agent_memory(space_id, updated_at DESC)`
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_space_agent_memory_access ON space_agent_memory(space_id, last_accessed_at DESC)`
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_space_agent_memory_embedding_status ON space_agent_memory(space_id, embedding_status)`
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_space_agent_core_memory_rank ON space_agent_core_memory(space_id, rank)`
  );
  db.exec(`
      CREATE INDEX IF NOT EXISTS idx_space_agent_inactivity_claims_space
      ON space_agent_inactivity_claims(space_id, agent_id)
    `);
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_space_goals_next_check_in ON space_goals(status, next_check_in_at)`
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_space_goal_events_goal_created ON space_goal_events(goal_id, created_at DESC)`
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_space_goal_events_space_created ON space_goal_events(space_id, created_at DESC)`
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_space_goal_events_source_task ON space_goal_events(source_task_id, created_at DESC)`
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_goal_outcome_notifications_goal_pending
      ON space_goal_outcome_notifications(goal_id, status, created_at)`
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_goal_outcome_notifications_task
      ON space_goal_outcome_notifications(task_id, terminal_generation)`
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_goal_outcome_notifications_pending_created
      ON space_goal_outcome_notifications(status, created_at)`
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_goal_outcome_notifications_space_pending
      ON space_goal_outcome_notifications(space_id, status, created_at)`
  );
  createSpaceGitHubIndexes(db);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_space_goals_space ON space_goals(space_id, status)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_space_goals_schedule ON space_goals(task_schedule_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_space_goals_active_task ON space_goals(active_task_id)`);
}

export const SPACE_SCHEMA: SchemaExtension = {
  id: 'space',
  callerRoles: SPACE_CALLER_ROLES,
  tables: createSpaceTables,
  indexes: createSpaceIndexes,
  baseline: {
    statements: spaceBaseline,
    presentWhenTable: 'spaces',
    includes: ['space_migration_420', 'space_migration_444', 'space_migration_566'],
    upgradeFloor: 'space_migration_444',
  },
  sessionSkillVetoes: spaceSlotSkillVetoes,
  repair: migrateLegacyArtifactsToShapes,
  toolDefaults: SPACE_TOOL_DEFAULTS,
  messageTasks: SPACE_MESSAGE_TASKS,
  inventory: SPACE_INVENTORY_SOURCES,
  ownedSessions: SPACE_OWNED_SESSIONS,
  endedTaskSessions: SPACE_ENDED_TASK_SESSIONS,
  ownsWorkspace: spaceOwnsWorkspace,
  githubTables: {
    watched: 'space_github_watched_repos',
    settings: 'space_github_source_settings',
    owners: 'spaces',
  },
  migrations: { space_migration_566: runSpaceMigration566 },
};
