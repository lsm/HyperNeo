import type { NamedQuery } from './types.ts';
import { mayChangeSessionList } from '../../storage/repositories/session-list-live-read.ts';
import {
  SESSION_GROUP_MESSAGES_BY_GROUP_SQL,
  DEBOUNCE_SESSION_GROUP_MESSAGES_MS,
  mapSessionGroupMessageRow,
} from './queries/session-groups.ts';
import {
  MCP_SERVERS_GLOBAL_SQL,
  mapMcpServerRow,
  SKILLS_LIST_SQL,
  mapSkillRow,
} from './queries/settings.ts';
import { SESSIONS_LIST_SQL, DEBOUNCE_SESSION_LIST_MS, mapSessionRow } from './queries/sessions.ts';
import {
  MESSAGES_BY_SESSION_SQL,
  messageRowFingerprint,
  DEBOUNCE_SDK_MESSAGES_MS,
  mapMessageRow,
  mapThinMessageRow,
} from './queries/messages.ts';
import { expandSessionMessages } from './queries/message-children.ts';

export const NAMED_QUERY_REGISTRY = new Map<string, NamedQuery>([
  [
    'sessionGroupMessages.byGroup',
    {
      sql: SESSION_GROUP_MESSAGES_BY_GROUP_SQL,
      paramCount: 1,
      debounceMs: DEBOUNCE_SESSION_GROUP_MESSAGES_MS,
      mapRow: mapSessionGroupMessageRow,
      buildScopeFilter: (params, db) => {
        const groupId = params[0] as string;
        const stmt = db.prepare(
          'SELECT 1 FROM session_group_members WHERE group_id = ? AND session_id = ? LIMIT 1'
        );
        return (scope) => {
          if (!scope.sessionId) return true;
          return !!stmt.get(groupId, scope.sessionId);
        };
      },
    },
  ],
  [
    'mcpServers.global',
    {
      sql: MCP_SERVERS_GLOBAL_SQL,
      paramCount: 0,
      mapRow: mapMcpServerRow,
    },
  ],
  [
    'skills.list',
    {
      sql: SKILLS_LIST_SQL,
      paramCount: 0,
      mapRow: mapSkillRow,
    },
  ],
  [
    'messages.bySession',
    {
      sql: MESSAGES_BY_SESSION_SQL,
      expandRows: expandSessionMessages,
      paramCount: 2,
      debounceMs: DEBOUNCE_SDK_MESSAGES_MS,
      mapRow: mapMessageRow,
      buildScopeFilter: (params) => {
        const targetSessionId = params[0] as string;
        return (scope) => {
          if (!scope.sessionId) return true;
          return scope.sessionId === targetSessionId;
        };
      },
      rowFingerprint: messageRowFingerprint,
    },
  ],
  [
    'sessions.list',
    {
      sql: SESSIONS_LIST_SQL,
      paramCount: 1,
      debounceMs: DEBOUNCE_SESSION_LIST_MS,
      mapRow: mapSessionRow,
      buildScopeFilter: () => mayChangeSessionList,
    },
  ],
]);

NAMED_QUERY_REGISTRY.set('messages.bySession.compact', {
  ...NAMED_QUERY_REGISTRY.get('messages.bySession')!,
  sql: `-- thin feed: its own engine entry, so metadata is not shared
${MESSAGES_BY_SESSION_SQL}`,
  mapRow: mapThinMessageRow,
});

NAMED_QUERY_REGISTRY.set('messages.bySession.logical', {
  sql: 'SELECT id FROM sdk_messages WHERE session_id = ? ORDER BY timestamp DESC, rowid DESC LIMIT ?',
  paramCount: 2,
  debounceMs: DEBOUNCE_SDK_MESSAGES_MS,
  buildScopeFilter: NAMED_QUERY_REGISTRY.get('messages.bySession')!.buildScopeFilter,
});
