---
id: work.read
---
Read a session's user and agent turns: sessionId, daemon (the place daemon, if any) and around (a turn's messageId, such as one from an earlier work.read) return the turns before and after it, oldest first; without around, the latest turns. To find an input you sent, pass input {adapter, marker} instead, where marker is its first line; not_found means no retained match, never proof it was not delivered. Do not combine input with around or cursor. Pass nextCursor as cursor to continue long text or older history. reply_unavailable marks an empty or unlocated reply. textComplete:false marks a clipped entry; for owned Copilot CLI work the full report comes from receipt-bound work.status.
