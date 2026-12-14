import type { Session } from '@hyperneo/shared';
import { memo } from 'preact/compat';
import { useState } from 'preact/hooks';
import { cloneConversationTitles, conversationTitle } from '../lib/session-sidebar-status';
import { allSessionStatuses } from '../lib/session-status';
import { currentSessionIdSignal } from '../lib/signals';
import { ConversationDisclosure } from './ConversationDisclosure';
import SessionListItem from './SessionListItem';

interface SessionConversationGroupProps {
  session: Session;
  childSessions: Session[];
  onSessionClick: (sessionId: string) => void;
  onArchive: (sessionId: string) => void | Promise<void>;
}

const sameGroup = (a: SessionConversationGroupProps, b: SessionConversationGroupProps) =>
  a.session === b.session &&
  a.onSessionClick === b.onSessionClick &&
  a.onArchive === b.onArchive &&
  a.childSessions.length === b.childSessions.length &&
  a.childSessions.every((child, index) => child === b.childSessions[index]);

export const SessionConversationGroup = memo(function SessionConversationGroup({
  session,
  childSessions,
  onSessionClick,
  onArchive,
}: SessionConversationGroupProps) {
  const [expanded, setExpanded] = useState(false);
  const selectedId = currentSessionIdSignal.value;
  const displayedTitle = conversationTitle(session.title, !!session.parentSessionId);
  const childTitles = cloneConversationTitles(displayedTitle, childSessions);
  const visible = expanded
    ? childSessions
    : childSessions.filter((child) => child.id === selectedId);
  const hiddenUnread =
    !expanded &&
    childSessions.some(
      (child) =>
        child.id !== selectedId && (allSessionStatuses.value.get(child.id)?.unreadCount ?? 0) > 0
    );
  return (
    <div>
      <SessionListItem
        session={session}
        onSessionClick={onSessionClick}
        onArchive={onArchive}
        unread={hiddenUnread}
        disclosure={
          childSessions.length > 0 && (
            <ConversationDisclosure
              expanded={expanded}
              title={displayedTitle}
              onToggle={() => setExpanded((value) => !value)}
            />
          )
        }
      />
      {visible.map((child) => (
        <SessionListItem
          key={child.id}
          session={child}
          onSessionClick={onSessionClick}
          onArchive={onArchive}
          displayTitle={childTitles.get(child.id)}
          nested
        />
      ))}
    </div>
  );
}, sameGroup);
