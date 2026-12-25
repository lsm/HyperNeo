CREATE TABLE migration_markers (
      key TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );

CREATE TABLE short_id_counters (
			entity_type TEXT NOT NULL,
			scope_id    TEXT NOT NULL,
			counter     INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (entity_type, scope_id)
		);

CREATE TABLE app_mcp_servers (
      id TEXT PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      description TEXT,
      source_type TEXT NOT NULL CHECK(source_type IN ('stdio', 'sse', 'http')),
      command TEXT,
      args TEXT,
      env TEXT,
      url TEXT,
      headers TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER,
      updated_at INTEGER
    , source TEXT, source_path TEXT, last_attach_error TEXT, auth TEXT);

CREATE TABLE skills (
      id TEXT PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      display_name TEXT NOT NULL,
      description TEXT NOT NULL,
      source_type TEXT NOT NULL,
      config TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      built_in INTEGER NOT NULL DEFAULT 0,
      validation_status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL
    );

CREATE TABLE workspace_history (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			path TEXT NOT NULL UNIQUE,
			last_used_at INTEGER NOT NULL,
			use_count INTEGER NOT NULL DEFAULT 1
		);

CREATE TABLE mcp_enablement (
			server_id  TEXT NOT NULL REFERENCES app_mcp_servers(id) ON DELETE CASCADE,
			scope_type TEXT NOT NULL CHECK (scope_type IN ('space', 'room', 'session')),
			scope_id   TEXT NOT NULL,
			enabled    INTEGER NOT NULL CHECK (enabled IN (0, 1)),
			PRIMARY KEY (server_id, scope_type, scope_id)
		);

CREATE TABLE tool_continuation_recovery (
			tool_use_id TEXT PRIMARY KEY,
			session_id TEXT NOT NULL,
			execution_id TEXT,
			workflow_run_id TEXT,
			status TEXT NOT NULL DEFAULT 'active'
				CHECK(status IN ('active', 'waiting_rebind', 'rebound', 'failed', 'expired', 'consumed')),
			attempts_409 INTEGER NOT NULL DEFAULT 0,
			recovery_reason TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			expires_at INTEGER NOT NULL
		);

CREATE TABLE tool_continuation_inbox (
			id TEXT PRIMARY KEY,
			tool_use_id TEXT NOT NULL,
			session_id TEXT NOT NULL,
			execution_id TEXT,
			workflow_run_id TEXT,
			status TEXT NOT NULL DEFAULT 'pending'
				CHECK(status IN ('pending', 'rebound', 'failed', 'expired')),
			request_json TEXT NOT NULL,
			recovery_reason TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			expires_at INTEGER NOT NULL
		);

CREATE TABLE mcp_audit_log (
				id TEXT PRIMARY KEY,
				timestamp INTEGER NOT NULL,
				agent_name TEXT DEFAULT NULL,
				session_id TEXT DEFAULT NULL,
				tool_name TEXT NOT NULL,
				params_summary TEXT DEFAULT NULL,
				space_id TEXT DEFAULT NULL,
				task_id TEXT DEFAULT NULL,
				workflow_run_id TEXT DEFAULT NULL
			);

CREATE TABLE external_event_extension_configs (
			source TEXT PRIMARY KEY,
			globally_enabled INTEGER NOT NULL DEFAULT 0 CHECK(globally_enabled IN (0, 1)),
			capabilities_json TEXT NOT NULL DEFAULT '{}',
			secrets_ref TEXT DEFAULT NULL,
			settings_json TEXT NOT NULL DEFAULT '{}',
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		);

CREATE TABLE provider_credentials (
      provider_id TEXT PRIMARY KEY,
      encrypted_data BLOB NOT NULL,
      iv BLOB NOT NULL,
      tag BLOB NOT NULL,
      updated_at INTEGER NOT NULL
    );

CREATE TABLE providers (
      id TEXT PRIMARY KEY,
      provider_id TEXT UNIQUE NOT NULL,
      display_name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('built_in', 'custom_endpoint')),
      auth_type TEXT NOT NULL CHECK(auth_type IN ('api_key', 'oauth', 'none')),
      is_enabled INTEGER NOT NULL DEFAULT 1,
      is_default INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      base_url TEXT,
      config_json TEXT,
      custom_endpoint_config_json TEXT,
      health_status TEXT NOT NULL DEFAULT 'unknown' CHECK(health_status IN ('unknown', 'healthy', 'unhealthy')),
      last_health_check_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    , needs_login_at INTEGER DEFAULT NULL);

CREATE TABLE delivery_turn_end (
      session_id TEXT NOT NULL,
      message_uuid TEXT NOT NULL,
      ended_at TEXT NOT NULL,
      PRIMARY KEY (session_id, message_uuid)
    );

CREATE TABLE delivery_consumed_seq (
      singleton INTEGER PRIMARY KEY DEFAULT 1,
      next_seq INTEGER NOT NULL DEFAULT 1
    );

CREATE TABLE migration_space_reclaims (
      migration_key TEXT PRIMARY KEY,
      reclaimed_at INTEGER NOT NULL
    );

CREATE TABLE daemon_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      config_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
	        workspace_path TEXT,
        created_at TEXT NOT NULL,
        last_active_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active', 'paused', 'ended', 'archived', 'pending_worktree_choice')),
        config TEXT NOT NULL,
        metadata TEXT NOT NULL,
        is_worktree INTEGER DEFAULT 0,
        worktree_path TEXT,
        main_repo_path TEXT,
        worktree_branch TEXT,
        git_branch TEXT,
        sdk_session_id TEXT,
        acp_session_id TEXT,
        sdk_origin_path TEXT,
        available_commands TEXT,
        processing_state TEXT,
        last_error TEXT,
        archived_at TEXT,
        parent_id TEXT,
        type TEXT DEFAULT 'worker' CHECK(type IN ('worker', 'room_chat', 'planner', 'coder', 'leader', 'general', 'lobby', 'spaces_global', 'space_task_agent', 'space_chat')),
        session_context TEXT,
        -- VIRTUAL generated columns exposing the frequently-filtered
        -- session_context keys as plain columns so room/space/task predicates
        -- avoid per-row json_extract and can use plain indexes. Guarded by
        -- json_valid so malformed contexts read as NULL. Migration 200 adds
        -- them to pre-existing databases.
        room_id TEXT GENERATED ALWAYS AS (CASE WHEN json_valid(session_context) THEN json_extract(session_context, '$.roomId') END) VIRTUAL,
        space_id TEXT GENERATED ALWAYS AS (CASE WHEN json_valid(session_context) THEN json_extract(session_context, '$.spaceId') END) VIRTUAL,
        task_id TEXT GENERATED ALWAYS AS (CASE WHEN json_valid(session_context) THEN json_extract(session_context, '$.taskId') END) VIRTUAL,
        -- Maintained counter of visible top-level SDK messages (the badge
        -- predicate: non-subagent, non-deferred user, non-hidden subtype). Read
        -- directly by spaceSessions.bySpace instead of a correlated COUNT(*)
        -- per session per poll. Maintained by SDKMessageRepository on every
        -- sdk_messages mutation. See migration 177 for the backfill.
        visible_message_count INTEGER NOT NULL DEFAULT 0
      );

CREATE TABLE auth_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        auth_method TEXT NOT NULL CHECK(auth_method IN ('oauth', 'oauth_token', 'api_key', 'none')),
        api_key_encrypted TEXT,
        oauth_tokens_encrypted TEXT,
        oauth_token_encrypted TEXT,
        updated_at TEXT NOT NULL
      );

