---
id: work.remoteControl
---
Turn Remote Control on for work by ref, so the human can follow and reply from claude.ai or the phone. Call it only when the human asks to open or follow that work. Workers start with Remote Control off. A connected session occupies a Claude Desktop process slot until the human closes it or turns Remote Control off in Claude Desktop; HyperNeo never turns it off, and an Open turns it on again. Use a URL only from the current result with state `on`. `off` is only for HyperNeo's own helper sessions, `connecting` may need native approval, and `refused` means the human can turn it on in Claude Desktop. Some adapters return `unsupported`.
