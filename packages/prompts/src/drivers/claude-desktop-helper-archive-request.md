---
id: CLAUDE_DESKTOP_HELPER_ARCHIVE_REQUEST
---
Please archive the Claude Code session {{sessionId}} ({{title}}). HyperNeo released it because its work is finished.

Use only the native Desktop tool archive_session on that session id. If it says the session still has live work and Remote Control is on for it, call set_remote_control to turn Remote Control off for that session and archive it again. If a tool says a hook changed its input, call it once more with exactly the input it gives. Do nothing else, and never archive yourself. Reply with each tool's actual result.