CREATE TABLE sdk_messages (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL,
        message_type TEXT NOT NULL,
        message_subtype TEXT,
        -- VIRTUAL generated column so subtype equality/IN filters (which must
        -- treat NULL as '') become sargable against idx_sdk_messages_session_subtype_parent.
        -- VIRTUAL = computed on read, no storage/rewrite; semantically identical
        -- to COALESCE(message_subtype,'') by construction.
        message_subtype_norm TEXT GENERATED ALWAYS AS (COALESCE(message_subtype, '')) VIRTUAL,
        sdk_message TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        send_status TEXT DEFAULT 'consumed' CHECK(send_status IN ('deferred', 'enqueued', 'submitted', 'consumed', 'failed')),
        origin TEXT DEFAULT NULL CHECK(origin IS NULL OR origin IN ('human', 'system')),
        is_renderable INTEGER NOT NULL DEFAULT 1,
        is_terminal INTEGER NOT NULL DEFAULT 0,
        -- Global, per-task conversation-turn number (#2338). Incremented at each
        -- anchor (message_type='user' AND is_renderable=1) across the whole task,
        -- maintained at insert (append-only) and backfilled by migration 178.
        -- NULL for rows with no task_id. Lets the compact feed + active roster
        -- seek recent turns instead of recomputing turns via window passes.
        conversation_turn_index INTEGER,
        parent_tool_use_id TEXT,
        task_id TEXT,
        sdk_uuid TEXT,
        -- Monotonic consumption sequence (#2463 P2): assigned at consumption
        -- (markDeliveryConsumedByUuid / updateMessageStatus consumed-flip). Rows
        -- retain their original rowid, which only reflects INSERTION order — a
        -- message queued in turn A and consumed in turn B keeps an old rowid, so
        -- the delivery re-claim boundary (hasTerminalResultAfter) must order by
        -- this consumption sequence, not rowid, to avoid matching turn A's result.
        consumed_seq INTEGER,
        replacement_metadata_normalized INTEGER NOT NULL DEFAULT 0, input_kind TEXT, is_replay INTEGER, is_synthetic INTEGER, is_error INTEGER, internal_compaction_turn INTEGER, recovery_intercepted INTEGER, recovery_billing_terminal INTEGER, info_level INTEGER, resolved INTEGER, bg_task_id TEXT, bg_tool_use_id TEXT, hook_id TEXT, first_block_type TEXT, has_tool_result INTEGER, tool_result_only INTEGER, user_status_eligible INTEGER, task_input_eligible INTEGER,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

CREATE TABLE sdk_message_replacements (
        source_message_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        task_id TEXT,
        target_uuid TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('superseded', 'retracted')),
        PRIMARY KEY (source_message_id, target_uuid, kind),
        FOREIGN KEY (source_message_id) REFERENCES sdk_messages(id) ON DELETE CASCADE
      );

CREATE TABLE message_search_pending (
        message_id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (message_id) REFERENCES sdk_messages(id) ON DELETE CASCADE
      );

CREATE TABLE global_tools_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        config TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

CREATE TABLE global_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        settings TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

CREATE TABLE session_groups (
        id TEXT PRIMARY KEY,
        group_type TEXT NOT NULL DEFAULT 'task',
        ref_id TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 0,
        metadata TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        completed_at INTEGER
      );

CREATE TABLE session_group_members (
        group_id TEXT NOT NULL REFERENCES session_groups(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        joined_at INTEGER NOT NULL,
        PRIMARY KEY (group_id, session_id)
      );

CREATE TABLE task_group_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id TEXT NOT NULL REFERENCES session_groups(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        payload_json TEXT,
        created_at INTEGER NOT NULL
      );

CREATE TABLE job_queue (
        id TEXT PRIMARY KEY,
        queue TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending', 'processing', 'completed', 'failed', 'dead')),
        payload TEXT NOT NULL DEFAULT '{}',
        result TEXT,
        error TEXT,
        priority INTEGER NOT NULL DEFAULT 0,
        max_retries INTEGER NOT NULL DEFAULT 3,
        retry_count INTEGER NOT NULL DEFAULT 0,
        run_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        heartbeat_at INTEGER,
        completed_at INTEGER
      );

CREATE TABLE session_counters (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    total_count INTEGER NOT NULL DEFAULT 0,
    archived_count INTEGER NOT NULL DEFAULT 0
  );

CREATE TABLE space_workflow_definition_versions (
			workflow_id TEXT NOT NULL,
			version_hash TEXT NOT NULL,
			space_id TEXT NOT NULL,
			payload TEXT NOT NULL,
			source TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			PRIMARY KEY (workflow_id, version_hash),
			FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE
		);

CREATE TABLE space_worktrees (
			id         TEXT PRIMARY KEY,
			space_id   TEXT NOT NULL,
			task_id    TEXT NOT NULL,
			slug       TEXT NOT NULL,
			path       TEXT NOT NULL,
			created_at INTEGER NOT NULL, completed_at INTEGER,
			UNIQUE(space_id, task_id),
			UNIQUE(space_id, slug),
			FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE,
			FOREIGN KEY (task_id) REFERENCES space_tasks(id) ON DELETE CASCADE
		);

CREATE TABLE channel_cycles (
			run_id TEXT NOT NULL,
			channel_index INTEGER NOT NULL,
			count INTEGER NOT NULL DEFAULT 0,
			max_cycles INTEGER NOT NULL DEFAULT 5,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY (run_id, channel_index),
			FOREIGN KEY (run_id) REFERENCES space_workflow_runs(id) ON DELETE CASCADE
		);

CREATE TABLE "space_workflows" (
					id TEXT PRIMARY KEY,
					space_id TEXT NOT NULL,
					name TEXT NOT NULL,
					description TEXT NOT NULL DEFAULT '',
					start_node_id TEXT,
					end_node_id TEXT,
					tags TEXT NOT NULL DEFAULT '[]',
					layout TEXT,
					channels TEXT,
					disabled INTEGER NOT NULL DEFAULT 0,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL, template_name TEXT DEFAULT NULL, template_hash TEXT DEFAULT NULL, instructions TEXT DEFAULT NULL, completion_autonomy_level INTEGER NOT NULL DEFAULT 3, post_approval TEXT DEFAULT NULL, handle TEXT DEFAULT NULL, hooks TEXT,
					FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE
				);

CREATE TABLE "space_workflow_nodes" (
					id TEXT PRIMARY KEY,
					workflow_id TEXT NOT NULL,
					name TEXT NOT NULL,
					description TEXT NOT NULL DEFAULT '',
					config TEXT,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL,
					FOREIGN KEY (workflow_id) REFERENCES space_workflows(id) ON DELETE CASCADE
				);

CREATE TABLE workflow_run_artifacts (
			id TEXT PRIMARY KEY NOT NULL,
			run_id TEXT NOT NULL,
			node_id TEXT NOT NULL,
			artifact_type TEXT NOT NULL,
			artifact_key TEXT NOT NULL DEFAULT '',
			data TEXT NOT NULL DEFAULT '{}',
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			UNIQUE(run_id, node_id, artifact_type, artifact_key),
			FOREIGN KEY (run_id) REFERENCES space_workflow_runs(id) ON DELETE CASCADE
		);

CREATE TABLE "spaces" (
					id TEXT PRIMARY KEY,
					slug TEXT NOT NULL,
					workspace_path TEXT NOT NULL UNIQUE,
					name TEXT NOT NULL,
					description TEXT NOT NULL DEFAULT '',
					background_context TEXT NOT NULL DEFAULT '',
					instructions TEXT NOT NULL DEFAULT '',
					default_model TEXT,
					allowed_models TEXT NOT NULL DEFAULT '[]',
					session_ids TEXT NOT NULL DEFAULT '[]',
					status TEXT NOT NULL DEFAULT 'active'
						CHECK(status IN ('active', 'archived')),
					autonomy_level INTEGER NOT NULL DEFAULT 1
						CHECK(autonomy_level BETWEEN 1 AND 5),
					config TEXT,
					paused INTEGER NOT NULL DEFAULT 0,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL
				, stopped INTEGER NOT NULL DEFAULT 0, task_agent_config TEXT DEFAULT NULL, setting_sources TEXT DEFAULT NULL, max_concurrent_tasks INTEGER NOT NULL DEFAULT 1);

CREATE TABLE space_external_event_deliveries (
			event_id TEXT NOT NULL,
			delivery_key TEXT NOT NULL,
			workflow_run_id TEXT NOT NULL,
			task_id TEXT NOT NULL,
			node_id TEXT NOT NULL,
			agent_name TEXT NOT NULL,
			state TEXT NOT NULL DEFAULT 'pending'
				CHECK(state IN ('pending', 'delivered', 'failed')),
			failure_reason TEXT,
			delivered_at INTEGER,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY(event_id, delivery_key),
			FOREIGN KEY (event_id) REFERENCES space_external_events(id) ON DELETE CASCADE
		);

CREATE TABLE "space_external_events" (
					id TEXT PRIMARY KEY,
					space_id TEXT NOT NULL,
					source TEXT NOT NULL,
					topic TEXT NOT NULL,
					dedupe_key TEXT NOT NULL,
					occurred_at INTEGER NOT NULL,
					ingested_at INTEGER NOT NULL,
					source_event_id TEXT,
					summary TEXT NOT NULL,
					external_url TEXT,
					payload_json TEXT NOT NULL,
					state TEXT NOT NULL DEFAULT 'published'
						CHECK(state IN ('published', 'delivered', 'failed', 'ignored')),
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL, urgency TEXT, render TEXT,
					UNIQUE(space_id, source, dedupe_key),
					FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE
				);

CREATE TABLE task_schedules (
			id TEXT PRIMARY KEY,
			space_id TEXT NOT NULL,
			title TEXT NOT NULL,
			description TEXT NOT NULL DEFAULT '',
			priority TEXT NOT NULL DEFAULT 'normal'
				CHECK(priority IN ('low', 'normal', 'high', 'urgent')),
			preferred_workflow_id TEXT DEFAULT NULL,
			labels TEXT NOT NULL DEFAULT '[]',
			metadata_json TEXT NOT NULL DEFAULT '{}',
			trigger_type TEXT NOT NULL CHECK(trigger_type IN ('cron', 'at')),
			cron_expression TEXT DEFAULT NULL,
			run_at INTEGER DEFAULT NULL,
			timezone TEXT NOT NULL DEFAULT 'UTC',
			next_run_at INTEGER DEFAULT NULL,
			last_run_at INTEGER DEFAULT NULL,
			last_created_task_id TEXT DEFAULT NULL,
			pending_job_id TEXT DEFAULT NULL,
			status TEXT NOT NULL DEFAULT 'active'
				CHECK(status IN ('active', 'paused', 'completed')),
			created_by_agent TEXT DEFAULT NULL,
			created_by_session TEXT DEFAULT NULL,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL, goal_id TEXT DEFAULT NULL,
			FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE
		);

CREATE TABLE space_external_event_source_configs (
			space_id TEXT NOT NULL,
			source TEXT NOT NULL,
			enabled INTEGER NOT NULL DEFAULT 0,
			settings_json TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY(space_id, source),
			FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE
		);

CREATE TABLE space_agent_memory (
			id INTEGER PRIMARY KEY,
			key TEXT NOT NULL,
			space_id TEXT NOT NULL,
			content TEXT NOT NULL,
			tags TEXT NOT NULL DEFAULT '',
			created_by_session TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			access_count INTEGER NOT NULL DEFAULT 0,
			last_accessed_at INTEGER, embedding_status TEXT NOT NULL DEFAULT 'pending' CHECK(embedding_status IN ('pending', 'ready', 'failed')), embedding_model TEXT, embedding_updated_at INTEGER, embedding_error TEXT, embedding_revision INTEGER NOT NULL DEFAULT 0, embedding_token TEXT NOT NULL DEFAULT '',
			UNIQUE(space_id, key),
			FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE
		);

CREATE VIRTUAL TABLE space_agent_memory_fts USING fts5(
			key,
			content,
			tags,
			content='space_agent_memory',
			content_rowid='id',
			tokenize='trigram'
		);

CREATE TABLE memory_vectors (
			memory_id INTEGER PRIMARY KEY,
			embedding BLOB NOT NULL,
			dimensions INTEGER NOT NULL,
			model TEXT NOT NULL,
			updated_at INTEGER NOT NULL,
			FOREIGN KEY (memory_id) REFERENCES space_agent_memory(id) ON DELETE CASCADE
		);

CREATE TABLE evolution_scopes (
			id TEXT PRIMARY KEY,
			space_id TEXT NOT NULL,
			space_goal_id TEXT,
			kind TEXT NOT NULL
				CHECK(kind IN ('mission', 'project', 'campaign', 'workflow', 'custom')),
			name TEXT NOT NULL,
			objective TEXT NOT NULL,
			parent_scope_id TEXT,
			metric_definitions_json TEXT NOT NULL DEFAULT '[]',
			policy_json TEXT NOT NULL DEFAULT '{}',
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE,
			FOREIGN KEY (space_goal_id) REFERENCES space_goals(id) ON DELETE SET NULL,
			FOREIGN KEY (parent_scope_id) REFERENCES evolution_scopes(id) ON DELETE SET NULL
		);

CREATE TABLE evolution_evidence (
			id TEXT PRIMARY KEY,
			scope_id TEXT NOT NULL,
			kind TEXT NOT NULL
					CHECK(kind IN ('task', 'workflow_run', 'session', 'manual_note', 'metric_snapshot', 'task_result', 'artifact', 'error', 'daemon_error', 'runtime_crash', 'runtime_warning', 'uncaught_exception', 'error_cluster', 'retry_loop', 'tool_failure', 'test_failure', 'permission_block', 'slow_tool_call', 'conversation_friction', 'friction_digest', 'verification_triage')),
			summary TEXT NOT NULL,
			source_id TEXT,
			metadata_json TEXT NOT NULL DEFAULT '{}',
			created_at INTEGER NOT NULL,
			FOREIGN KEY (scope_id) REFERENCES evolution_scopes(id) ON DELETE CASCADE
		);

CREATE TABLE evolution_episodes (
			id TEXT PRIMARY KEY,
			scope_id TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'draft'
				CHECK(status IN ('draft', 'accepted', 'dismissed')),
			rollup_applied_at INTEGER,
			title TEXT NOT NULL,
			time_window_json TEXT,
			evidence_ids_json TEXT NOT NULL DEFAULT '[]',
			outcome_summary TEXT NOT NULL DEFAULT '',
			findings_json TEXT NOT NULL DEFAULT '[]',
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			FOREIGN KEY (scope_id) REFERENCES evolution_scopes(id) ON DELETE CASCADE
		);

CREATE TABLE evolution_lessons (
			id TEXT PRIMARY KEY,
			scope_id TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'candidate'
				CHECK(status IN ('candidate', 'active', 'dismissed')),
			applies_to_json TEXT NOT NULL DEFAULT '[]',
			rule TEXT NOT NULL,
			why TEXT NOT NULL,
			evidence_episode_ids_json TEXT NOT NULL DEFAULT '[]',
			confidence REAL NOT NULL DEFAULT 0,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			FOREIGN KEY (scope_id) REFERENCES evolution_scopes(id) ON DELETE CASCADE
		);

CREATE TABLE evolution_task_proposals (
			id TEXT PRIMARY KEY,
			scope_id TEXT NOT NULL,
			title TEXT NOT NULL,
			description TEXT NOT NULL,
			reason TEXT NOT NULL,
			priority TEXT NOT NULL DEFAULT 'normal'
				CHECK(priority IN ('low', 'normal', 'high', 'urgent')),
			status TEXT NOT NULL DEFAULT 'proposed'
				CHECK(status IN ('proposed', 'accepted', 'dismissed', 'created')),
			evidence_episode_ids_json TEXT NOT NULL DEFAULT '[]',
			created_task_id TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			FOREIGN KEY (scope_id) REFERENCES evolution_scopes(id) ON DELETE CASCADE,
			FOREIGN KEY (created_task_id) REFERENCES space_tasks(id) ON DELETE SET NULL
		);

CREATE TABLE evolution_metric_snapshots (
			id TEXT PRIMARY KEY,
			scope_id TEXT NOT NULL,
			captured_at INTEGER NOT NULL,
			values_json TEXT NOT NULL DEFAULT '{}',
			source TEXT NOT NULL,
			note TEXT,
			created_at INTEGER NOT NULL,
			FOREIGN KEY (scope_id) REFERENCES evolution_scopes(id) ON DELETE CASCADE
		);

CREATE TABLE goal_automation_cursors (
			id TEXT PRIMARY KEY,
			space_id TEXT NOT NULL,
			goal_id TEXT NOT NULL,
			scope_id TEXT NOT NULL,
			trigger_kind TEXT NOT NULL
				CHECK(trigger_kind IN ('completed_task_threshold', 'self_nag', 'external_event')),
			trigger_key TEXT NOT NULL,
			last_evidence_created_at INTEGER,
			last_evidence_id TEXT,
			last_task_completed_at INTEGER,
			last_external_event_id TEXT,
			last_episode_id TEXT,
			last_fired_at INTEGER,
			metadata_json TEXT NOT NULL DEFAULT '{}',
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			UNIQUE(goal_id, scope_id, trigger_kind, trigger_key),
			FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE,
			FOREIGN KEY (goal_id) REFERENCES space_goals(id) ON DELETE CASCADE,
			FOREIGN KEY (scope_id) REFERENCES evolution_scopes(id) ON DELETE CASCADE,
			FOREIGN KEY (last_episode_id) REFERENCES evolution_episodes(id) ON DELETE SET NULL
		);

CREATE TABLE space_agent_core_memory (
			space_id TEXT NOT NULL,
			memory_id INTEGER NOT NULL,
			score REAL NOT NULL,
			rank INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY (space_id, memory_id),
			UNIQUE(space_id, rank),
			FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE,
			FOREIGN KEY (memory_id) REFERENCES space_agent_memory(id) ON DELETE CASCADE
		);

CREATE TABLE space_long_horizon_agents (
			id TEXT PRIMARY KEY,
			space_id TEXT NOT NULL,
			handle TEXT NOT NULL,
			display_name TEXT NOT NULL,
			template_key TEXT DEFAULT NULL,
			status TEXT NOT NULL DEFAULT 'active'
				CHECK(status IN ('active', 'paused', 'disabled', 'archived')),
			session_id TEXT DEFAULT NULL,
			instructions TEXT NOT NULL DEFAULT '',
			autonomy_level INTEGER DEFAULT NULL
				CHECK(autonomy_level IS NULL OR autonomy_level BETWEEN 1 AND 5),
			model TEXT DEFAULT NULL,
			thinking_level TEXT DEFAULT NULL,
			provider TEXT DEFAULT NULL,
			setting_sources TEXT DEFAULT NULL,
			tool_permissions_json TEXT NOT NULL DEFAULT '{}',
			description TEXT DEFAULT NULL,
			model_pool TEXT DEFAULT NULL,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE
		);

CREATE TABLE space_long_horizon_agent_goals (
			agent_id TEXT NOT NULL,
			goal_id TEXT NOT NULL,
			relationship TEXT NOT NULL DEFAULT 'owner'
				CHECK(relationship IN ('owner', 'manager', 'watcher')),
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY(agent_id, goal_id, relationship),
			FOREIGN KEY (agent_id) REFERENCES space_long_horizon_agents(id) ON DELETE CASCADE,
			FOREIGN KEY (goal_id) REFERENCES space_goals(id) ON DELETE CASCADE
		);

CREATE TABLE "space_long_horizon_agent_evolution_scopes" (
			agent_id TEXT NOT NULL,
			scope_id TEXT NOT NULL,
			relationship TEXT NOT NULL DEFAULT 'owner'
				CHECK(relationship IN ('owner', 'manager', 'watcher')),
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY(agent_id, scope_id, relationship),
			FOREIGN KEY (agent_id) REFERENCES space_long_horizon_agents(id) ON DELETE CASCADE,
			FOREIGN KEY (scope_id) REFERENCES evolution_scopes(id) ON DELETE CASCADE
		);

CREATE TABLE space_long_horizon_agent_reminders (
			id TEXT PRIMARY KEY,
			space_id TEXT NOT NULL,
			agent_id TEXT NOT NULL,
			title TEXT NOT NULL,
			body TEXT NOT NULL DEFAULT '',
			status TEXT NOT NULL DEFAULT 'active'
				CHECK(status IN ('active', 'paused', 'fired', 'cancelled')),
			trigger_type TEXT NOT NULL CHECK(trigger_type IN ('at', 'cron')),
			run_at INTEGER DEFAULT NULL,
			cron_expression TEXT DEFAULT NULL,
			timezone TEXT NOT NULL DEFAULT 'UTC',
			next_run_at INTEGER DEFAULT NULL,
			last_fired_at INTEGER DEFAULT NULL,
			created_by_session TEXT DEFAULT NULL,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE,
			FOREIGN KEY (agent_id) REFERENCES space_long_horizon_agents(id) ON DELETE CASCADE
		);

CREATE TABLE space_long_horizon_agent_event_subscriptions (
			id TEXT PRIMARY KEY,
			space_id TEXT NOT NULL,
			agent_id TEXT NOT NULL,
			source TEXT NOT NULL,
			topic TEXT NOT NULL,
			filter_json TEXT NOT NULL DEFAULT '{}',
			status TEXT NOT NULL DEFAULT 'active'
				CHECK(status IN ('active', 'paused', 'disabled')),
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			UNIQUE(space_id, agent_id, source, topic, filter_json),
			FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE,
			FOREIGN KEY (agent_id) REFERENCES space_long_horizon_agents(id) ON DELETE CASCADE
		);

CREATE TABLE workflow_hook_state (
      run_id TEXT NOT NULL,
      hook_id TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 0,
      local_state TEXT NOT NULL DEFAULT '{}',
      last_result TEXT,
      retry_count INTEGER NOT NULL DEFAULT 0,
      next_retry_at INTEGER,
      vote_maps TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (run_id, hook_id),
      FOREIGN KEY (run_id) REFERENCES space_workflow_runs(id) ON DELETE CASCADE
    );

CREATE TABLE workflow_hook_result_artifacts (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      hook_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      result TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (run_id) REFERENCES space_workflow_runs(id) ON DELETE CASCADE
    );

CREATE TABLE "space_workflow_runs" (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        definition_version TEXT,
        title TEXT NOT NULL,
        description TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending', 'in_progress', 'done', 'blocked', 'cancelled')),
        failure_reason TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER, blocked_retry_count INTEGER NOT NULL DEFAULT 0 CHECK(blocked_retry_count >= 0),
        FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE,
        FOREIGN KEY (workflow_id, definition_version)
          REFERENCES space_workflow_definition_versions(workflow_id, version_hash)
      );

CREATE TABLE space_workflow_event_subscriptions (
			id TEXT PRIMARY KEY,
			space_id TEXT NOT NULL,
			workflow_run_id TEXT NOT NULL,
			task_id TEXT NOT NULL,
			node_id TEXT NOT NULL,
			agent_name TEXT NOT NULL,
			topic TEXT NOT NULL,
			topic_normalized TEXT NOT NULL,
			-- Only 'dynamic' subscriptions are persisted here (static template
			-- interests are re-materialized from the workflow definition), so the
			-- kind is fixed to 'dynamic'. The column is retained for schema clarity.
			subscription_kind TEXT NOT NULL DEFAULT 'dynamic'
				CHECK(subscription_kind = 'dynamic'),
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			UNIQUE(workflow_run_id, task_id, node_id, agent_name, topic_normalized, subscription_kind),
			FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE,
			FOREIGN KEY (workflow_run_id) REFERENCES space_workflow_runs(id) ON DELETE CASCADE,
			-- A hard-deleted task (SpaceTaskManager/GoalService deleteTask, which
			-- skips clearTaskInterests) would otherwise orphan its row, which
			-- rehydrate then re-inserts forever. Cascade like the other two FKs.
			FOREIGN KEY (task_id) REFERENCES space_tasks(id) ON DELETE CASCADE
		);

CREATE TABLE channel_cycle_events (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			run_id TEXT NOT NULL,
			channel_index INTEGER NOT NULL,
			sent_at INTEGER NOT NULL,
			FOREIGN KEY (run_id) REFERENCES space_workflow_runs(id) ON DELETE CASCADE
		);

CREATE TABLE space_goal_outcome_notifications (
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
    );

CREATE TABLE space_agent_inactivity_config (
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
    );

CREATE TABLE space_agent_inactivity_claims (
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
    );

CREATE TABLE space_workspaces (
      id TEXT PRIMARY KEY,
      space_id TEXT NOT NULL,
      path TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      is_primary INTEGER NOT NULL DEFAULT 0 CHECK(is_primary IN (0, 1)),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(space_id, path),
      FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE
    );

CREATE TABLE "node_executions" (
				id TEXT PRIMARY KEY,
				workflow_run_id TEXT NOT NULL,
				workflow_node_id TEXT NOT NULL,
				agent_name TEXT NOT NULL,
				agent_id TEXT,
				agent_session_id TEXT,
				status TEXT NOT NULL DEFAULT 'pending'
					CHECK(status IN ('pending', 'in_progress', 'idle', 'done', 'waiting_rebind', 'blocked', 'cancelled')),
				result TEXT,
				data TEXT,
				created_at INTEGER NOT NULL,
				started_at INTEGER,
				completed_at INTEGER,
				updated_at INTEGER NOT NULL,
				last_activity_at INTEGER,
				FOREIGN KEY (workflow_run_id) REFERENCES space_workflow_runs(id) ON DELETE CASCADE,
				FOREIGN KEY (agent_id) REFERENCES space_long_horizon_agents(id) ON DELETE SET NULL
			);

CREATE TABLE space_github_watched_repos (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        owner TEXT NOT NULL,
        repo TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        webhook_enabled INTEGER NOT NULL DEFAULT 1,
        polling_enabled INTEGER NOT NULL DEFAULT 0,
        webhook_secret TEXT,
        last_webhook_at INTEGER,
        last_poll_at INTEGER,
        poll_cursor TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        webhook_remote_id INTEGER,
        webhook_url TEXT,
        webhook_auto_registered INTEGER NOT NULL DEFAULT 0,
        webhook_active INTEGER,
        webhook_last_checked_at INTEGER,
        webhook_last_error TEXT,
        webhook_configured_at INTEGER,
        UNIQUE(space_id, owner, repo)
      );

CREATE TABLE space_github_events (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        task_id TEXT,
        source TEXT NOT NULL CHECK(source IN ('webhook', 'polling')),
        delivery_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        action TEXT NOT NULL,
        repo_owner TEXT NOT NULL,
        repo_name TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        pr_url TEXT NOT NULL,
        actor TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        external_url TEXT NOT NULL DEFAULT '',
        external_id TEXT NOT NULL DEFAULT '',
        occurred_at INTEGER NOT NULL,
        dedupe_key TEXT NOT NULL,
        raw_payload TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'received' CHECK(state IN ('received', 'processed', 'ignored', 'ambiguous', 'routed', 'delivered', 'failed')),
        matched_by TEXT,
        confidence TEXT,
        route_note TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(space_id, dedupe_key)
      );

CREATE TABLE "space_tasks" (
						id TEXT PRIMARY KEY,
						"space_id" TEXT,
						"task_number" INTEGER,
						title TEXT NOT NULL,
						description TEXT NOT NULL DEFAULT '',
						status TEXT NOT NULL DEFAULT 'open'
							CHECK(status IN ('rate_limited', 'usage_limited', 'draft', 'open', 'in_progress', 'review', 'done', 'blocked', 'cancelled', 'archived', 'approved', 'stopped')),
						priority TEXT NOT NULL DEFAULT 'normal'
							CHECK(priority IN ('low', 'normal', 'high', 'urgent')),
						labels TEXT NOT NULL DEFAULT '[]',
						workflow_run_id TEXT,
						preferred_workflow_id TEXT,
						created_by_task_id TEXT,
						result TEXT,
						depends_on TEXT NOT NULL DEFAULT '[]',
						active_session TEXT
							CHECK(active_session IN ('worker', 'leader')),
						task_agent_session_id TEXT,
						approval_source TEXT,
						approval_reason TEXT,
						approved_at INTEGER,
						block_reason TEXT,
						archived_at INTEGER,
						created_at INTEGER NOT NULL,
						started_at INTEGER,
						completed_at INTEGER,
						updated_at INTEGER NOT NULL,
						pending_checkpoint_type TEXT DEFAULT NULL
							CHECK(pending_checkpoint_type IN ('gate', 'task_completion')),
						reported_status TEXT DEFAULT NULL
							CHECK(reported_status IS NULL OR reported_status IN ('done', 'blocked', 'cancelled')),
						reported_summary TEXT DEFAULT NULL,
						pending_completion_submitted_by_node_id TEXT DEFAULT NULL,
						pending_completion_submitted_at INTEGER DEFAULT NULL,
						pending_completion_reason TEXT DEFAULT NULL, post_approval_session_id TEXT DEFAULT NULL, post_approval_started_at INTEGER DEFAULT NULL, post_approval_blocked_reason TEXT DEFAULT NULL, created_by TEXT DEFAULT NULL, created_by_session TEXT DEFAULT NULL, created_by_task_schedule_id TEXT DEFAULT NULL, goal_id TEXT DEFAULT NULL, evolution_scope_id TEXT DEFAULT NULL, workflow_model_overrides TEXT,
						restrictions TEXT, post_approval_source_node_id TEXT DEFAULT NULL, spawn_reservation_token TEXT, terminal_generation INTEGER NOT NULL DEFAULT 0, workspace_path TEXT, reconcile_checked_at INTEGER, pending_completion_generation INTEGER NOT NULL DEFAULT 0, lifecycle_generation INTEGER NOT NULL DEFAULT 0,
						FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE,
						FOREIGN KEY (workflow_run_id) REFERENCES space_workflow_runs(id) ON DELETE SET NULL
					,
CHECK ((space_id IS NULL AND task_number IS NULL) OR (space_id IS NOT NULL AND task_number IS NOT NULL)),
CHECK (space_id IS NOT NULL OR (workflow_run_id IS NULL AND preferred_workflow_id IS NULL AND goal_id IS NULL AND evolution_scope_id IS NULL AND workspace_path IS NULL AND task_agent_session_id IS NULL AND post_approval_session_id IS NULL))
);

CREATE TABLE "space_agent_templates" (
      space_id TEXT NOT NULL DEFAULT '',
      key TEXT NOT NULL,
      handle TEXT NOT NULL,
      display_name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      instructions TEXT NOT NULL DEFAULT '',
      suggested_autonomy_level INTEGER NOT NULL DEFAULT 2
        CHECK(suggested_autonomy_level BETWEEN 1 AND 5),
      model TEXT DEFAULT NULL,
      provider TEXT DEFAULT NULL,
      model_pool TEXT DEFAULT NULL,
      thinking_level TEXT DEFAULT NULL,
      setting_sources TEXT DEFAULT NULL,
      tools TEXT DEFAULT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      labels TEXT DEFAULT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (space_id, key)
    );

CREATE TABLE "space_agent_template_version_seq" (
      space_id TEXT NOT NULL DEFAULT '',
      key TEXT NOT NULL,
      next_version INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (space_id, key)
    );

CREATE TABLE direct_task_execution_selection (
      task_id TEXT PRIMARY KEY REFERENCES space_tasks(id) ON DELETE CASCADE
    );

CREATE TABLE direct_task_execution_attempts (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES direct_task_execution_selection(task_id) ON DELETE CASCADE,
      generation INTEGER NOT NULL CHECK(generation > 0),
      session_id TEXT NOT NULL UNIQUE,
      phase TEXT NOT NULL CHECK(phase IN ('reserved', 'running', 'stopped')),
      outcome TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(task_id, generation),
      CHECK(phase = 'stopped' OR outcome IS NULL)
    );

CREATE TABLE direct_task_stop_requests (
    attempt_id TEXT PRIMARY KEY REFERENCES direct_task_execution_attempts(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    outcome TEXT NOT NULL,
    requested_at INTEGER NOT NULL
  , verified_generation INTEGER, verification_token TEXT, finalization_json TEXT, finalization_state TEXT CHECK(finalization_state IN ('completed', 'superseded')), finalization_job_id TEXT);

CREATE TABLE direct_task_session_provenance (
      session_id TEXT PRIMARY KEY
    );

CREATE TABLE direct_task_kickoff_intents (
    attempt_id TEXT PRIMARY KEY REFERENCES direct_task_execution_attempts(id) ON DELETE CASCADE,
    entry TEXT NOT NULL
  );

CREATE TABLE direct_task_kickoff_dispatches (
    attempt_id TEXT PRIMARY KEY REFERENCES direct_task_execution_attempts(id) ON DELETE CASCADE,
    job_id TEXT
  );

CREATE TABLE direct_task_process_coverage (
      attempt_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );

CREATE TABLE direct_task_process_launches (
      id TEXT PRIMARY KEY,
      token TEXT NOT NULL UNIQUE,
      attempt_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('reserved', 'authorized', 'exited', 'never_started')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

CREATE TABLE direct_task_start_requests (
    attempt_id TEXT PRIMARY KEY REFERENCES direct_task_execution_attempts(id) ON DELETE CASCADE,
    request_json TEXT NOT NULL,
    lifecycle_generation INTEGER NOT NULL,
    job_id TEXT NOT NULL
  );

CREATE TABLE agent_child_processes (
      pid INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL,
      command TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      daemon_pid INTEGER NOT NULL
    );

CREATE TABLE space_session_event_subscriptions (
      id TEXT PRIMARY KEY,
      space_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      topic TEXT NOT NULL,
      label TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(session_id, topic),
      FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE
    );

CREATE TABLE neo_concerns (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    context TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  , parent_id TEXT REFERENCES neo_concerns(id), epic_url TEXT, home_path TEXT);

CREATE TABLE neo_session_bindings (
    session_id TEXT PRIMARY KEY,
    concern_id TEXT REFERENCES neo_concerns(id),
    kind TEXT NOT NULL CHECK (kind IN ('neo', 'project', 'worker')),
    CHECK (kind = 'worker' OR (kind = 'neo' AND concern_id IS NULL)
      OR (kind = 'project' AND concern_id IS NOT NULL))
  );

CREATE TABLE space_agent_template_hides (
      space_id TEXT NOT NULL,
      key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (space_id, key)
    );

CREATE TABLE neo_publications (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL,
    publication_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(conversation_id, publication_id)
  );

CREATE TABLE neo_conversation_asks (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL, reply_status TEXT, reply_publication_id TEXT,
    UNIQUE(conversation_id, request_id)
  );

CREATE TABLE neo_conversation_ask_images (
    conversation_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    block_index INTEGER NOT NULL,
    width INTEGER,
    height INTEGER,
    thumbnail_media_type TEXT,
    thumbnail_data TEXT,
    PRIMARY KEY (conversation_id, request_id, block_index)
  );

CREATE TABLE session_incarnations (
      incarnation INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL UNIQUE
    );

CREATE TABLE message_search_vectors (
      content_id INTEGER PRIMARY KEY,
      model TEXT NOT NULL,
      dimensions INTEGER NOT NULL,
      embedding BLOB NOT NULL,
      embedded_at INTEGER NOT NULL
    );

CREATE TABLE message_search_content (
      id INTEGER PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('message', 'task', 'codex', 'claude')),
      source_id TEXT NOT NULL,
      message_id TEXT,
      session_id TEXT,
      task_id TEXT,
      space_id TEXT,
      task_number INTEGER,
      message_type TEXT,
      title TEXT,
      body TEXT,
      timestamp INTEGER,
      UNIQUE (kind, source_id)
    );

CREATE TABLE work_feed_offsets (
    path TEXT PRIMARY KEY,
    offset INTEGER NOT NULL,
    size INTEGER NOT NULL,
    mtime INTEGER NOT NULL
  );

CREATE TABLE task_message_rows (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      message_type TEXT NOT NULL,
      message_subtype TEXT,
      json_subtype TEXT,
      send_status TEXT,
      is_renderable INTEGER NOT NULL,
      is_terminal INTEGER NOT NULL,
      parent_tool_use_id TEXT,
      turn_index INTEGER,
      sdk_uuid TEXT,
      flags INTEGER NOT NULL,
      artifact_keys TEXT
    );

CREATE TABLE client_registrations (
    client_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    data_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (client_id, kind)
  );

CREATE TABLE session_event_subscriptions (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      topic TEXT NOT NULL,
      label TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(session_id, topic)
    );

CREATE TABLE session_external_events (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      topic TEXT NOT NULL,
      dedupe_key TEXT NOT NULL,
      occurred_at INTEGER NOT NULL,
      ingested_at INTEGER NOT NULL,
      source_event_id TEXT,
      summary TEXT NOT NULL,
      external_url TEXT,
      payload_json TEXT NOT NULL,
      urgency TEXT,
      render TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE(source, dedupe_key)
    );

CREATE TABLE neo_input_origins (
    session_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    origin_session_id TEXT NOT NULL,
    origin_message_id TEXT NOT NULL,
    stamped_at INTEGER NOT NULL, trigger_id TEXT,
    PRIMARY KEY (session_id, message_id)
  );

CREATE TABLE neo_session_seen (
    session_key TEXT PRIMARY KEY,
    listed TEXT NOT NULL,
    status TEXT NOT NULL
  , question TEXT, question_wait INTEGER);

CREATE TABLE neo_card_event_subscriptions (
    work_id TEXT NOT NULL,
    topic TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    ended_at INTEGER,
    PRIMARY KEY (work_id, topic)
  );

CREATE TABLE neo_notification_triggers (
    ask_id TEXT NOT NULL,
    trigger_key TEXT NOT NULL,
    trigger_id TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (ask_id, trigger_key)
  );

CREATE TABLE workspace_projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL
  );

CREATE TABLE workspace_project_folders (
    path TEXT PRIMARY KEY REFERENCES workspace_history(path) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES workspace_projects(id) ON DELETE CASCADE
  );

CREATE TABLE neo_project_workspaces (
    alias TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES neo_concerns(id)
  );

CREATE TABLE neo_project_merges (
    source_id TEXT PRIMARY KEY REFERENCES neo_concerns(id),
    target_id TEXT NOT NULL REFERENCES neo_concerns(id),
    source_session_id TEXT,
    merged_at INTEGER NOT NULL,
    CHECK (source_id <> target_id)
  );

CREATE TABLE neo_publication_anchors (
    session_id TEXT PRIMARY KEY,
    sequence INTEGER NOT NULL,
    compaction INTEGER NOT NULL
  , cursor_json TEXT);

CREATE TABLE operation_refusals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    operation TEXT NOT NULL,
    reason TEXT NOT NULL,
    session_id TEXT,
    at INTEGER NOT NULL
  , accepted INTEGER NOT NULL DEFAULT 0 CHECK (accepted IN (0, 1)));

CREATE TABLE neo_todo_sessions (
    todo_id TEXT PRIMARY KEY REFERENCES neo_todos(id) ON DELETE CASCADE,
    target TEXT NOT NULL CHECK (json_valid(target)),
    ref TEXT CHECK (ref IS NULL OR json_valid(ref)),
    started_at INTEGER,
    needs_you_since INTEGER,
    live_status TEXT,
    link TEXT,
    remote_link TEXT,
    input_before INTEGER,
    sent_opening TEXT,
    sent_receipt TEXT,
    retries INTEGER NOT NULL DEFAULT 0,
    follow_anchor INTEGER,
    start_interrupted INTEGER NOT NULL DEFAULT 0,
    checked_at INTEGER,
    unchecked INTEGER NOT NULL DEFAULT 0,
    claimed_at INTEGER,
    actual_model TEXT,
    actual_effort TEXT
  , live_since INTEGER);

CREATE TABLE pack_facts (
    todo_id TEXT NOT NULL REFERENCES neo_todos(id) ON DELETE CASCADE,
    pack TEXT NOT NULL,
    key TEXT NOT NULL,
    value_json TEXT NOT NULL CHECK (json_valid(value_json)),
    PRIMARY KEY(todo_id, pack, key)
  );

CREATE TABLE claude_desktop_bridge_instances (
      session_id TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      owner_pid INTEGER NOT NULL CHECK(owner_pid > 0),
      last_sequence INTEGER NOT NULL DEFAULT 0 CHECK(last_sequence >= 0),
      retired INTEGER NOT NULL DEFAULT 0 CHECK(retired IN (0, 1)),
      state_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(session_id, instance_id)
    );

CREATE TABLE claude_desktop_bridge_events (
      session_id TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      sequence INTEGER NOT NULL CHECK(sequence > 0),
      event_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(session_id, instance_id, sequence),
      FOREIGN KEY(session_id, instance_id)
        REFERENCES claude_desktop_bridge_instances(session_id, instance_id) ON DELETE CASCADE
    );

CREATE TABLE neo_conversation (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

CREATE TABLE claude_inbox_routes (
    session_id TEXT PRIMARY KEY,
    return_to TEXT NOT NULL,
    inbox_dir TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

CREATE TABLE "space_goal_events" (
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
		);

CREATE TABLE neo_session_messages (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id TEXT NOT NULL,
      message_id TEXT NOT NULL UNIQUE,
      from_session TEXT NOT NULL,
      from_name TEXT,
      to_session TEXT NOT NULL,
      to_name TEXT,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL
    , kind TEXT NOT NULL DEFAULT 'session' CHECK (kind IN ('session', 'worker-batch')), report_kind TEXT
     CHECK (report_kind IN ('done', 'blocked', 'question', 'failed')));

CREATE TABLE sdk_message_bodies (
    seq INTEGER PRIMARY KEY,
    sdk_message TEXT NOT NULL
  );

CREATE TABLE sdk_message_body_copy_active (
    singleton INTEGER PRIMARY KEY DEFAULT 1 CHECK(singleton=1)
  );

CREATE TABLE message_send_receipts (
    key TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL,
    receipt TEXT NOT NULL
  );

CREATE TABLE neo_pack_preferences (
    pack TEXT NOT NULL,
    scope_kind TEXT NOT NULL CHECK (scope_kind IN ('global', 'repo', 'project')),
    scope_key TEXT NOT NULL,
    key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    set_by TEXT NOT NULL,
    set_at INTEGER NOT NULL,
    PRIMARY KEY (pack, scope_kind, scope_key, key),
    CHECK (scope_kind <> 'global' OR scope_key = '')
  );

CREATE TABLE neo_pack_preference_proposals (
    question_id TEXT PRIMARY KEY REFERENCES neo_questions(id),
    request_id TEXT NOT NULL UNIQUE,
    values_json TEXT NOT NULL CHECK (json_valid(values_json)),
    question_text TEXT NOT NULL,
    applied_at INTEGER
  );

CREATE TABLE neo_rule_proposals (
    question_id TEXT PRIMARY KEY REFERENCES neo_questions(id),
    request_id TEXT NOT NULL UNIQUE,
    edit_json TEXT NOT NULL CHECK (json_valid(edit_json)),
    question_text TEXT NOT NULL,
    applied_at INTEGER
  );

CREATE TABLE neo_home_github (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    question_id TEXT UNIQUE REFERENCES neo_questions(id),
    repository TEXT,
    question_text TEXT,
    state TEXT NOT NULL CHECK (state IN ('local', 'proposed', 'creating', 'created'))
  );

CREATE TABLE artifact_file_identity (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), daemon_id TEXT NOT NULL
  );

CREATE TABLE artifact_files (
    artifact_id TEXT PRIMARY KEY, context_kind TEXT NOT NULL, context_id TEXT NOT NULL,
    request_id TEXT NOT NULL, fingerprint TEXT NOT NULL, sha256 TEXT NOT NULL,
    byte_length INTEGER NOT NULL, receipt TEXT NOT NULL CHECK (json_valid(receipt)),
    producer_ref TEXT NOT NULL CHECK (json_valid(producer_ref)),
    source_path TEXT NOT NULL, created_at INTEGER NOT NULL,
    UNIQUE(context_kind, context_id, request_id)
  );

CREATE TABLE paired_devices (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('human', 'relay', 'daemon', 'agent')),
      secret_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER,
      last_seen_host TEXT,
      revoked_at INTEGER
    , owner INTEGER NOT NULL DEFAULT 0, relay_credential_id TEXT
    REFERENCES relay_qr_joins(credential_id) ON DELETE SET NULL, pairing_attempt INTEGER, pairing_via_relay INTEGER);

CREATE TABLE pairing_codes (
      id TEXT PRIMARY KEY,
      code_hash TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL CHECK (kind IN ('human', 'relay', 'daemon', 'agent')),
      name TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      approved_at INTEGER,
      used_at INTEGER
    , requested_name TEXT, requested_by TEXT, voided_at INTEGER, two_way INTEGER NOT NULL DEFAULT 0, denied_at INTEGER, first_device INTEGER NOT NULL DEFAULT 0, device_id TEXT REFERENCES paired_devices(id) ON DELETE SET NULL);

CREATE TABLE unpaired_connections (
      client TEXT NOT NULL CHECK (client IN ('browser', 'native')),
      origin TEXT,
      host TEXT,
      remote_address TEXT,
      credential_rejected INTEGER NOT NULL DEFAULT 0,
      count INTEGER NOT NULL DEFAULT 1,
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL
    );

CREATE TABLE remote_daemon_secrets (
      daemon_id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      credential TEXT NOT NULL,
      created_at INTEGER NOT NULL
    , peer_daemon_id TEXT);

CREATE TABLE voice_recordings (
    owner TEXT NOT NULL,
    recording_id TEXT NOT NULL,
    audio_sha256 TEXT NOT NULL,
    outcome_json TEXT,
    dispatched_at INTEGER,
    created_at INTEGER NOT NULL,
    completed_at INTEGER,
    PRIMARY KEY (owner, recording_id)
  );

CREATE TABLE would_refuse_requests (
      reason TEXT NOT NULL CHECK (reason IN ('host_not_allowed', 'origin_not_allowed')),
      kind TEXT NOT NULL CHECK (kind IN ('http', 'ws', 'preflight')),
      host TEXT,
      origin TEXT,
      count INTEGER NOT NULL DEFAULT 1,
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL
    );

CREATE TABLE human_device_resets (
    id TEXT PRIMARY KEY,
    reset_at INTEGER NOT NULL,
    devices_json TEXT NOT NULL,
    recovered_at INTEGER
  );

CREATE TABLE session_schedule_wakes (
    session_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    metadata_json TEXT NOT NULL CHECK(json_valid(metadata_json)),
    fired_at INTEGER NOT NULL,
    PRIMARY KEY(session_id, message_id)
  );

CREATE TABLE "neo_matters" (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES neo_concerns(id),
    repo TEXT,
    parent_id TEXT REFERENCES "neo_matters"(id),
    session_id TEXT NOT NULL,
    origin_message_id TEXT,
    title TEXT NOT NULL,
    request TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'dropped')),
    outcome TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    settled_at INTEGER
  , focused_session_json TEXT CHECK (focused_session_json IS NULL OR json_valid(focused_session_json)), topic TEXT, desktop_apps TEXT CHECK (desktop_apps IS NULL OR json_valid(desktop_apps)), source_plan TEXT, done_when TEXT);

