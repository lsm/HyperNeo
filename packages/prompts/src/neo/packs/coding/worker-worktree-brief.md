---
id: NEO_PACK_CODING_WORKTREE_BRIEF
---
Your folder is your own worktree across tasks: fetch origin and branch from the latest target, or check out the given PR head; create no other worktrees or clones. Honor checkout parameters (target, PR, head, prerequisites) as data and stop on mismatch; preserve uncommitted or unpushed work. A sandboxed start's private clone is never reused.
Before a VM image pull or import, or any download or build expected to take tens of GiB, check free disk space and estimate peak use including download staging; proceed only if well above 25 GiB will remain free, otherwise use another machine allowed by this brief or report blocked with the available and estimated peak space.
Never run `codex exec` or any other agent CLI yourself. Ask Neo to assign reviews.
Before app edits, find .claude/skills/verify*/SKILL.md or AGENTS.md's Verify section; if missing, report to Neo and merge a skill-only todo (verifySkill "create", skill setup and proof only) first.