CREATE TABLE "space_goals" (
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
			completed_at INTEGER, revision INTEGER NOT NULL DEFAULT 0, workspace_path TEXT, owner_session_id TEXT, done_test TEXT, mandate_ref TEXT, mandate_rev TEXT, works_note TEXT, works_note_through INTEGER, facts_lines TEXT, wake_schedule TEXT,
			FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE
		
);

CREATE TABLE pack_coding_repo_health (
    repo TEXT PRIMARY KEY,
    health_json TEXT NOT NULL CHECK(json_valid(health_json))
  );

CREATE TABLE work_started_sessions (
    adapter TEXT NOT NULL,
    id TEXT NOT NULL,
    started_at INTEGER NOT NULL, unusable_at INTEGER, released_at INTEGER, claimed_by TEXT, kind TEXT, started_by TEXT, matter_id TEXT, todo_id TEXT, machine TEXT, folder TEXT, harness TEXT, provider TEXT, model TEXT, effort TEXT, preparation TEXT, release_reason TEXT, unusable_reason TEXT, archived_at INTEGER, archive_reason TEXT, compacted_at INTEGER, exclusive_workspace TEXT, checkout TEXT,
    PRIMARY KEY (adapter, id)
  );

CREATE TABLE "neo_todos" (
    id TEXT PRIMARY KEY,
    matter_id TEXT NOT NULL REFERENCES "neo_matters"(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    title TEXT NOT NULL,
    done_when TEXT NOT NULL,
    check_json TEXT CHECK (check_json IS NULL OR json_valid(check_json)),
    instruction TEXT,
    named TEXT CHECK (named IS NULL OR json_valid(named)),
    state TEXT NOT NULL DEFAULT 'todo'
      CHECK (state IN ('todo', 'doing', 'blocked', 'closed_unverified', 'done', 'failed', 'removed')),
    reason TEXT,
    replaced_by TEXT REFERENCES neo_todos(id),
    added_after_start INTEGER NOT NULL DEFAULT 0,
    report TEXT,
    evidence TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER
  , blocked_reason TEXT, next_action TEXT, blocked_by TEXT, artifacts_json TEXT CHECK (artifacts_json IS NULL OR json_valid(artifacts_json)), priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')), depends_on TEXT CHECK (depends_on IS NULL OR json_valid(depends_on)), approved_at INTEGER, approval_question_id TEXT REFERENCES neo_questions(id), produces_follow_up INTEGER NOT NULL DEFAULT 0, desktop_apps TEXT CHECK (desktop_apps IS NULL OR json_valid(desktop_apps)), plan INTEGER NOT NULL DEFAULT 0, plan_check_json TEXT, hold_json TEXT, revision INTEGER NOT NULL DEFAULT 1, wait_json TEXT, remaining_json TEXT, delivery_scope TEXT CHECK (delivery_scope IS NULL OR delivery_scope IN ('design', 'implementation')), breakdown_json TEXT);

CREATE VIRTUAL TABLE message_search_fts USING fts5(
      title, body,
      content = 'message_search_content',
      content_rowid = 'id',
      detail = 'full',
      tokenize = 'trigram'
    );

CREATE VIRTUAL TABLE neo_card_search_fts USING fts5(
      title, meta, body,
      content = 'neo_card_search_content',
      content_rowid = 'id',
      detail = 'full',
      tokenize = 'trigram'
    );

CREATE TABLE google_connections (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL UNIQUE,
    status_json TEXT NOT NULL CHECK (json_valid(status_json))
  );

CREATE TABLE neo_peers (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, address TEXT,
    credential_hash TEXT UNIQUE, invite_hash TEXT UNIQUE, expires_at INTEGER
  );

CREATE TABLE "work_delivery_inputs" (
      id TEXT PRIMARY KEY,
      todo_id TEXT,
      origin_session_id TEXT NOT NULL,
      target TEXT NOT NULL CHECK (json_valid(target)),
      message TEXT NOT NULL,
      accepted_at INTEGER NOT NULL,
      deadline_at INTEGER NOT NULL CHECK (deadline_at > accepted_at),
      outcome TEXT CHECK (outcome IS NULL OR json_valid(outcome)),
      observed_at INTEGER
    , change_seq INTEGER);

CREATE TABLE work_turns (
    ref TEXT NOT NULL CHECK (json_valid(ref)),
    id TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL,
    ended TEXT NOT NULL,
    inputs TEXT NOT NULL CHECK (json_valid(inputs)),
    urls TEXT NOT NULL CHECK (json_valid(urls)),
    complete INTEGER NOT NULL,
    cursor TEXT NOT NULL, final_urls TEXT NOT NULL DEFAULT '[]'
      CHECK (json_valid(final_urls)), usage TEXT CHECK (usage IS NULL OR json_valid(usage)),
    PRIMARY KEY (ref, id)
  );

CREATE TABLE work_sessions (
    adapter TEXT NOT NULL,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    updated_at INTEGER NOT NULL, last_activity_at INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, change_seq INTEGER,
    PRIMARY KEY (adapter, id)
  );

CREATE TABLE work_turn_urls (
    url TEXT NOT NULL,
    ref TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    PRIMARY KEY (url, ref, turn_id)
  ) WITHOUT ROWID;

CREATE TABLE pairing_policy (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    terminal_approval INTEGER NOT NULL,
    changed_by TEXT NOT NULL,
    changed_at INTEGER NOT NULL
  );

CREATE TABLE pack_coding_todos (
        todo_id TEXT PRIMARY KEY REFERENCES neo_todos(id) ON DELETE CASCADE,
        repo TEXT
      );

CREATE TABLE neo_ask_inputs (
    session_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    matter_id TEXT NOT NULL REFERENCES "neo_matters"(id) ON DELETE CASCADE,
    bound_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, message_id)
  );

CREATE TABLE neo_tracker_mirrors (
    owner_kind TEXT NOT NULL CHECK(owner_kind IN ('ask','todo')), owner_id TEXT NOT NULL,
    tracker TEXT NOT NULL, home TEXT NOT NULL, ref TEXT, parent_ref TEXT,
    state TEXT NOT NULL CHECK(state IN ('creating','bound','closed')),
    failures INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
    PRIMARY KEY(owner_kind, owner_id, tracker)
  );

CREATE TABLE neo_front_inputs (
    conversation_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    eligible INTEGER NOT NULL CHECK (eligible IN (0, 1)),
    owner TEXT CHECK (owner IN ('front', 'neo')),
    catch_up_from INTEGER,
    catch_up_through INTEGER,
    failure_reason TEXT,
    PRIMARY KEY (conversation_id, message_id)
  );

CREATE VIRTUAL TABLE neo_front_project_fts USING fts5(
        title, content='neo_concerns', content_rowid='rowid', detail=full, tokenize='trigram');

CREATE TABLE pairing_requests (
      id TEXT PRIMARY KEY,
      ticket_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      bound_at INTEGER,
      phone_key TEXT,
      bind_nonce TEXT,
      name TEXT,
      approved_at INTEGER,
      approved_by TEXT,
      grants_owner INTEGER NOT NULL DEFAULT 0,
      granted_at INTEGER,
      denied_at INTEGER,
      cancelled_at INTEGER
    , first_device INTEGER NOT NULL DEFAULT 0, browser_join INTEGER NOT NULL DEFAULT 0, client_address TEXT, device_id TEXT);

CREATE TABLE github_session_watched_repos (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        owner TEXT NOT NULL,
        repo TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        webhook_enabled INTEGER NOT NULL DEFAULT 1,
        polling_enabled INTEGER NOT NULL DEFAULT 0,
        webhook_secret TEXT,
        webhook_remote_id INTEGER,
        webhook_url TEXT,
        webhook_auto_registered INTEGER NOT NULL DEFAULT 0,
        webhook_active INTEGER,
        webhook_last_checked_at INTEGER,
        webhook_last_error TEXT,
        webhook_configured_at INTEGER,
        last_webhook_at INTEGER,
        last_poll_at INTEGER,
        poll_cursor TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(space_id, owner, repo)
      );

CREATE TABLE github_session_source_settings (
        space_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        polling_intent INTEGER NOT NULL DEFAULT 0,
        filter_current_user INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

CREATE TABLE work_cleanup_gone (
    key TEXT PRIMARY KEY,
    gone_at INTEGER NOT NULL
  );

CREATE TABLE session_schedule_runs (
    id INTEGER PRIMARY KEY,
    schedule_id TEXT NOT NULL,
    due_at INTEGER,
    fired_at INTEGER NOT NULL,
    outcome TEXT NOT NULL,
    message_id TEXT
  , source_kind TEXT, source_id TEXT, period_at INTEGER, missed_slots INTEGER, missed_lower_bound INTEGER);

CREATE TABLE "session_schedules" (
      id TEXT PRIMARY KEY,
      target TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      source_id TEXT NOT NULL,
      note TEXT,
      cadence_kind TEXT NOT NULL CHECK (cadence_kind IN ('every', 'cron', 'once')),
      every_ms INTEGER,
      cron TEXT,
      timezone TEXT NOT NULL DEFAULT 'UTC',
      once_at INTEGER,
      nudge_every INTEGER NOT NULL DEFAULT 4,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'done')),
      next_run_at INTEGER,
      pending_job_id TEXT,
      due_count INTEGER NOT NULL DEFAULT 0,
      facts_digest TEXT,
      last_run_at INTEGER,
      last_outcome TEXT,
      last_skip_reason TEXT,
      last_message_id TEXT,
      delivery_receipt TEXT,
      created_by_session TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (source_kind, source_id)
    );

CREATE TABLE neo_todo_roles (
    todo_id TEXT NOT NULL REFERENCES neo_todos(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    adapter TEXT NOT NULL,
    id TEXT NOT NULL,
    at INTEGER NOT NULL,
    model TEXT,
    effort TEXT
  );

CREATE TABLE work_adoptions (
    todo_id TEXT NOT NULL,
    adapter TEXT NOT NULL,
    id TEXT NOT NULL,
    daemon TEXT,
    at INTEGER NOT NULL
  );

CREATE TABLE neo_memories (
    id INTEGER PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    content TEXT NOT NULL,
    created_by_session TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  , embedding BLOB, embedding_model TEXT);

CREATE VIRTUAL TABLE neo_memories_fts USING fts5(
    key, content, content='neo_memories', content_rowid='id', tokenize='trigram'
  );

CREATE TABLE usage_calls (
    key TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    session_id TEXT NOT NULL,
    at TEXT NOT NULL,
    model TEXT,
    uncached_input INTEGER NOT NULL,
    cache_write INTEGER,
    cache_read INTEGER,
    output INTEGER NOT NULL,
    reasoning INTEGER,
    context_tokens INTEGER NOT NULL
  );

CREATE TABLE usage_compactions (
    source TEXT NOT NULL,
    session_id TEXT NOT NULL,
    at TEXT NOT NULL,
    trigger TEXT,
    pre_tokens INTEGER,
    PRIMARY KEY (source, session_id, at)
  );

CREATE TABLE usage_cursors (
    source TEXT NOT NULL,
    path TEXT NOT NULL,
    offset INTEGER NOT NULL,
    state TEXT NOT NULL,
    PRIMARY KEY (source, path)
  );

CREATE TABLE neo_turn_list (id INTEGER PRIMARY KEY CHECK (id = 1), shown_at INTEGER NOT NULL);

CREATE TABLE "neo_card_search_content" (
      id INTEGER PRIMARY KEY,
      source TEXT NOT NULL CHECK (source IN ('ask', 'todo', 'question')),
      entity_id TEXT NOT NULL,
      matter_id TEXT,
      title TEXT,
      meta TEXT,
      body TEXT,
      updated_at INTEGER,
      UNIQUE (source, entity_id)
    );

CREATE TABLE "neo_questions" (
    id TEXT PRIMARY KEY,
    matter_id TEXT REFERENCES "neo_matters"(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('yesno', 'choice', 'reply', 'start')),
    options TEXT CHECK (options IS NULL OR json_valid(options)),
    multiple INTEGER NOT NULL DEFAULT 0,
    no_label TEXT,
    yes_label TEXT,
    state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'answered', 'retired')),
    answer TEXT CHECK (answer IS NULL OR json_valid(answer)),
    answered_by TEXT CHECK (answered_by IS NULL OR answered_by IN ('button', 'chat')),
    answered_at INTEGER,
    retired_reason TEXT,
    replaced_by TEXT,
    created_at INTEGER NOT NULL
  , confirm_json TEXT CHECK (confirm_json IS NULL OR json_valid(confirm_json)), document TEXT, reply_to_json TEXT, todo_id TEXT, artifacts_json TEXT CHECK (artifacts_json IS NULL OR json_valid(artifacts_json)), source_session_json TEXT CHECK (source_session_json IS NULL OR json_valid(source_session_json)), worker_answers_json TEXT CHECK (worker_answers_json IS NULL OR json_valid(worker_answers_json)), retire_when_json TEXT CHECK (retire_when_json IS NULL OR json_valid(retire_when_json)), answer_provenance_json TEXT CHECK (answer_provenance_json IS NULL OR json_valid(answer_provenance_json)), todos TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(todos)), labels TEXT CHECK (labels IS NULL OR json_valid(labels)), cause TEXT, actions_applied_at INTEGER, held_at INTEGER, hold_requests TEXT, option_details_json TEXT, recommended TEXT, desktop_app TEXT, archive_json TEXT CHECK (archive_json IS NULL OR json_valid(archive_json)),
        session_id TEXT, action_json TEXT CHECK (action_json IS NULL OR json_valid(action_json)), subject_json TEXT CHECK (subject_json IS NULL OR json_valid(subject_json)), input_message_id TEXT, scope TEXT,
        CHECK ((matter_id IS NULL) <> (session_id IS NULL)),
        CHECK (matter_id IS NOT NULL OR
          (todo_id IS NULL AND json_type(todos) = 'array' AND json_array_length(todos) = 0)));

CREATE TABLE neo_turn_told (
            kind TEXT NOT NULL,
            subject_type TEXT NOT NULL,
            id TEXT NOT NULL,
            since INTEGER NOT NULL,
            times INTEGER NOT NULL,
            told_at INTEGER NOT NULL,
            PRIMARY KEY (kind, subject_type, id)
          );

CREATE TABLE activity_marks (
        kind TEXT NOT NULL CHECK(kind IN ('desktop', 'goal', 'schedule')),
        key TEXT NOT NULL,
        owner TEXT,
        change_seq INTEGER NOT NULL UNIQUE,
        at INTEGER NOT NULL,
        PRIMARY KEY(kind, key)
      );

CREATE TABLE neo_matter_proposals (
          question_id TEXT PRIMARY KEY NOT NULL REFERENCES neo_questions(id),
          project_id TEXT,
          title TEXT NOT NULL,
          topic TEXT,
          request TEXT NOT NULL,
          source_plan TEXT,
          desktop_apps_json TEXT CHECK (desktop_apps_json IS NULL OR json_valid(desktop_apps_json)),
          matter_id TEXT REFERENCES neo_matters(id)
        );

CREATE TABLE relay_revocations (
    relay_host TEXT NOT NULL,
    peer_id TEXT NOT NULL,
    PRIMARY KEY (relay_host, peer_id)
  ) STRICT;

CREATE TABLE "relay_qr_joins" (
    credential_id TEXT PRIMARY KEY,
    relay_host TEXT NOT NULL,
    request_id TEXT UNIQUE REFERENCES pairing_requests(id) ON DELETE CASCADE,
    code_id TEXT UNIQUE REFERENCES pairing_codes(id) ON DELETE CASCADE,
    psk TEXT,
    peer_id TEXT UNIQUE,
    peer_key TEXT,
    signature TEXT,
    device_id TEXT REFERENCES paired_devices(id) ON DELETE CASCADE,
    device_expires_at INTEGER, record TEXT, peer_certificate TEXT, pair_secret TEXT,
    CHECK ((request_id IS NOT NULL) + (code_id IS NOT NULL) + (device_id IS NOT NULL) = 1),
    CHECK ((device_id IS NULL) = (device_expires_at IS NULL))
  ) STRICT;

CREATE TABLE space_github_source_settings (
        space_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      , polling_intent INTEGER NOT NULL DEFAULT 0, filter_current_user INTEGER NOT NULL DEFAULT 1);

CREATE UNIQUE INDEX idx_app_mcp_servers_import
		 ON app_mcp_servers(source_path, name)
		 WHERE source = 'imported' AND source_path IS NOT NULL;

CREATE INDEX idx_mcp_enablement_scope ON mcp_enablement(scope_type, scope_id);

CREATE INDEX idx_mcp_enablement_server ON mcp_enablement(server_id);

CREATE INDEX idx_tool_continuation_recovery_session
		 ON tool_continuation_recovery(session_id, status, expires_at);

CREATE INDEX idx_tool_continuation_recovery_execution
		 ON tool_continuation_recovery(execution_id, status, expires_at);

CREATE INDEX idx_tool_continuation_inbox_execution
		 ON tool_continuation_inbox(execution_id, status, expires_at);

CREATE INDEX idx_tool_continuation_inbox_tool
		 ON tool_continuation_inbox(tool_use_id, status, expires_at);

CREATE INDEX idx_mcp_audit_log_space ON mcp_audit_log (space_id, timestamp);

CREATE INDEX idx_mcp_audit_log_task ON mcp_audit_log (task_id, timestamp);

CREATE INDEX idx_mcp_audit_log_session ON mcp_audit_log (session_id, timestamp);

CREATE INDEX idx_providers_provider_id ON providers(provider_id);

CREATE INDEX idx_providers_sort_order ON providers(sort_order);

CREATE INDEX idx_delivery_turn_end_session
      ON delivery_turn_end(session_id)
  ;

CREATE INDEX idx_sdk_messages_session_uuid
      ON sdk_messages(session_id, sdk_uuid)
    ;

CREATE INDEX idx_sdk_messages_unnormalized_replacements
      ON sdk_messages(id) WHERE replacement_metadata_normalized = 0
    ;

CREATE INDEX idx_sdk_message_replacements_session_target
      ON sdk_message_replacements(session_id, target_uuid)
    ;

CREATE INDEX idx_sdk_message_replacements_task_target
      ON sdk_message_replacements(task_id, target_uuid)
    ;

CREATE INDEX idx_sessions_space_agent_provenance ON sessions(space_id, json_extract(metadata, '$.promptProvenance.agentId'));

CREATE INDEX idx_sessions_room_id ON sessions(room_id) WHERE room_id IS NOT NULL;

CREATE INDEX idx_sdk_messages_session_timestamp_id
      ON sdk_messages(session_id, timestamp DESC, id DESC);

CREATE INDEX idx_sdk_messages_parent_tool_use_id
      ON sdk_messages(session_id, parent_tool_use_id);

CREATE INDEX idx_sdk_messages_session_subtype_parent
      ON sdk_messages(session_id, message_subtype_norm, parent_tool_use_id);

CREATE INDEX idx_sdk_messages_send_status_timestamp
      ON sdk_messages(session_id, send_status, timestamp);

CREATE INDEX idx_sdk_messages_deferred_uuid
      ON sdk_messages(sdk_uuid) WHERE send_status = 'deferred';

CREATE INDEX idx_session_groups_ref ON session_groups(ref_id);

CREATE UNIQUE INDEX idx_session_groups_active_ref
		 ON session_groups(ref_id) WHERE completed_at IS NULL AND (group_type = 'task' OR group_type = 'task_pair');

CREATE INDEX idx_sgm_session ON session_group_members(session_id);

CREATE INDEX idx_tge_group ON task_group_events(group_id, id);

CREATE INDEX idx_job_queue_dequeue ON job_queue(queue, status, priority DESC, run_at ASC);

CREATE INDEX idx_message_delivery_session_active
      ON job_queue (json_extract(payload, '$.sessionId'))
      WHERE queue = 'message_delivery' AND status IN ('pending', 'processing')
  ;

CREATE INDEX idx_workspace_history_last_used_at ON workspace_history(last_used_at DESC);

CREATE INDEX idx_space_workflow_definition_versions_space
		ON space_workflow_definition_versions(space_id)
	;

CREATE INDEX idx_space_worktrees_space_id ON space_worktrees(space_id);

CREATE INDEX idx_space_workflows_space_id ON space_workflows(space_id);

CREATE INDEX idx_space_workflow_nodes_workflow_id ON space_workflow_nodes(workflow_id);

CREATE INDEX idx_wra_run_id ON workflow_run_artifacts(run_id);

CREATE INDEX idx_wra_run_node ON workflow_run_artifacts(run_id, node_id);

CREATE UNIQUE INDEX idx_spaces_slug ON spaces(slug);

CREATE INDEX idx_spaces_status ON spaces(status);

CREATE INDEX idx_space_external_event_deliveries_event
		ON space_external_event_deliveries(event_id, state)
	;

CREATE INDEX idx_space_external_event_deliveries_run
		ON space_external_event_deliveries(workflow_run_id, state)
	;

CREATE UNIQUE INDEX idx_space_external_event_deliveries_key
		ON space_external_event_deliveries(delivery_key)
	;

CREATE INDEX idx_space_external_events_lookup
				ON space_external_events(space_id, source, dedupe_key)
			;

CREATE INDEX idx_space_external_events_state
				ON space_external_events(state, updated_at)
			;

CREATE INDEX idx_task_schedules_space
		ON task_schedules(space_id, status)
	;

CREATE INDEX idx_task_schedules_active_due
		ON task_schedules(status, next_run_at)
		WHERE status = 'active'
	;

CREATE UNIQUE INDEX idx_space_workflows_handle
		ON space_workflows(space_id, handle)
		WHERE handle IS NOT NULL
	;

CREATE INDEX idx_task_schedules_goal ON task_schedules(goal_id);

CREATE INDEX idx_space_agent_memory_space ON space_agent_memory(space_id);

CREATE INDEX idx_space_agent_memory_updated ON space_agent_memory(space_id, updated_at DESC);

CREATE INDEX idx_space_agent_memory_access ON space_agent_memory(space_id, last_accessed_at DESC);

CREATE INDEX idx_space_agent_memory_embedding_status ON space_agent_memory(space_id, embedding_status);

CREATE INDEX idx_evolution_scopes_space ON evolution_scopes(space_id, updated_at DESC);

CREATE INDEX idx_evolution_scopes_goal ON evolution_scopes(space_goal_id);

CREATE INDEX idx_evolution_scopes_parent ON evolution_scopes(parent_scope_id);

CREATE INDEX idx_evolution_evidence_scope_created ON evolution_evidence(scope_id, created_at DESC);

CREATE INDEX idx_evolution_evidence_source ON evolution_evidence(kind, source_id);

CREATE INDEX idx_evolution_evidence_scope_source_created ON evolution_evidence(scope_id, source_id, created_at DESC, id DESC);

CREATE INDEX idx_evolution_episodes_scope_created ON evolution_episodes(scope_id, created_at DESC);

CREATE INDEX idx_evolution_episodes_scope_status ON evolution_episodes(scope_id, status, updated_at DESC);

CREATE INDEX idx_evolution_lessons_scope_status ON evolution_lessons(scope_id, status, updated_at DESC);

CREATE INDEX idx_evolution_lessons_scope_confidence ON evolution_lessons(scope_id, confidence DESC);

CREATE INDEX idx_evolution_task_proposals_scope_status ON evolution_task_proposals(scope_id, status, updated_at DESC);

CREATE INDEX idx_evolution_task_proposals_created_task ON evolution_task_proposals(created_task_id);

CREATE INDEX idx_evolution_metric_snapshots_scope_captured ON evolution_metric_snapshots(scope_id, captured_at DESC);

CREATE INDEX idx_goal_automation_cursors_scope ON goal_automation_cursors(scope_id, updated_at DESC);

CREATE INDEX idx_goal_automation_cursors_external_event ON goal_automation_cursors(last_external_event_id);

CREATE INDEX idx_space_agent_core_memory_rank ON space_agent_core_memory(space_id, rank);

CREATE UNIQUE INDEX idx_space_long_horizon_agents_handle ON space_long_horizon_agents(space_id, handle) WHERE status != 'archived';

CREATE INDEX idx_space_long_horizon_agents_space_status ON space_long_horizon_agents(space_id, status);

CREATE INDEX idx_space_lh_agent_goals_goal ON space_long_horizon_agent_goals(goal_id);

CREATE INDEX idx_space_lh_agent_scopes_scope ON "space_long_horizon_agent_evolution_scopes"(scope_id);

CREATE INDEX idx_space_lh_agent_reminders_due ON space_long_horizon_agent_reminders(status, next_run_at) WHERE status = 'active';

CREATE INDEX idx_space_lh_agent_reminders_agent ON space_long_horizon_agent_reminders(agent_id, status);

CREATE INDEX idx_space_lh_agent_subscriptions_route ON space_long_horizon_agent_event_subscriptions(space_id, source, topic, status);

CREATE INDEX idx_space_lh_agent_subscriptions_agent ON space_long_horizon_agent_event_subscriptions(agent_id, status);

CREATE INDEX idx_workflow_hook_state_run ON workflow_hook_state(run_id);

CREATE INDEX idx_workflow_hook_result_artifacts_run_hook ON workflow_hook_result_artifacts(run_id, hook_id, created_at);

CREATE INDEX idx_space_external_event_deliveries_pending
    ON space_external_event_deliveries(updated_at)
    WHERE state = 'pending'
  ;

CREATE INDEX idx_space_external_event_deliveries_state_updated
    ON space_external_event_deliveries(state, updated_at)
  ;

CREATE INDEX idx_space_external_events_recency
     ON space_external_events(space_id, source, ingested_at);

CREATE INDEX idx_space_workflow_runs_space_id ON space_workflow_runs(space_id);

CREATE INDEX idx_space_workflow_runs_workflow_id ON space_workflow_runs(workflow_id);

CREATE INDEX idx_space_workflow_runs_status ON space_workflow_runs(status);

CREATE INDEX idx_space_wf_event_subs_space ON space_workflow_event_subscriptions(space_id);

CREATE INDEX idx_space_wf_event_subs_run ON space_workflow_event_subscriptions(workflow_run_id, subscription_kind);

CREATE INDEX idx_space_wf_event_subs_task ON space_workflow_event_subscriptions(task_id, subscription_kind);

CREATE INDEX idx_channel_cycle_events_window
		ON channel_cycle_events(run_id, channel_index, sent_at)
	;

CREATE UNIQUE INDEX idx_space_lh_agent_goals_one_owner
    ON space_long_horizon_agent_goals(goal_id)
    WHERE relationship = 'owner';

CREATE INDEX idx_goal_outcome_notifications_goal_pending
    ON space_goal_outcome_notifications(goal_id, status, created_at);

CREATE INDEX idx_goal_outcome_notifications_task
    ON space_goal_outcome_notifications(task_id, terminal_generation);

CREATE INDEX idx_space_agent_inactivity_claims_space
    ON space_agent_inactivity_claims(space_id, agent_id)
  ;

CREATE INDEX idx_space_workspaces_space_id ON space_workspaces(space_id);

CREATE UNIQUE INDEX idx_space_workspaces_primary ON space_workspaces(space_id) WHERE is_primary = 1;

CREATE INDEX idx_node_executions_run ON node_executions(workflow_run_id);

CREATE INDEX idx_node_executions_node ON node_executions(workflow_run_id, workflow_node_id);

CREATE INDEX idx_node_executions_agent_session ON node_executions(agent_session_id);

CREATE UNIQUE INDEX idx_node_executions_unique_slot
			 ON node_executions(workflow_run_id, workflow_node_id, agent_name);

CREATE INDEX idx_goal_outcome_notifications_pending_created
      ON space_goal_outcome_notifications(status, created_at);

CREATE INDEX idx_goal_outcome_notifications_space_pending
      ON space_goal_outcome_notifications(space_id, status, created_at);

CREATE INDEX idx_space_github_watched_repo_lookup ON space_github_watched_repos(owner, repo, enabled);

CREATE INDEX idx_space_github_events_task ON space_github_events(task_id, occurred_at);

CREATE INDEX idx_space_github_events_repo ON space_github_events(space_id, repo_owner, repo_name, pr_number);

CREATE INDEX idx_space_tasks_evolution_scope_id ON space_tasks(evolution_scope_id);

CREATE INDEX idx_space_tasks_goal_created
    ON space_tasks(goal_id, created_at DESC, id DESC);

CREATE INDEX idx_space_tasks_goal_id ON space_tasks(goal_id);

CREATE INDEX idx_space_tasks_goal_status_created
    ON space_tasks(goal_id, status, created_at DESC, id DESC);

CREATE INDEX idx_space_tasks_space_id ON space_tasks(space_id);

CREATE INDEX idx_space_tasks_space_status_updated ON space_tasks(space_id, status, updated_at DESC, id DESC);

CREATE UNIQUE INDEX idx_space_tasks_task_number ON space_tasks(space_id, task_number);

CREATE INDEX idx_space_tasks_workflow_run_id ON space_tasks(workflow_run_id);

CREATE INDEX idx_space_tasks_owner_created
    ON space_tasks(space_id, created_at DESC, id DESC) WHERE status != 'archived';

CREATE INDEX idx_space_tasks_owner_status_created
    ON space_tasks(space_id, status, created_at DESC, id DESC);

CREATE INDEX idx_space_agent_templates_space ON space_agent_templates(space_id);

CREATE INDEX idx_space_lh_agent_reminders_space_active
    ON space_long_horizon_agent_reminders(space_id, agent_id) WHERE status = 'active';

CREATE INDEX idx_space_agent_template_version_seq_key
       ON space_agent_template_version_seq(key, next_version);

CREATE INDEX idx_space_agent_templates_key ON space_agent_templates(key);

CREATE UNIQUE INDEX idx_direct_task_active_attempt
      ON direct_task_execution_attempts(task_id) WHERE phase <> 'stopped';

CREATE INDEX idx_direct_process_launch_attempt
      ON direct_task_process_launches(attempt_id, session_id, generation);

CREATE INDEX idx_space_tasks_owner_updated
    ON space_tasks(space_id, updated_at DESC, id DESC) WHERE status != 'archived';

CREATE INDEX idx_message_delivery_session_message_active
      ON job_queue (json_extract(payload, '$.sessionId'), json_extract(payload, '$.messageUuid'))
      WHERE queue = 'message_delivery' AND status IN ('pending', 'processing')
  ;

CREATE INDEX idx_space_session_event_subscriptions_space ON space_session_event_subscriptions(space_id);

CREATE UNIQUE INDEX idx_neo_session_bindings_coordinator
    ON neo_session_bindings(COALESCE(concern_id, '')) WHERE kind IN ('neo', 'project');

CREATE INDEX idx_neo_publications_conversation_sequence
    ON neo_publications(conversation_id, sequence);

CREATE INDEX idx_neo_conversation_asks_cursor
    ON neo_conversation_asks(conversation_id, sequence);

CREATE INDEX idx_message_search_content_session_turns
      ON message_search_content(session_id, timestamp, id) WHERE kind = 'message';

CREATE INDEX idx_message_search_content_feed_turns
    ON message_search_content(session_id, timestamp, id) WHERE kind IN ('codex', 'claude');

CREATE INDEX idx_message_search_content_kind
    ON message_search_content(kind, id);

CREATE INDEX idx_space_external_event_deliveries_task ON space_external_event_deliveries(task_id);

CREATE INDEX idx_task_message_rows_task
    ON task_message_rows(task_id, created_at, seq);

CREATE INDEX idx_neo_publications_trigger
      ON neo_publications(conversation_id, json_extract(payload_json, '$.triggerId'))
      WHERE json_extract(payload_json, '$.triggerId') IS NOT NULL;

CREATE INDEX idx_workspace_project_folders_project
    ON workspace_project_folders(project_id);

CREATE INDEX idx_neo_route_folder ON neo_project_workspaces(CAST(substr(CAST(alias AS BLOB), instr(CAST(alias AS BLOB), x'00') + 1) AS TEXT) COLLATE NOCASE) WHERE alias LIKE 'folder:%';

CREATE INDEX idx_neo_route_repo ON neo_project_workspaces(substr(alias, 6, instr(alias, char(0)) - 6)) WHERE alias LIKE 'repo:%';

CREATE INDEX idx_neo_project_parent ON neo_concerns(parent_id);

CREATE UNIQUE INDEX idx_neo_project_epic ON neo_concerns(epic_url) WHERE epic_url IS NOT NULL;

CREATE INDEX idx_operation_refusals_at ON operation_refusals(at);

CREATE INDEX idx_neo_conversation_asks_chronology
    ON neo_conversation_asks(conversation_id, created_at, sequence);

CREATE INDEX idx_neo_publications_chronology
    ON neo_publications(conversation_id, created_at, sequence);

CREATE UNIQUE INDEX idx_claude_desktop_bridge_active
      ON claude_desktop_bridge_instances(session_id) WHERE retired = 0;

CREATE INDEX idx_space_goal_events_goal_created ON space_goal_events(goal_id, created_at DESC);

CREATE INDEX idx_space_goal_events_space_created ON space_goal_events(space_id, created_at DESC);

CREATE INDEX idx_space_goal_events_source_task ON space_goal_events(source_task_id, created_at DESC);

CREATE INDEX idx_message_search_vectors_model
    ON message_search_vectors(model, dimensions, content_id);

CREATE INDEX idx_sdk_messages_session_visible
    ON sdk_messages(session_id, parent_tool_use_id, timestamp, id, message_type, send_status,
      message_subtype);

CREATE INDEX idx_sdk_messages_session_subtype_time
      ON sdk_messages(session_id, message_subtype_norm, parent_tool_use_id, timestamp);

CREATE INDEX idx_neo_session_messages_conversation
    ON neo_session_messages(conversation_id, created_at, sequence);

CREATE INDEX idx_sdk_messages_session_window ON sdk_messages (session_id, parent_tool_use_id, timestamp, seq, message_subtype_norm, message_type, info_level, id, send_status, sdk_uuid);

CREATE INDEX idx_sdk_messages_status_projection ON sdk_messages (session_id, send_status, message_type, user_status_eligible, timestamp, id, sdk_uuid);

CREATE INDEX idx_sdk_messages_input_kind_time ON sdk_messages (session_id, message_type, input_kind, timestamp);

CREATE INDEX idx_sdk_messages_consumed_input_time ON sdk_messages (session_id, send_status, message_type, timestamp) WHERE message_type = 'user' AND send_status = 'consumed' AND input_kind IS NOT NULL;

CREATE INDEX idx_sdk_messages_restart_prompt ON sdk_messages (session_id, send_status, message_type, parent_tool_use_id, COALESCE(has_tool_result, 0), timestamp, id, sdk_uuid) WHERE message_type = 'user' AND send_status = 'consumed' AND parent_tool_use_id IS NULL AND sdk_uuid IS NOT NULL AND COALESCE(has_tool_result, 0) = 0;

CREATE INDEX idx_sdk_messages_task_input ON sdk_messages (session_id, task_id, task_input_eligible, timestamp, sdk_uuid) WHERE message_type = 'user' AND consumed_seq IS NOT NULL;

CREATE INDEX idx_sdk_messages_open_action ON sdk_messages (session_id, message_subtype, resolved) WHERE message_type = 'hyperneo_action';

CREATE INDEX idx_sdk_messages_first_block_time ON sdk_messages (session_id, COALESCE(first_block_type, 'text'), timestamp, message_type, parent_tool_use_id, send_status, input_kind);

CREATE INDEX idx_sdk_messages_consumed_boundary ON sdk_messages (session_id, consumed_seq, sdk_uuid) WHERE message_type = 'user' AND parent_tool_use_id IS NULL AND COALESCE(send_status, 'consumed') = 'consumed' AND COALESCE(is_replay, 0) = 0 AND COALESCE(internal_compaction_turn, 0) = 0 AND COALESCE(first_block_type, 'text') <> 'tool_result';

CREATE INDEX idx_sdk_messages_result_boundary ON sdk_messages (session_id, consumed_seq) WHERE message_type = 'result' AND is_terminal = 1 AND parent_tool_use_id IS NULL;

CREATE INDEX idx_sdk_messages_start_receipt ON sdk_messages (task_id, message_type, parent_tool_use_id, timestamp, seq, session_id, sdk_uuid) WHERE message_type = 'user' AND parent_tool_use_id IS NULL AND sdk_uuid IS NOT NULL AND info_level IS NOT NULL AND COALESCE(is_replay, 0) = 0 AND COALESCE(internal_compaction_turn, 0) = 0 AND COALESCE(first_block_type, 'text') <> 'tool_result';

CREATE INDEX idx_sdk_messages_result_time ON sdk_messages (session_id, message_type, parent_tool_use_id, timestamp) WHERE message_type = 'result' AND parent_tool_use_id IS NULL AND COALESCE(internal_compaction_turn, 0) = 0;

CREATE INDEX idx_sdk_messages_exchange_time ON sdk_messages (session_id, timestamp, seq) WHERE parent_tool_use_id IS NULL AND COALESCE(internal_compaction_turn, 0) = 0 AND (message_type = 'result' OR (message_type = 'user' AND COALESCE(send_status, 'consumed') = 'consumed' AND COALESCE(first_block_type, 'text') <> 'tool_result'));

CREATE INDEX idx_job_queue_status_completed ON job_queue(status, completed_at);

CREATE INDEX idx_tool_continuation_recovery_expiry
      ON tool_continuation_recovery(status, expires_at) WHERE status IN ('active', 'waiting_rebind');

CREATE INDEX idx_tool_continuation_inbox_expiry
      ON tool_continuation_inbox(status, expires_at) WHERE status = 'pending';

CREATE INDEX idx_message_delivery_message
      ON job_queue (json_extract(payload, '$.messageUuid'))
      WHERE queue = 'message_delivery'
  ;

CREATE UNIQUE INDEX idx_unpaired_connections_client
    ON unpaired_connections(client, IFNULL(origin, ''), IFNULL(host, ''), IFNULL(remote_address, ''), credential_rejected);

CREATE INDEX idx_neo_session_messages_outbound
    ON neo_session_messages(conversation_id, created_at, sequence)
    WHERE from_session GLOB 'neo:*';

CREATE INDEX idx_space_goals_space ON space_goals(space_id, status);

CREATE INDEX idx_space_goals_schedule ON space_goals(task_schedule_id);

CREATE INDEX idx_space_goals_active_task ON space_goals(active_task_id);

CREATE INDEX idx_space_goals_next_check_in ON space_goals(status, next_check_in_at);

CREATE INDEX idx_job_queue_message_uuid_lookup
    ON job_queue(json_extract(payload, '$.messageUuid'), queue, created_at DESC);

CREATE INDEX idx_neo_todo_sessions_ref ON neo_todo_sessions(ref, todo_id);

CREATE INDEX idx_neo_todos_ask ON neo_todos(matter_id, position);

CREATE INDEX idx_neo_todos_removed
    ON neo_todos(id) WHERE state = 'removed';

CREATE INDEX idx_neo_todos_ask_order
    ON neo_todos(matter_id, position, created_at);

CREATE INDEX idx_neo_todos_state_ask ON neo_todos(state, matter_id);

CREATE INDEX idx_sdk_messages_task_id
      ON sdk_messages(task_id, timestamp) WHERE task_id IS NOT NULL;

CREATE INDEX idx_sdk_messages_task_turn
      ON sdk_messages(task_id, conversation_turn_index) WHERE task_id IS NOT NULL;

CREATE INDEX idx_sdk_messages_task_session_turn
      ON sdk_messages(task_id, session_id, conversation_turn_index) WHERE task_id IS NOT NULL;

CREATE INDEX idx_work_delivery_inputs_todo ON work_delivery_inputs(todo_id, accepted_at);

CREATE INDEX idx_work_delivery_inputs_deadline ON work_delivery_inputs(deadline_at, id);

CREATE INDEX idx_work_delivery_inputs_ref ON work_delivery_inputs(
      json_extract(outcome, '$.ref.adapter'), json_extract(outcome, '$.ref.id'),
      json_extract(outcome, '$.ref.daemon'), accepted_at);

CREATE INDEX idx_work_turns_ended ON work_turns(ref, ended_at);

CREATE INDEX idx_front_neo_concerns_created ON neo_concerns(created_at DESC,id DESC);

CREATE INDEX idx_front_neo_todos_created ON neo_todos(created_at DESC,id DESC);

CREATE INDEX idx_session_external_events_source_topic_lower
    ON session_external_events(source, lower(topic));

CREATE INDEX idx_sdk_messages_session_consumed
		ON sdk_messages(session_id, consumed_seq);

CREATE INDEX idx_neo_session_messages_worker_batch
    ON neo_session_messages(conversation_id, created_at, sequence)
    WHERE from_session = 'system:worker-batch';

CREATE UNIQUE INDEX idx_session_schedule_runs_occurrence
    ON session_schedule_runs(schedule_id, due_at);

CREATE INDEX idx_session_schedule_runs_source
    ON session_schedule_runs(source_kind, source_id, fired_at);

CREATE INDEX idx_session_schedules_due ON session_schedules(status, next_run_at);

CREATE INDEX idx_session_schedules_target
      ON session_schedules(json_extract(target, '$.adapter'), json_extract(target, '$.id'));

CREATE INDEX idx_neo_todo_roles_todo_role ON neo_todo_roles(todo_id, role, at);

CREATE INDEX idx_work_adoptions_worker ON work_adoptions(adapter, id);

CREATE INDEX idx_work_delivery_inputs_target_ref
    ON work_delivery_inputs(json_extract(target, '$.ref.adapter'),
      json_extract(target, '$.ref.id'), json_extract(target, '$.ref.daemon'), accepted_at);

CREATE UNIQUE INDEX idx_work_delivery_inputs_change_seq
    ON work_delivery_inputs(change_seq);

CREATE UNIQUE INDEX idx_work_sessions_change_seq ON work_sessions(change_seq);

CREATE INDEX idx_usage_calls_at ON usage_calls(at);

CREATE INDEX idx_usage_calls_session ON usage_calls(source, session_id);

CREATE INDEX idx_neo_questions_ask ON neo_questions(matter_id, state);

CREATE INDEX idx_front_neo_questions_created ON neo_questions(created_at DESC,id DESC);

CREATE UNIQUE INDEX idx_work_started_exclusive_folder
      ON work_started_sessions (folder) WHERE exclusive_workspace IS NOT NULL;

CREATE INDEX idx_neo_matters_project ON neo_matters(project_id, updated_at);

CREATE INDEX idx_neo_matters_session ON neo_matters(session_id, status);

CREATE INDEX idx_front_neo_matters_created ON neo_matters(created_at DESC, id DESC);

CREATE INDEX idx_neo_session_messages_sender_recipient
      ON neo_session_messages(to_session, from_session);

CREATE INDEX idx_neo_matters_open
        ON neo_matters(status) WHERE status = 'open';

CREATE INDEX idx_neo_matters_parent
        ON neo_matters(parent_id) WHERE parent_id IS NOT NULL;

CREATE INDEX idx_neo_matters_recent
        ON neo_matters(updated_at, id);

CREATE INDEX idx_neo_todo_sessions_worker
        ON neo_todo_sessions(json_extract(ref, '$.adapter'), json_extract(ref, '$.id'));

CREATE INDEX idx_work_delivery_inputs_notice
        ON work_delivery_inputs(json_extract(target, '$.noticeTodoId'))
        WHERE json_extract(target, '$.noticeTodoId') IS NOT NULL;

CREATE INDEX idx_neo_todos_finished
        ON neo_todos(COALESCE(finished_at, updated_at));

CREATE INDEX idx_neo_publications_replies
          ON neo_publications(conversation_id, json_extract(payload_json, '$.replyTo'),
            json_extract(payload_json, '$.workOn'), json_extract(payload_json, '$.publishedBy'))
          WHERE json_extract(payload_json, '$.replyTo') IS NOT NULL;

CREATE INDEX idx_neo_publications_card_replies
          ON neo_publications(json_extract(payload_json, '$.cardReply.sourceMessageIds'),
            json_extract(payload_json, '$.publishedBy'))
          WHERE json_extract(payload_json, '$.cardReply.sourceMessageIds') IS NOT NULL;

CREATE INDEX idx_job_queue_note_subject_lookup
        ON job_queue(json_extract(payload, '$.neoAttention.subject.id'), queue, created_at DESC)
        WHERE json_extract(payload, '$.neoAttention.subject.id') IS NOT NULL;

CREATE INDEX idx_neo_todos_state_times
          ON neo_todos(state, updated_at, finished_at, id);

CREATE INDEX idx_neo_todos_named_session
          ON neo_todos(id) WHERE json_extract(named, '$.session') IS NOT NULL;

CREATE INDEX idx_pack_facts_release_kept
        ON pack_facts(todo_id) WHERE pack = 'core' AND key = 'release_kept';

CREATE INDEX idx_pack_facts_worker_reuse
          ON pack_facts(todo_id) WHERE pack = 'core' AND key = 'worker_reuse';

CREATE INDEX idx_neo_todos_check_urls
          ON neo_todos(id, state, started_at, check_json -> '$.params.urls')
          WHERE (check_json -> '$.params.urls') IS NOT NULL;

CREATE INDEX idx_neo_conversation_asks_retry_of
        ON neo_conversation_asks(conversation_id, json_extract(payload_json, '$.retryOf'))
        WHERE json_extract(payload_json, '$.retryOf') IS NOT NULL;

CREATE INDEX idx_neo_questions_answer_scope
        ON neo_questions(scope, answered_at DESC, id DESC)
        WHERE scope IS NOT NULL AND answered_by IS NOT NULL AND answered_at IS NOT NULL;

CREATE INDEX idx_neo_questions_recent_answers
          ON neo_questions(answered_at DESC, id DESC, matter_id, session_id)
          WHERE answered_by IS NOT NULL;

CREATE UNIQUE INDEX paired_devices_relay_credential ON paired_devices(relay_credential_id)
    WHERE relay_credential_id IS NOT NULL;

CREATE UNIQUE INDEX relay_device_unused_invitation ON relay_qr_joins(device_id)
    WHERE device_id IS NOT NULL AND psk IS NOT NULL;

CREATE INDEX idx_sessions_sdk_session_id
    ON sessions(sdk_session_id) WHERE sdk_session_id IS NOT NULL;

CREATE INDEX idx_sessions_acp_session_id
    ON sessions(acp_session_id) WHERE acp_session_id IS NOT NULL;

CREATE INDEX idx_sessions_parent ON sessions(parent_id);

CREATE INDEX idx_sessions_folder_activity
    ON sessions(space_id, room_id, last_active_at, status,
      COALESCE(main_repo_path, json_extract(metadata, '$.executionProjectPath'), workspace_path),
      type, id);

CREATE INDEX idx_github_session_watched_repo_lookup ON github_session_watched_repos(owner, repo, enabled);

CREATE VIEW relay_live_qr_joins AS
    SELECT j.*, COALESCE(r.expires_at, c.expires_at, j.device_expires_at) AS expires_at
    FROM relay_qr_joins j
    LEFT JOIN pairing_requests r ON r.id = j.request_id AND r.browser_join = 0
      AND r.granted_at IS NULL AND r.cancelled_at IS NULL AND r.denied_at IS NULL
    LEFT JOIN pairing_codes c ON c.id = j.code_id AND c.kind = 'human' AND c.two_way = 1
      AND c.used_at IS NULL AND c.voided_at IS NULL AND c.denied_at IS NULL
    LEFT JOIN paired_devices d ON d.id = j.device_id AND d.kind = 'human' AND d.revoked_at IS NULL
    WHERE r.id IS NOT NULL OR c.id IS NOT NULL OR (d.id IS NOT NULL AND
      (j.psk IS NOT NULL OR j.record IS NOT NULL OR d.relay_credential_id = j.credential_id));

CREATE TRIGGER session_counters_ai
    AFTER INSERT ON sessions BEGIN
      UPDATE session_counters SET
        total_count = total_count + CASE WHEN new.type NOT IN ('lobby', 'spaces_global', 'room_chat', 'planner', 'coder', 'leader', 'space_chat', 'space_task_agent') AND CASE WHEN json_valid(new.session_context) THEN (json_extract(new.session_context, '$.roomId') IS NULL AND json_extract(new.session_context, '$.spaceId') IS NULL) ELSE 1 END THEN 1 ELSE 0 END,
        archived_count = archived_count + CASE WHEN new.type NOT IN ('lobby', 'spaces_global', 'room_chat', 'planner', 'coder', 'leader', 'space_chat', 'space_task_agent') AND CASE WHEN json_valid(new.session_context) THEN (json_extract(new.session_context, '$.roomId') IS NULL AND json_extract(new.session_context, '$.spaceId') IS NULL) ELSE 1 END AND new.status = 'archived' THEN 1 ELSE 0 END
      WHERE id = 1;
    END;

CREATE TRIGGER session_counters_ad
    AFTER DELETE ON sessions BEGIN
      UPDATE session_counters SET
        total_count = total_count - CASE WHEN old.type NOT IN ('lobby', 'spaces_global', 'room_chat', 'planner', 'coder', 'leader', 'space_chat', 'space_task_agent') AND CASE WHEN json_valid(old.session_context) THEN (json_extract(old.session_context, '$.roomId') IS NULL AND json_extract(old.session_context, '$.spaceId') IS NULL) ELSE 1 END THEN 1 ELSE 0 END,
        archived_count = archived_count - CASE WHEN old.type NOT IN ('lobby', 'spaces_global', 'room_chat', 'planner', 'coder', 'leader', 'space_chat', 'space_task_agent') AND CASE WHEN json_valid(old.session_context) THEN (json_extract(old.session_context, '$.roomId') IS NULL AND json_extract(old.session_context, '$.spaceId') IS NULL) ELSE 1 END AND old.status = 'archived' THEN 1 ELSE 0 END
      WHERE id = 1;
    END;

CREATE TRIGGER session_counters_au
    AFTER UPDATE OF type, status, session_context ON sessions
    WHEN old.type IS NOT new.type
      OR old.status IS NOT new.status
      OR old.session_context IS NOT new.session_context
    BEGIN
      UPDATE session_counters SET
        total_count = total_count
          + CASE WHEN new.type NOT IN ('lobby', 'spaces_global', 'room_chat', 'planner', 'coder', 'leader', 'space_chat', 'space_task_agent') AND CASE WHEN json_valid(new.session_context) THEN (json_extract(new.session_context, '$.roomId') IS NULL AND json_extract(new.session_context, '$.spaceId') IS NULL) ELSE 1 END THEN 1 ELSE 0 END - CASE WHEN old.type NOT IN ('lobby', 'spaces_global', 'room_chat', 'planner', 'coder', 'leader', 'space_chat', 'space_task_agent') AND CASE WHEN json_valid(old.session_context) THEN (json_extract(old.session_context, '$.roomId') IS NULL AND json_extract(old.session_context, '$.spaceId') IS NULL) ELSE 1 END THEN 1 ELSE 0 END,
        archived_count = archived_count
          + CASE WHEN new.type NOT IN ('lobby', 'spaces_global', 'room_chat', 'planner', 'coder', 'leader', 'space_chat', 'space_task_agent') AND CASE WHEN json_valid(new.session_context) THEN (json_extract(new.session_context, '$.roomId') IS NULL AND json_extract(new.session_context, '$.spaceId') IS NULL) ELSE 1 END AND new.status = 'archived' THEN 1 ELSE 0 END - CASE WHEN old.type NOT IN ('lobby', 'spaces_global', 'room_chat', 'planner', 'coder', 'leader', 'space_chat', 'space_task_agent') AND CASE WHEN json_valid(old.session_context) THEN (json_extract(old.session_context, '$.roomId') IS NULL AND json_extract(old.session_context, '$.spaceId') IS NULL) ELSE 1 END AND old.status = 'archived' THEN 1 ELSE 0 END
      WHERE id = 1;
    END;

CREATE TRIGGER space_agent_memory_ai
		AFTER INSERT ON space_agent_memory BEGIN
			INSERT INTO space_agent_memory_fts(rowid, key, content, tags)
			VALUES (new.id, new.key, new.content, new.tags);
		END;

CREATE TRIGGER space_agent_memory_ad
		AFTER DELETE ON space_agent_memory BEGIN
			INSERT INTO space_agent_memory_fts(space_agent_memory_fts, rowid, key, content, tags)
			VALUES ('delete', old.id, old.key, old.content, old.tags);
		END;

CREATE TRIGGER space_agent_memory_au
		AFTER UPDATE OF key, content, tags ON space_agent_memory BEGIN
			INSERT INTO space_agent_memory_fts(space_agent_memory_fts, rowid, key, content, tags)
			VALUES ('delete', old.id, old.key, old.content, old.tags);
			INSERT INTO space_agent_memory_fts(rowid, key, content, tags)
			VALUES (new.id, new.key, new.content, new.tags);
		END;

CREATE TRIGGER direct_task_session_no_reuse
      BEFORE INSERT ON direct_task_execution_attempts
      WHEN EXISTS (SELECT 1 FROM direct_task_session_provenance WHERE session_id = NEW.session_id)
      BEGIN SELECT RAISE(IGNORE); END;

CREATE TRIGGER direct_task_session_record_provenance
      AFTER INSERT ON direct_task_execution_attempts
      BEGIN
        INSERT INTO direct_task_session_provenance(session_id) VALUES(NEW.session_id);
      END;

CREATE TRIGGER direct_task_session_identity_immutable
      BEFORE UPDATE OF session_id ON direct_task_execution_attempts
      WHEN NEW.session_id <> OLD.session_id
      BEGIN SELECT RAISE(ABORT, 'Direct attempt session identity is immutable'); END;

CREATE TRIGGER increment_task_lifecycle_generation
    AFTER UPDATE OF status, task_agent_session_id, workflow_run_id ON space_tasks
    WHEN OLD.status IS NOT NEW.status OR OLD.task_agent_session_id IS NOT NEW.task_agent_session_id
      OR OLD.workflow_run_id IS NOT NEW.workflow_run_id
    BEGIN
      UPDATE space_tasks SET lifecycle_generation = OLD.lifecycle_generation + 1 WHERE id = NEW.id;
    END;

CREATE TRIGGER sessions_incarnation_insert AFTER INSERT ON sessions
    BEGIN
      INSERT OR REPLACE INTO session_incarnations(session_id) VALUES (NEW.id);
    END;

CREATE TRIGGER sessions_incarnation_delete AFTER DELETE ON sessions
    BEGIN
      DELETE FROM session_incarnations WHERE session_id = OLD.id;
    END;

CREATE TRIGGER sessions_incarnation_rekey AFTER UPDATE OF id ON sessions
    WHEN NEW.id IS NOT OLD.id
    BEGIN
      DELETE FROM session_incarnations WHERE session_id = OLD.id;
      INSERT OR REPLACE INTO session_incarnations(session_id) VALUES (NEW.id);
    END;

CREATE TRIGGER sessions_incarnation_revive AFTER UPDATE OF status ON sessions
    WHEN OLD.status = 'archived' AND NEW.status IS NOT 'archived'
    BEGIN
      INSERT OR REPLACE INTO session_incarnations(session_id) VALUES (NEW.id);
    END;

CREATE TRIGGER message_search_content_ai
      AFTER INSERT ON message_search_content BEGIN
        INSERT INTO message_search_fts(rowid, title, body) VALUES (new.id, new.title, new.body);
      END;

CREATE TRIGGER message_search_content_ad
      AFTER DELETE ON message_search_content BEGIN
        INSERT INTO message_search_fts(message_search_fts, rowid, title, body)
        VALUES ('delete', old.id, old.title, old.body);
      END;

CREATE TRIGGER message_search_content_au
      AFTER UPDATE OF title, body ON message_search_content BEGIN
        INSERT INTO message_search_fts(message_search_fts, rowid, title, body)
        VALUES ('delete', old.id, old.title, old.body);
        INSERT INTO message_search_fts(rowid, title, body) VALUES (new.id, new.title, new.body);
      END;

CREATE TRIGGER message_search_content_vectors_ad
        AFTER DELETE ON message_search_content BEGIN
          DELETE FROM message_search_vectors WHERE content_id = old.id;
        END;

CREATE TRIGGER task_message_rows_ad
    AFTER DELETE ON sdk_messages BEGIN
      DELETE FROM task_message_rows WHERE id = OLD.id;
    END;

CREATE TRIGGER sdk_message_bodies_ad AFTER DELETE ON sdk_messages
    BEGIN DELETE FROM sdk_message_bodies WHERE seq=old.rowid; END;

CREATE TRIGGER task_message_bodies_ai
      AFTER INSERT ON sdk_message_bodies
      WHEN NOT EXISTS (SELECT 1 FROM sdk_message_body_copy_active)
      BEGIN INSERT INTO task_message_rows (id, task_id, session_id, seq, created_at, message_type, message_subtype, send_status, is_renderable, is_terminal, parent_tool_use_id, turn_index, sdk_uuid, json_subtype, flags, artifact_keys)
  SELECT sm.id, sm.task_id, sm.session_id, sm.rowid,
  CAST(ROUND((julianday(sm.timestamp) - 2440587.5) * 86400000) AS INTEGER),
  sm.message_type, sm.message_subtype, sm.send_status, sm.is_renderable, sm.is_terminal,
  sm.parent_tool_use_id, sm.conversation_turn_index, sm.sdk_uuid, CASE WHEN json_valid(body.sdk_message) THEN json_extract(body.sdk_message, '$.subtype') END,
  CASE WHEN json_valid(body.sdk_message) THEN
    16
    | CASE WHEN json_extract(body.sdk_message, '$.level') = 'info' THEN 32 ELSE 0 END
    | CASE
        WHEN sm.message_type = 'hyperneo_action'
          AND COALESCE(json_extract(body.sdk_message, '$.resolved'), 1) = 0
        THEN 64
        ELSE 0
      END
    | (
  SELECT COALESCE(
    MAX(CASE WHEN json_extract(b.value, '$.type') = 'text' AND TRIM(COALESCE(json_extract(b.value, '$.text'), '')) != '' THEN 1 ELSE 0 END)
    | MAX(CASE WHEN json_extract(b.value, '$.type') = 'thinking' AND TRIM(COALESCE(json_extract(b.value, '$.thinking'), '')) != '' THEN 2 ELSE 0 END)
    | MAX(CASE WHEN json_extract(b.value, '$.type') = 'tool_use' THEN 4 ELSE 0 END)
    | MAX(CASE WHEN json_extract(b.value, '$.type') = 'tool_use' AND json_extract(b.value, '$.name') IN ('Write', 'Edit', 'MultiEdit', 'TodoWrite') THEN 8 ELSE 0 END),
    0)
  FROM json_each(
    CASE
      WHEN sm.message_type = 'assistant'
        AND json_valid(body.sdk_message)
        AND json_type(body.sdk_message, '$.message.content') = 'array'
      THEN body.sdk_message
    END,
    '$.message.content'
  ) b
  WHERE json_valid(b.value) AND json_type(b.value) = 'object'
)
  ELSE 0 END, (
  SELECT json_group_array(artifactKey)
  FROM (
    SELECT DISTINCT
      CASE
        WHEN json_extract(b.value, '$.name') = 'TodoWrite' THEN 'todo'
        ELSE 'file:' || json_extract(b.value, '$.input.file_path')
      END AS artifactKey
    FROM json_each(
      CASE
        WHEN sm.message_type = 'assistant'
          AND json_valid(body.sdk_message)
          AND json_type(body.sdk_message, '$.message.content') = 'array'
        THEN body.sdk_message
      END,
      '$.message.content'
    ) b
    WHERE CASE
      WHEN json_valid(b.value) THEN CASE
        WHEN json_type(b.value) = 'object' THEN 1
        ELSE 0
      END
      ELSE 0
    END
    AND json_type(b.value, '$.id') = 'text'
    AND json_extract(b.value, '$.type') = 'tool_use'
    AND (
      json_extract(b.value, '$.name') NOT IN ('Write', 'Edit', 'MultiEdit')
      OR CASE
        WHEN json_extract(b.value, '$.name') = 'Write' THEN
          json_type(b.value, '$.input.file_path') = 'text'
          AND json_type(b.value, '$.input.content') = 'text'
        WHEN json_extract(b.value, '$.name') = 'Edit' THEN
          json_type(b.value, '$.input.file_path') = 'text'
          AND json_type(b.value, '$.input.old_string') = 'text'
          AND json_type(b.value, '$.input.new_string') = 'text'
        ELSE
          json_type(b.value, '$.input.file_path') = 'text'
          AND EXISTS (
            SELECT 1 FROM (
              SELECT me.value AS editValue
              FROM json_each(b.value, '$.input.edits') me
              WHERE CASE
                WHEN json_valid(me.value) THEN CASE
                  WHEN json_type(me.value) = 'object' THEN 1
                  ELSE 0
                END
                ELSE 0
              END
              ORDER BY me.key
              LIMIT 1
            ) firstEdit
            WHERE json_type(firstEdit.editValue, '$.old_string') = 'text'
              AND json_type(firstEdit.editValue, '$.new_string') = 'text'
          )
      END
    )
    AND (
      json_extract(b.value, '$.name') != 'TodoWrite'
      OR (
        json_type(b.value, '$.input.todos') = 'array'
        AND NOT EXISTS (
          SELECT 1 FROM json_each(b.value, '$.input.todos') te
          WHERE CASE
            WHEN json_valid(te.value) THEN CASE
              WHEN json_type(te.value) = 'object' THEN CASE
                WHEN json_type(te.value, '$.content') = 'text'
                  THEN json_type(te.value, '$.status') != 'text'
                ELSE 1
              END
              ELSE 1
            END
            ELSE 1
          END
        )
      )
    )
      AND json_extract(b.value, '$.name') IN ('Write', 'Edit', 'MultiEdit', 'TodoWrite')
  )
  HAVING COUNT(*) > 0
)
  FROM sdk_messages sm JOIN sdk_message_bodies body ON body.seq=sm.rowid
  WHERE sm.rowid=NEW.seq AND sm.task_id IS NOT NULL
  ON CONFLICT(id) DO UPDATE SET json_subtype=excluded.json_subtype, flags=excluded.flags, artifact_keys=excluded.artifact_keys; END;

CREATE TRIGGER task_message_bodies_au
      AFTER UPDATE OF sdk_message ON sdk_message_bodies
      WHEN NOT EXISTS (SELECT 1 FROM sdk_message_body_copy_active)
      BEGIN INSERT INTO task_message_rows (id, task_id, session_id, seq, created_at, message_type, message_subtype, send_status, is_renderable, is_terminal, parent_tool_use_id, turn_index, sdk_uuid, json_subtype, flags, artifact_keys)
  SELECT sm.id, sm.task_id, sm.session_id, sm.rowid,
  CAST(ROUND((julianday(sm.timestamp) - 2440587.5) * 86400000) AS INTEGER),
  sm.message_type, sm.message_subtype, sm.send_status, sm.is_renderable, sm.is_terminal,
  sm.parent_tool_use_id, sm.conversation_turn_index, sm.sdk_uuid, CASE WHEN json_valid(body.sdk_message) THEN json_extract(body.sdk_message, '$.subtype') END,
  CASE WHEN json_valid(body.sdk_message) THEN
    16
    | CASE WHEN json_extract(body.sdk_message, '$.level') = 'info' THEN 32 ELSE 0 END
    | CASE
        WHEN sm.message_type = 'hyperneo_action'
          AND COALESCE(json_extract(body.sdk_message, '$.resolved'), 1) = 0
        THEN 64
        ELSE 0
      END
    | (
  SELECT COALESCE(
    MAX(CASE WHEN json_extract(b.value, '$.type') = 'text' AND TRIM(COALESCE(json_extract(b.value, '$.text'), '')) != '' THEN 1 ELSE 0 END)
    | MAX(CASE WHEN json_extract(b.value, '$.type') = 'thinking' AND TRIM(COALESCE(json_extract(b.value, '$.thinking'), '')) != '' THEN 2 ELSE 0 END)
    | MAX(CASE WHEN json_extract(b.value, '$.type') = 'tool_use' THEN 4 ELSE 0 END)
    | MAX(CASE WHEN json_extract(b.value, '$.type') = 'tool_use' AND json_extract(b.value, '$.name') IN ('Write', 'Edit', 'MultiEdit', 'TodoWrite') THEN 8 ELSE 0 END),
    0)
  FROM json_each(
    CASE
      WHEN sm.message_type = 'assistant'
        AND json_valid(body.sdk_message)
        AND json_type(body.sdk_message, '$.message.content') = 'array'
      THEN body.sdk_message
    END,
    '$.message.content'
  ) b
  WHERE json_valid(b.value) AND json_type(b.value) = 'object'
)
  ELSE 0 END, (
  SELECT json_group_array(artifactKey)
  FROM (
    SELECT DISTINCT
      CASE
        WHEN json_extract(b.value, '$.name') = 'TodoWrite' THEN 'todo'
        ELSE 'file:' || json_extract(b.value, '$.input.file_path')
      END AS artifactKey
    FROM json_each(
      CASE
        WHEN sm.message_type = 'assistant'
          AND json_valid(body.sdk_message)
          AND json_type(body.sdk_message, '$.message.content') = 'array'
        THEN body.sdk_message
      END,
      '$.message.content'
    ) b
    WHERE CASE
      WHEN json_valid(b.value) THEN CASE
        WHEN json_type(b.value) = 'object' THEN 1
        ELSE 0
      END
      ELSE 0
    END
    AND json_type(b.value, '$.id') = 'text'
    AND json_extract(b.value, '$.type') = 'tool_use'
    AND (
      json_extract(b.value, '$.name') NOT IN ('Write', 'Edit', 'MultiEdit')
      OR CASE
        WHEN json_extract(b.value, '$.name') = 'Write' THEN
          json_type(b.value, '$.input.file_path') = 'text'
          AND json_type(b.value, '$.input.content') = 'text'
        WHEN json_extract(b.value, '$.name') = 'Edit' THEN
          json_type(b.value, '$.input.file_path') = 'text'
          AND json_type(b.value, '$.input.old_string') = 'text'
          AND json_type(b.value, '$.input.new_string') = 'text'
        ELSE
          json_type(b.value, '$.input.file_path') = 'text'
          AND EXISTS (
            SELECT 1 FROM (
              SELECT me.value AS editValue
              FROM json_each(b.value, '$.input.edits') me
              WHERE CASE
                WHEN json_valid(me.value) THEN CASE
                  WHEN json_type(me.value) = 'object' THEN 1
                  ELSE 0
                END
                ELSE 0
              END
              ORDER BY me.key
              LIMIT 1
            ) firstEdit
            WHERE json_type(firstEdit.editValue, '$.old_string') = 'text'
              AND json_type(firstEdit.editValue, '$.new_string') = 'text'
          )
      END
    )
    AND (
      json_extract(b.value, '$.name') != 'TodoWrite'
      OR (
        json_type(b.value, '$.input.todos') = 'array'
        AND NOT EXISTS (
          SELECT 1 FROM json_each(b.value, '$.input.todos') te
          WHERE CASE
            WHEN json_valid(te.value) THEN CASE
              WHEN json_type(te.value) = 'object' THEN CASE
                WHEN json_type(te.value, '$.content') = 'text'
                  THEN json_type(te.value, '$.status') != 'text'
                ELSE 1
              END
              ELSE 1
            END
            ELSE 1
          END
        )
      )
    )
      AND json_extract(b.value, '$.name') IN ('Write', 'Edit', 'MultiEdit', 'TodoWrite')
  )
  HAVING COUNT(*) > 0
)
  FROM sdk_messages sm JOIN sdk_message_bodies body ON body.seq=sm.rowid
  WHERE sm.rowid=NEW.seq AND sm.task_id IS NOT NULL
  ON CONFLICT(id) DO UPDATE SET json_subtype=excluded.json_subtype, flags=excluded.flags, artifact_keys=excluded.artifact_keys; END;

CREATE TRIGGER task_message_rows_unassigned
    AFTER UPDATE OF task_id ON sdk_messages WHEN NEW.task_id IS NULL
    BEGIN DELETE FROM task_message_rows WHERE id=OLD.id; END;

CREATE TRIGGER task_message_rows_reassigned
    AFTER UPDATE OF task_id ON sdk_messages
    WHEN NEW.task_id IS NOT NULL AND OLD.task_id IS NULL BEGIN
      INSERT INTO task_message_rows (id, task_id, session_id, seq, created_at, message_type, message_subtype, send_status, is_renderable, is_terminal, parent_tool_use_id, turn_index, sdk_uuid, json_subtype, flags, artifact_keys)
      SELECT sm.id, sm.task_id, sm.session_id, sm.rowid,
  CAST(ROUND((julianday(sm.timestamp) - 2440587.5) * 86400000) AS INTEGER),
  sm.message_type, sm.message_subtype, sm.send_status, sm.is_renderable, sm.is_terminal,
  sm.parent_tool_use_id, sm.conversation_turn_index, sm.sdk_uuid, CASE WHEN json_valid(COALESCE(body.sdk_message,sm.sdk_message)) THEN json_extract(COALESCE(body.sdk_message,sm.sdk_message), '$.subtype') END,
  CASE WHEN json_valid(COALESCE(body.sdk_message,sm.sdk_message)) THEN
    16
    | CASE WHEN json_extract(COALESCE(body.sdk_message,sm.sdk_message), '$.level') = 'info' THEN 32 ELSE 0 END
    | CASE
        WHEN sm.message_type = 'hyperneo_action'
          AND COALESCE(json_extract(COALESCE(body.sdk_message,sm.sdk_message), '$.resolved'), 1) = 0
        THEN 64
        ELSE 0
      END
    | (
  SELECT COALESCE(
    MAX(CASE WHEN json_extract(b.value, '$.type') = 'text' AND TRIM(COALESCE(json_extract(b.value, '$.text'), '')) != '' THEN 1 ELSE 0 END)
    | MAX(CASE WHEN json_extract(b.value, '$.type') = 'thinking' AND TRIM(COALESCE(json_extract(b.value, '$.thinking'), '')) != '' THEN 2 ELSE 0 END)
    | MAX(CASE WHEN json_extract(b.value, '$.type') = 'tool_use' THEN 4 ELSE 0 END)
    | MAX(CASE WHEN json_extract(b.value, '$.type') = 'tool_use' AND json_extract(b.value, '$.name') IN ('Write', 'Edit', 'MultiEdit', 'TodoWrite') THEN 8 ELSE 0 END),
    0)
  FROM json_each(
    CASE
      WHEN sm.message_type = 'assistant'
        AND json_valid(COALESCE(body.sdk_message,sm.sdk_message))
        AND json_type(COALESCE(body.sdk_message,sm.sdk_message), '$.message.content') = 'array'
      THEN COALESCE(body.sdk_message,sm.sdk_message)
    END,
    '$.message.content'
  ) b
  WHERE json_valid(b.value) AND json_type(b.value) = 'object'
)
  ELSE 0 END, (
  SELECT json_group_array(artifactKey)
  FROM (
    SELECT DISTINCT
      CASE
        WHEN json_extract(b.value, '$.name') = 'TodoWrite' THEN 'todo'
        ELSE 'file:' || json_extract(b.value, '$.input.file_path')
      END AS artifactKey
    FROM json_each(
      CASE
        WHEN sm.message_type = 'assistant'
          AND json_valid(COALESCE(body.sdk_message,sm.sdk_message))
          AND json_type(COALESCE(body.sdk_message,sm.sdk_message), '$.message.content') = 'array'
        THEN COALESCE(body.sdk_message,sm.sdk_message)
      END,
      '$.message.content'
    ) b
    WHERE CASE
      WHEN json_valid(b.value) THEN CASE
        WHEN json_type(b.value) = 'object' THEN 1
        ELSE 0
      END
      ELSE 0
    END
    AND json_type(b.value, '$.id') = 'text'
    AND json_extract(b.value, '$.type') = 'tool_use'
    AND (
      json_extract(b.value, '$.name') NOT IN ('Write', 'Edit', 'MultiEdit')
      OR CASE
        WHEN json_extract(b.value, '$.name') = 'Write' THEN
          json_type(b.value, '$.input.file_path') = 'text'
          AND json_type(b.value, '$.input.content') = 'text'
        WHEN json_extract(b.value, '$.name') = 'Edit' THEN
          json_type(b.value, '$.input.file_path') = 'text'
          AND json_type(b.value, '$.input.old_string') = 'text'
          AND json_type(b.value, '$.input.new_string') = 'text'
        ELSE
          json_type(b.value, '$.input.file_path') = 'text'
          AND EXISTS (
            SELECT 1 FROM (
              SELECT me.value AS editValue
              FROM json_each(b.value, '$.input.edits') me
              WHERE CASE
                WHEN json_valid(me.value) THEN CASE
                  WHEN json_type(me.value) = 'object' THEN 1
                  ELSE 0
                END
                ELSE 0
              END
              ORDER BY me.key
              LIMIT 1
            ) firstEdit
            WHERE json_type(firstEdit.editValue, '$.old_string') = 'text'
              AND json_type(firstEdit.editValue, '$.new_string') = 'text'
          )
      END
    )
    AND (
      json_extract(b.value, '$.name') != 'TodoWrite'
      OR (
        json_type(b.value, '$.input.todos') = 'array'
        AND NOT EXISTS (
          SELECT 1 FROM json_each(b.value, '$.input.todos') te
          WHERE CASE
            WHEN json_valid(te.value) THEN CASE
              WHEN json_type(te.value) = 'object' THEN CASE
                WHEN json_type(te.value, '$.content') = 'text'
                  THEN json_type(te.value, '$.status') != 'text'
                ELSE 1
              END
              ELSE 1
            END
            ELSE 1
          END
        )
      )
    )
      AND json_extract(b.value, '$.name') IN ('Write', 'Edit', 'MultiEdit', 'TodoWrite')
  )
  HAVING COUNT(*) > 0
)
      FROM sdk_messages sm LEFT JOIN sdk_message_bodies body ON body.seq=sm.rowid
      WHERE sm.rowid=NEW.rowid
      ON CONFLICT(id) DO UPDATE SET json_subtype=excluded.json_subtype, flags=excluded.flags, artifact_keys=excluded.artifact_keys;
    END;

CREATE TRIGGER immutable_pack_preference_proposal
    BEFORE UPDATE OF question_id, request_id, values_json, question_text ON neo_pack_preference_proposals
    BEGIN SELECT RAISE(ABORT, 'immutable_preference_proposal'); END;

CREATE TRIGGER immutable_rule_proposal
    BEFORE UPDATE OF question_id, request_id, edit_json, question_text ON neo_rule_proposals
    BEGIN SELECT RAISE(ABORT, 'immutable_rule_proposal'); END;

CREATE TRIGGER immutable_artifact_file_update BEFORE UPDATE ON artifact_files
    BEGIN SELECT RAISE(ABORT, 'immutable_artifact_file'); END;

CREATE TRIGGER immutable_artifact_file_delete BEFORE DELETE ON artifact_files
    BEGIN SELECT RAISE(ABORT, 'immutable_artifact_file'); END;

CREATE TRIGGER neo_card_search_todo_ai
    AFTER INSERT ON neo_todos BEGIN
      INSERT INTO neo_card_search_content (source, entity_id, matter_id, title, meta, body, updated_at)
      VALUES ('todo', new.id, new.matter_id, new.title, CASE
      WHEN new.next_action IS NULL THEN new.state
      ELSE new.state || ' ' || new.next_action
    END, CASE
      WHEN new.report IS NULL AND new.evidence IS NULL THEN NULL
      ELSE COALESCE(new.report, '') || ' ' || COALESCE(new.evidence, '')
    END, new.updated_at);
    END;

CREATE TRIGGER neo_card_search_todo_au
    AFTER UPDATE OF title, state, next_action, report, evidence, matter_id, updated_at ON neo_todos BEGIN
      UPDATE neo_card_search_content
      SET title = new.title, meta = CASE
      WHEN new.next_action IS NULL THEN new.state
      ELSE new.state || ' ' || new.next_action
    END, body = CASE
      WHEN new.report IS NULL AND new.evidence IS NULL THEN NULL
      ELSE COALESCE(new.report, '') || ' ' || COALESCE(new.evidence, '')
    END, matter_id = new.matter_id,
          updated_at = new.updated_at
      WHERE source = 'todo' AND entity_id = new.id;
    END;

CREATE TRIGGER neo_card_search_todo_ad
    AFTER DELETE ON neo_todos BEGIN
      DELETE FROM neo_card_search_content WHERE source = 'todo' AND entity_id = old.id;
    END;

CREATE TRIGGER neo_front_project_fts_ai AFTER INSERT ON neo_concerns BEGIN
        INSERT INTO neo_front_project_fts(rowid,title) VALUES (new.rowid,new.title);
      END;

CREATE TRIGGER neo_front_project_fts_ad AFTER DELETE ON neo_concerns BEGIN
        INSERT INTO neo_front_project_fts(neo_front_project_fts,rowid,title)
          VALUES ('delete',old.rowid,old.title);
      END;

CREATE TRIGGER neo_front_project_fts_au AFTER UPDATE OF title ON neo_concerns
        WHEN old.title IS NOT new.title BEGIN
        INSERT INTO neo_front_project_fts(neo_front_project_fts,rowid,title)
          VALUES ('delete',old.rowid,old.title);
        INSERT INTO neo_front_project_fts(rowid,title) VALUES (new.rowid,new.title);
      END;

CREATE TRIGGER work_adoptions_on_insert AFTER INSERT ON neo_todo_sessions
    WHEN json_extract(NEW.target, '$.verb') = 'adopt'
    BEGIN INSERT INTO work_adoptions (todo_id, adapter, id, daemon, at)
  VALUES (NEW.todo_id, json_extract(NEW.target, '$.ref.adapter'),
    json_extract(NEW.target, '$.ref.id'), json_extract(NEW.target, '$.ref.daemon'),
    COALESCE(json_extract(NEW.target, '$.boundAt'),
      CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))); END;

CREATE TRIGGER work_adoptions_on_update AFTER UPDATE OF target ON neo_todo_sessions
    WHEN json_extract(NEW.target, '$.verb') = 'adopt' AND NEW.target IS NOT OLD.target
    BEGIN INSERT INTO work_adoptions (todo_id, adapter, id, daemon, at)
  VALUES (NEW.todo_id, json_extract(NEW.target, '$.ref.adapter'),
    json_extract(NEW.target, '$.ref.id'), json_extract(NEW.target, '$.ref.daemon'),
    COALESCE(json_extract(NEW.target, '$.boundAt'),
      CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))); END;

CREATE TRIGGER neo_memories_ai AFTER INSERT ON neo_memories BEGIN
    INSERT INTO neo_memories_fts(rowid, key, content) VALUES (new.id, new.key, new.content);
  END;

CREATE TRIGGER neo_memories_ad AFTER DELETE ON neo_memories BEGIN
    INSERT INTO neo_memories_fts(neo_memories_fts, rowid, key, content)
      VALUES ('delete', old.id, old.key, old.content);
  END;

CREATE TRIGGER neo_memories_au AFTER UPDATE OF key, content ON neo_memories BEGIN
    INSERT INTO neo_memories_fts(neo_memories_fts, rowid, key, content)
      VALUES ('delete', old.id, old.key, old.content);
    INSERT INTO neo_memories_fts(rowid, key, content) VALUES (new.id, new.key, new.content);
  END;

CREATE TRIGGER neo_card_search_content_ai
    AFTER INSERT ON neo_card_search_content BEGIN
      INSERT INTO neo_card_search_fts(rowid, title, meta, body)
      VALUES (new.id, new.title, new.meta, new.body);
    END;

CREATE TRIGGER neo_card_search_content_ad
    AFTER DELETE ON neo_card_search_content BEGIN
      INSERT INTO neo_card_search_fts(neo_card_search_fts, rowid, title, meta, body)
      VALUES ('delete', old.id, old.title, old.meta, old.body);
    END;

CREATE TRIGGER neo_card_search_content_au
    AFTER UPDATE OF title, meta, body ON neo_card_search_content BEGIN
      INSERT INTO neo_card_search_fts(neo_card_search_fts, rowid, title, meta, body)
      VALUES ('delete', old.id, old.title, old.meta, old.body);
      INSERT INTO neo_card_search_fts(rowid, title, meta, body)
      VALUES (new.id, new.title, new.meta, new.body);
    END;

CREATE TRIGGER neo_card_search_question_ai
    AFTER INSERT ON neo_questions BEGIN
      INSERT INTO neo_card_search_content (source, entity_id, matter_id, title, meta, body, updated_at)
      VALUES ('question', new.id, new.matter_id, new.text, NULL, CASE
      WHEN new.answer IS NULL THEN NULL
      WHEN json_valid(new.answer) THEN json_extract(new.answer, '$')
      ELSE new.answer
    END, new.created_at);
    END;

CREATE TRIGGER neo_card_search_question_au
    AFTER UPDATE OF text, answer, answered_at, created_at ON neo_questions BEGIN
      UPDATE neo_card_search_content
      SET title = new.text, body = CASE
      WHEN new.answer IS NULL THEN NULL
      WHEN json_valid(new.answer) THEN json_extract(new.answer, '$')
      ELSE new.answer
    END,
          updated_at = COALESCE(new.answered_at, new.created_at)
      WHERE source = 'question' AND entity_id = new.id;
    END;

CREATE TRIGGER neo_card_search_question_ad
    AFTER DELETE ON neo_questions BEGIN
      DELETE FROM neo_card_search_content WHERE source = 'question' AND entity_id = old.id;
    END;

CREATE TRIGGER neo_question_option_details_json_insert
      BEFORE INSERT ON neo_questions
      WHEN NEW.option_details_json IS NOT NULL AND NOT json_valid(NEW.option_details_json)
      BEGIN SELECT RAISE(ABORT, 'invalid option details JSON'); END;

CREATE TRIGGER neo_question_option_details_json_update
      BEFORE UPDATE OF option_details_json ON neo_questions
      WHEN NEW.option_details_json IS NOT NULL AND NOT json_valid(NEW.option_details_json)
      BEGIN SELECT RAISE(ABORT, 'invalid option details JSON'); END;

CREATE TRIGGER neo_card_search_matter_ai
        AFTER INSERT ON neo_matters BEGIN
          INSERT INTO neo_card_search_content (source, entity_id, matter_id, title, meta, body, updated_at)
          VALUES ('ask', new.id, new.id, new.title, new.request, new.outcome, new.updated_at);
        END;

CREATE TRIGGER neo_card_search_matter_au
        AFTER UPDATE OF title, request, outcome, updated_at ON neo_matters BEGIN
          UPDATE neo_card_search_content
          SET title = new.title, meta = new.request, body = new.outcome, updated_at = new.updated_at
          WHERE source = 'ask' AND entity_id = new.id;
        END;

CREATE TRIGGER neo_card_search_matter_ad
        AFTER DELETE ON neo_matters BEGIN
          DELETE FROM neo_card_search_content WHERE source = 'ask' AND entity_id = old.id;
        END;

CREATE TRIGGER neo_questions_scope_insert
      AFTER INSERT ON neo_questions BEGIN
        UPDATE neo_questions SET scope = (SELECT CASE
    WHEN owner IS NULL THEN 'unavailable'
    WHEN substr(owner, 1, 4) = 'neo:' THEN owner
    ELSE 'shared'
  END FROM (
    SELECT COALESCE(parent.session_id, matter.session_id, neo_questions.session_id) AS owner
    FROM (SELECT 1)
    LEFT JOIN neo_matters matter ON matter.id = neo_questions.matter_id
    LEFT JOIN neo_matters parent ON parent.id = matter.parent_id
  )) WHERE rowid = NEW.rowid;
      END;

CREATE TRIGGER neo_questions_scope_reassign
      AFTER UPDATE OF matter_id, session_id ON neo_questions
      WHEN OLD.matter_id IS NOT NEW.matter_id OR OLD.session_id IS NOT NEW.session_id
      BEGIN
        UPDATE neo_questions SET scope = (SELECT CASE
    WHEN owner IS NULL THEN 'unavailable'
    WHEN substr(owner, 1, 4) = 'neo:' THEN owner
    ELSE 'shared'
  END FROM (
    SELECT COALESCE(parent.session_id, matter.session_id, neo_questions.session_id) AS owner
    FROM (SELECT 1)
    LEFT JOIN neo_matters matter ON matter.id = neo_questions.matter_id
    LEFT JOIN neo_matters parent ON parent.id = matter.parent_id
  )) WHERE rowid = NEW.rowid;
      END;

CREATE TRIGGER neo_matters_answer_scope_reassign
      AFTER UPDATE OF parent_id, session_id ON neo_matters
      WHEN OLD.parent_id IS NOT NEW.parent_id OR OLD.session_id IS NOT NEW.session_id
      BEGIN
        UPDATE neo_questions SET scope = (SELECT CASE
    WHEN owner IS NULL THEN 'unavailable'
    WHEN substr(owner, 1, 4) = 'neo:' THEN owner
    ELSE 'shared'
  END FROM (
    SELECT COALESCE(parent.session_id, matter.session_id, neo_questions.session_id) AS owner
    FROM (SELECT 1)
    LEFT JOIN neo_matters matter ON matter.id = neo_questions.matter_id
    LEFT JOIN neo_matters parent ON parent.id = matter.parent_id
  ))
        WHERE matter_id = NEW.id OR (OLD.session_id IS NOT NEW.session_id AND matter_id IN (
          SELECT id FROM neo_matters WHERE parent_id = NEW.id
        ));
      END;

CREATE TRIGGER neo_asks_reply_state_insert
      AFTER INSERT ON neo_conversation_asks BEGIN
        UPDATE neo_conversation_asks
  SET (reply_status, reply_publication_id) = (
    SELECT CASE WHEN json_extract(p.payload_json, '$.workOn') IS NOT 1 THEN 'answered' ELSE 'acknowledged' END, p.publication_id
    FROM neo_publications p INDEXED BY idx_neo_publications_replies,
      json_each(json_extract(p.payload_json, '$.replyTo')) ref
    WHERE p.conversation_id = neo_conversation_asks.conversation_id
      AND json_extract(p.payload_json, '$.replyTo') IS NOT NULL
      AND ref.type = 'text' AND ref.value = neo_conversation_asks.request_id
    ORDER BY json_extract(p.payload_json, '$.workOn') IS NOT 1 DESC, p.sequence DESC LIMIT 1
  ) WHERE sequence = NEW.sequence;
      END;

CREATE TRIGGER neo_publications_reply_state_insert
      AFTER INSERT ON neo_publications
      WHEN json_extract(NEW.payload_json, '$.replyTo') IS NOT NULL
      BEGIN
        UPDATE neo_conversation_asks
    SET reply_status = CASE WHEN json_extract(NEW.payload_json, '$.workOn') IS NOT 1 THEN 'answered' ELSE 'acknowledged' END, reply_publication_id = NEW.publication_id
    WHERE conversation_id = NEW.conversation_id
      AND request_id IN (SELECT value FROM json_each(json_extract(NEW.payload_json, '$.replyTo')) WHERE type = 'text')
      AND (reply_status IS NULL OR (json_extract(NEW.payload_json, '$.workOn') IS NOT 1, NEW.sequence) > (
        reply_status = 'answered',
        (SELECT prior.sequence FROM neo_publications prior
         WHERE prior.conversation_id = neo_conversation_asks.conversation_id
           AND prior.publication_id = neo_conversation_asks.reply_publication_id)
      ));
      END;

CREATE TRIGGER neo_publications_reply_state_update
      AFTER UPDATE OF conversation_id, publication_id, sequence, payload_json ON neo_publications
      WHEN OLD.conversation_id IS NOT NEW.conversation_id
        OR OLD.publication_id IS NOT NEW.publication_id
        OR OLD.sequence IS NOT NEW.sequence
        OR (json_extract(OLD.payload_json, '$.workOn') IS NOT 1) IS NOT (json_extract(NEW.payload_json, '$.workOn') IS NOT 1)
        OR json_extract(OLD.payload_json, '$.replyTo') IS NOT json_extract(NEW.payload_json, '$.replyTo')
      BEGIN
        UPDATE neo_conversation_asks
  SET (reply_status, reply_publication_id) = (
    SELECT CASE WHEN json_extract(p.payload_json, '$.workOn') IS NOT 1 THEN 'answered' ELSE 'acknowledged' END, p.publication_id
    FROM neo_publications p INDEXED BY idx_neo_publications_replies,
      json_each(json_extract(p.payload_json, '$.replyTo')) ref
    WHERE p.conversation_id = neo_conversation_asks.conversation_id
      AND json_extract(p.payload_json, '$.replyTo') IS NOT NULL
      AND ref.type = 'text' AND ref.value = neo_conversation_asks.request_id
    ORDER BY json_extract(p.payload_json, '$.workOn') IS NOT 1 DESC, p.sequence DESC LIMIT 1
  ) WHERE conversation_id = OLD.conversation_id
  AND request_id IN (SELECT value FROM json_each(json_extract(OLD.payload_json, '$.replyTo')) WHERE type = 'text')
  AND reply_publication_id = OLD.publication_id;
        UPDATE neo_conversation_asks
    SET reply_status = CASE WHEN json_extract(NEW.payload_json, '$.workOn') IS NOT 1 THEN 'answered' ELSE 'acknowledged' END, reply_publication_id = NEW.publication_id
    WHERE conversation_id = NEW.conversation_id
      AND request_id IN (SELECT value FROM json_each(json_extract(NEW.payload_json, '$.replyTo')) WHERE type = 'text')
      AND (reply_status IS NULL OR (json_extract(NEW.payload_json, '$.workOn') IS NOT 1, NEW.sequence) > (
        reply_status = 'answered',
        (SELECT prior.sequence FROM neo_publications prior
         WHERE prior.conversation_id = neo_conversation_asks.conversation_id
           AND prior.publication_id = neo_conversation_asks.reply_publication_id)
      ));
      END;

CREATE TRIGGER neo_publications_reply_state_delete
      AFTER DELETE ON neo_publications
      WHEN json_extract(OLD.payload_json, '$.replyTo') IS NOT NULL
      BEGIN
        UPDATE neo_conversation_asks
  SET (reply_status, reply_publication_id) = (
    SELECT CASE WHEN json_extract(p.payload_json, '$.workOn') IS NOT 1 THEN 'answered' ELSE 'acknowledged' END, p.publication_id
    FROM neo_publications p INDEXED BY idx_neo_publications_replies,
      json_each(json_extract(p.payload_json, '$.replyTo')) ref
    WHERE p.conversation_id = neo_conversation_asks.conversation_id
      AND json_extract(p.payload_json, '$.replyTo') IS NOT NULL
      AND ref.type = 'text' AND ref.value = neo_conversation_asks.request_id
    ORDER BY json_extract(p.payload_json, '$.workOn') IS NOT 1 DESC, p.sequence DESC LIMIT 1
  ) WHERE conversation_id = OLD.conversation_id
  AND request_id IN (SELECT value FROM json_each(json_extract(OLD.payload_json, '$.replyTo')) WHERE type = 'text')
  AND reply_publication_id = OLD.publication_id;
      END;

CREATE TRIGGER paired_device_retires_relay AFTER UPDATE OF revoked_at ON paired_devices
  WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL AND OLD.relay_credential_id IS NOT NULL
  BEGIN
    INSERT OR IGNORE INTO relay_revocations (relay_host, peer_id)
      SELECT relay_host, peer_id FROM relay_qr_joins
      WHERE credential_id = OLD.relay_credential_id AND peer_id IS NOT NULL;
    DELETE FROM relay_qr_joins WHERE credential_id = OLD.relay_credential_id;
  END;

CREATE TRIGGER address_ticket_retires_relay AFTER UPDATE OF device_id ON pairing_requests
  WHEN OLD.device_id IS NULL AND NEW.device_id IS NOT NULL AND
    (SELECT relay_credential_id FROM paired_devices WHERE id = NEW.device_id) IS NULL
  BEGIN
    DELETE FROM relay_qr_joins WHERE request_id = NEW.id;
  END;

CREATE TRIGGER address_code_retires_relay AFTER UPDATE OF device_id ON pairing_codes
  WHEN OLD.device_id IS NULL AND NEW.device_id IS NOT NULL AND
    (SELECT relay_credential_id FROM paired_devices WHERE id = NEW.device_id) IS NULL
  BEGIN
    DELETE FROM relay_qr_joins WHERE code_id = NEW.id;
  END;

CREATE TRIGGER revoked_device_retires_relay_invitations AFTER UPDATE OF revoked_at ON paired_devices
    WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
    BEGIN
      INSERT OR IGNORE INTO relay_revocations (relay_host, peer_id)
        SELECT relay_host, peer_id FROM relay_qr_joins
        WHERE device_id = NEW.id AND peer_id IS NOT NULL;
      DELETE FROM relay_qr_joins WHERE device_id = NEW.id;
    END;

CREATE TRIGGER immutable_matter_proposal
            BEFORE UPDATE OF question_id, project_id, title, topic, request, source_plan, desktop_apps_json
            ON neo_matter_proposals
            BEGIN SELECT RAISE(ABORT, 'immutable_matter_proposal'); END;

CREATE TRIGGER invalid_code_retires_relay AFTER UPDATE OF expires_at ON pairing_codes
  WHEN NEW.used_at IS NULL AND NEW.denied_at IS NULL AND NEW.voided_at IS NULL
    AND NEW.expires_at < OLD.expires_at
  BEGIN
    DELETE FROM relay_qr_joins WHERE code_id = NEW.id;
  END;

CREATE TRIGGER task_message_rows_ai AFTER INSERT ON sdk_messages
    WHEN NEW.task_id IS NOT NULL BEGIN INSERT INTO task_message_rows (id, task_id, session_id, seq, created_at, message_type, message_subtype, send_status, is_renderable, is_terminal, parent_tool_use_id, turn_index, sdk_uuid, json_subtype, flags, artifact_keys)
  SELECT sm.id, sm.task_id, sm.session_id, sm.rowid,
  CAST(ROUND((julianday(sm.timestamp) - 2440587.5) * 86400000) AS INTEGER),
  sm.message_type, sm.message_subtype, sm.send_status, sm.is_renderable, sm.is_terminal,
  sm.parent_tool_use_id, sm.conversation_turn_index, sm.sdk_uuid, NULL, 0, NULL FROM sdk_messages sm
  WHERE sm.rowid=NEW.rowid AND sm.task_id IS NOT NULL
  ON CONFLICT(id) DO UPDATE SET task_id=excluded.task_id, session_id=excluded.session_id, seq=excluded.seq, created_at=excluded.created_at, message_type=excluded.message_type, message_subtype=excluded.message_subtype, send_status=excluded.send_status, is_renderable=excluded.is_renderable, is_terminal=excluded.is_terminal, parent_tool_use_id=excluded.parent_tool_use_id, turn_index=excluded.turn_index, sdk_uuid=excluded.sdk_uuid; END;

CREATE TRIGGER task_message_rows_au
    AFTER UPDATE OF timestamp,send_status,conversation_turn_index,is_renderable,is_terminal,
      task_id,session_id,parent_tool_use_id ON sdk_messages
    WHEN NEW.task_id IS NOT NULL BEGIN INSERT INTO task_message_rows (id, task_id, session_id, seq, created_at, message_type, message_subtype, send_status, is_renderable, is_terminal, parent_tool_use_id, turn_index, sdk_uuid, json_subtype, flags, artifact_keys)
  SELECT sm.id, sm.task_id, sm.session_id, sm.rowid,
  CAST(ROUND((julianday(sm.timestamp) - 2440587.5) * 86400000) AS INTEGER),
  sm.message_type, sm.message_subtype, sm.send_status, sm.is_renderable, sm.is_terminal,
  sm.parent_tool_use_id, sm.conversation_turn_index, sm.sdk_uuid, CASE WHEN json_valid(COALESCE(body.sdk_message,sm.sdk_message)) THEN json_extract(COALESCE(body.sdk_message,sm.sdk_message), '$.subtype') END,
  CASE WHEN json_valid(COALESCE(body.sdk_message,sm.sdk_message)) THEN
    16
    | CASE WHEN json_extract(COALESCE(body.sdk_message,sm.sdk_message), '$.level') = 'info' THEN 32 ELSE 0 END
    | CASE
        WHEN sm.message_type = 'hyperneo_action'
          AND COALESCE(json_extract(COALESCE(body.sdk_message,sm.sdk_message), '$.resolved'), 1) = 0
        THEN 64
        ELSE 0
      END
    | (
  SELECT COALESCE(
    MAX(CASE WHEN json_extract(b.value, '$.type') = 'text' AND TRIM(COALESCE(json_extract(b.value, '$.text'), '')) != '' THEN 1 ELSE 0 END)
    | MAX(CASE WHEN json_extract(b.value, '$.type') = 'thinking' AND TRIM(COALESCE(json_extract(b.value, '$.thinking'), '')) != '' THEN 2 ELSE 0 END)
    | MAX(CASE WHEN json_extract(b.value, '$.type') = 'tool_use' THEN 4 ELSE 0 END)
    | MAX(CASE WHEN json_extract(b.value, '$.type') = 'tool_use' AND json_extract(b.value, '$.name') IN ('Write', 'Edit', 'MultiEdit', 'TodoWrite') THEN 8 ELSE 0 END),
    0)
  FROM json_each(
    CASE
      WHEN sm.message_type = 'assistant'
        AND json_valid(COALESCE(body.sdk_message,sm.sdk_message))
        AND json_type(COALESCE(body.sdk_message,sm.sdk_message), '$.message.content') = 'array'
      THEN COALESCE(body.sdk_message,sm.sdk_message)
    END,
    '$.message.content'
  ) b
  WHERE json_valid(b.value) AND json_type(b.value) = 'object'
)
  ELSE 0 END, (
  SELECT json_group_array(artifactKey)
  FROM (
    SELECT DISTINCT
      CASE
        WHEN json_extract(b.value, '$.name') = 'TodoWrite' THEN 'todo'
        ELSE 'file:' || json_extract(b.value, '$.input.file_path')
      END AS artifactKey
    FROM json_each(
      CASE
        WHEN sm.message_type = 'assistant'
          AND json_valid(COALESCE(body.sdk_message,sm.sdk_message))
          AND json_type(COALESCE(body.sdk_message,sm.sdk_message), '$.message.content') = 'array'
        THEN COALESCE(body.sdk_message,sm.sdk_message)
      END,
      '$.message.content'
    ) b
    WHERE CASE
      WHEN json_valid(b.value) THEN CASE
        WHEN json_type(b.value) = 'object' THEN 1
        ELSE 0
      END
      ELSE 0
    END
    AND json_type(b.value, '$.id') = 'text'
    AND json_extract(b.value, '$.type') = 'tool_use'
    AND (
      json_extract(b.value, '$.name') NOT IN ('Write', 'Edit', 'MultiEdit')
      OR CASE
        WHEN json_extract(b.value, '$.name') = 'Write' THEN
          json_type(b.value, '$.input.file_path') = 'text'
          AND json_type(b.value, '$.input.content') = 'text'
        WHEN json_extract(b.value, '$.name') = 'Edit' THEN
          json_type(b.value, '$.input.file_path') = 'text'
          AND json_type(b.value, '$.input.old_string') = 'text'
          AND json_type(b.value, '$.input.new_string') = 'text'
        ELSE
          json_type(b.value, '$.input.file_path') = 'text'
          AND EXISTS (
            SELECT 1 FROM (
              SELECT me.value AS editValue
              FROM json_each(b.value, '$.input.edits') me
              WHERE CASE
                WHEN json_valid(me.value) THEN CASE
                  WHEN json_type(me.value) = 'object' THEN 1
                  ELSE 0
                END
                ELSE 0
              END
              ORDER BY me.key
              LIMIT 1
            ) firstEdit
            WHERE json_type(firstEdit.editValue, '$.old_string') = 'text'
              AND json_type(firstEdit.editValue, '$.new_string') = 'text'
          )
      END
    )
    AND (
      json_extract(b.value, '$.name') != 'TodoWrite'
      OR (
        json_type(b.value, '$.input.todos') = 'array'
        AND NOT EXISTS (
          SELECT 1 FROM json_each(b.value, '$.input.todos') te
          WHERE CASE
            WHEN json_valid(te.value) THEN CASE
              WHEN json_type(te.value) = 'object' THEN CASE
                WHEN json_type(te.value, '$.content') = 'text'
                  THEN json_type(te.value, '$.status') != 'text'
                ELSE 1
              END
              ELSE 1
            END
            ELSE 1
          END
        )
      )
    )
      AND json_extract(b.value, '$.name') IN ('Write', 'Edit', 'MultiEdit', 'TodoWrite')
  )
  HAVING COUNT(*) > 0
)
  FROM sdk_messages sm LEFT JOIN sdk_message_bodies body ON body.seq=sm.rowid
  WHERE sm.rowid=NEW.rowid AND sm.task_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM task_message_rows existing WHERE existing.id=sm.id); INSERT INTO task_message_rows (id, task_id, session_id, seq, created_at, message_type, message_subtype, send_status, is_renderable, is_terminal, parent_tool_use_id, turn_index, sdk_uuid, json_subtype, flags, artifact_keys)
  SELECT sm.id, sm.task_id, sm.session_id, sm.rowid,
  CAST(ROUND((julianday(sm.timestamp) - 2440587.5) * 86400000) AS INTEGER),
  sm.message_type, sm.message_subtype, sm.send_status, sm.is_renderable, sm.is_terminal,
  sm.parent_tool_use_id, sm.conversation_turn_index, sm.sdk_uuid, NULL, 0, NULL FROM sdk_messages sm
  WHERE sm.rowid=NEW.rowid AND sm.task_id IS NOT NULL
  ON CONFLICT(id) DO UPDATE SET task_id=excluded.task_id, session_id=excluded.session_id, seq=excluded.seq, created_at=excluded.created_at, message_type=excluded.message_type, message_subtype=excluded.message_subtype, send_status=excluded.send_status, is_renderable=excluded.is_renderable, is_terminal=excluded.is_terminal, parent_tool_use_id=excluded.parent_tool_use_id, turn_index=excluded.turn_index, sdk_uuid=excluded.sdk_uuid; END;

INSERT INTO migration_markers (key, applied_at) VALUES ('migration_001', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_002', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_003', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_004', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_005', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_006', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_007', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_008', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_009', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_010', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_011', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_012', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_013', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_014', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_015', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_016', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_017', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_018', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_019', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_020', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_021', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_022', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_023', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_024', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_025', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_026', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_027', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_028', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_029', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_030', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_031', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_032', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_033', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_034', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_035', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_036', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_037', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_038', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_039', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_040', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_041', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_042', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_043', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_044', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_045', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_046', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_047', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_048', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_049', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_050', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_051', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_052', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_053', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_054', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_055', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_056', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_057', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_058', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_059', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_060', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_061', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_062', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_063', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_064', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_065', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_066', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_067', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_068', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_069', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_070', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_071', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_072', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_073', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_074', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_075', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_076', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_077', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_078', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_079', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_080', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_081', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_082', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_083', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_084', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_085', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_086', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_087', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_088', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_089', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_090', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_091', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_092', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_093', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_094', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_095', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_096', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_097', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_098', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_099', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_100', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_101', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_102', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_103', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_104', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_105', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_106', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_107', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_108', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_109', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_110', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_111', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_112', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_113', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_114', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_115', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_116', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_117', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_118', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_119', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_120', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_121', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_122', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_123', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_124', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_125', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_126', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_127', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_128', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_129', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_130', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_131', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_132', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_133', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_134', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_135', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_136', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_137', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_138', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_139', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_140', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_141', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_142', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_143', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_144', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_145', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_146', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_147', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_148', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_149', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_150', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_151', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_152', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_153', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_154', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_155', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_156', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_157', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_158', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_159', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_160', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_161', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_162', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_163', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_164', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_165', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_166', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_167', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_168', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_169', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_170', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_171', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_172', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_173', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_174', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_175', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_176', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_177', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_178', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_179', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_180', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_181', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_182', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_183', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_184', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_185', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_186', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_187', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_188', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_189', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_190', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_191', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_192', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_193', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_194', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_195', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_196', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_197', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_198', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_199', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_200', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_201', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_202', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_203', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_204', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_205', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_206', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_207', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_208', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_209', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_210', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_211', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_212', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_213', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_214', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_215', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_216', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_217', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_218', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_219', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_220', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_221', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_222', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_223', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_224', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_225', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_226', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_227', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_228', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_229', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_230', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_231', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_232', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_233', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_234', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_235', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_236', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_237', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_238', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_239', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_240', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_241', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_242', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_243', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_244', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_245', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_246', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_247', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_248', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_249', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_250', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_251', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_252', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_253', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_254', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_255', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_256', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_257', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_258', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_260', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_261', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_262', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_263', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_264', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_265', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_266', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_267', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_268', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_269', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_270', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_271', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_272', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_273', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_274', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_275', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_276', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_277', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_278', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_279', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_280', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_281', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_282', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_283', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_284', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_285', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_286', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_287', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_288', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_289', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_290', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_291', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_292', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_293', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_294', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_295', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_296', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_297', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_298', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_299', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_300', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_301', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_302', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_303', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_304', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_305', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_306', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_307', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_308', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_309', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_310', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_311', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_312', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_313', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_314', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_315', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_316', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_317', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_318', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_319', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_320', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_321', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_322', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_323', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_324', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_325', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_326', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_327', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_328', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_329', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_330', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_331', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_332', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_333', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_334', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_335', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_336', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_337', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_338', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_339', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_340', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_341', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_342', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_343', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_344', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_345', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_346', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_347', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_348', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_349', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_350', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_351', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_352', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_353', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_354', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_355', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_356', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_357', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_358', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_359', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_360', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_361', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_362', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_363', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_364', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_365', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_366', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_367', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_368', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_369', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_370', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_371', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_372', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_373', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_374', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_375', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_376', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_377', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_378', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_379', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_380', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_381', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_382', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_383', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_384', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_385', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_386', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_387', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_388', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_389', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_390', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_391', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_392', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_393', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_394', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_395', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_396', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_397', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_398', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_399', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_400', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_401', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_402', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_403', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_404', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_405', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_406', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_407', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_408', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_409', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_410', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_411', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_412', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_413', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_414', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_415', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_416', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_417', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_418', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_419', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_420', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_421', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_422', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_424', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_425', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_426', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_427', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_428', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_429', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_430', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_431', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_432', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_433', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_434', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_435', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_436', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_437', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_438', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_439', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_440', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_441', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_442', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_443', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_444', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_445', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_446', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_447', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_448', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_449', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_450', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_451', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_452', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_453', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_454', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_455', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_456', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_457', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_458', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_459', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_460', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_461', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_462', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_463', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_464', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_465', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_466', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_467', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_468', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_469', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_470', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_471', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_472', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_473', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_474', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_475', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_476', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_477', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_478', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_479', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_480', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_481', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_482', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_483', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_484', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_485', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_486', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_487', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_488', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_489', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_490', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_491', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_492', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_493', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_494', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_495', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_496', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_497', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_498', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_499', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_500', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_501', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_502', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_503', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_504', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_505', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_506', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_507', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_508', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_509', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_510', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_511', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_512', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_513', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_514', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_515', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_516', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_517', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_518', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_519', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_520', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_521', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_522', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_523', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_524', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_525', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_526', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_527', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_528', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_529', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_530', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_531', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_532', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_533', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_534', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_535', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_536', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_537', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_538', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_539', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_540', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_541', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_542', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_543', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_544', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_545', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_546', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_547', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_548', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_549', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_551', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_552', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_553', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_554', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_555', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_556', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_557', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_558', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_559', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_560', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_561', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_562', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_563', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_564', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_565', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_566', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_567', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_568', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_569', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_570', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_571', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_572', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_573', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_574', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_575', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_576', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_577', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_578', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_579', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_580', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_581', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_582', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_583', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_584', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_585', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_586', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_587', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_588', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_589', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_590', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_591', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_592', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_593', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_594', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_595', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_596', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_597', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_598', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_599', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_600', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_601', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_602', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_603', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_604', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_605', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_606', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_607', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('migration_room_cleanup', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('neo_plan_signoff_rollout', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('schema_baseline_space', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('space_migration_420', 1);
INSERT INTO migration_markers (key, applied_at) VALUES ('space_migration_444', 1);
