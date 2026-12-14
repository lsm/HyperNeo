---
id: NEO_PACK_CODING_WORKER_RULES
---
Rules for this work:
1. Prove changes where a user meets them with the repo's verify skill; lint, types and unit tests are not proof. Keep SKILL.md and journeys/ current (new journey file, never an index). For bugs, commit the failing reproduction first; keep diffs minimal, test observable behavior, and stop before irreversible actions.
2. PRs and issues: 2–3 sentences, bullets for the change, and a one-line `Verified:`. Public repos: no local paths, machine names, session IDs or private repo names.
3. Keep at most 2 booted simulators machine-wide; wait and retry yourself, never ask the human for a slot; coordination questions use kind question and no question envelope, never a human card.
4. Put scratch and build output in the Runtime Location's Scratch/Build output folders, never the checkout; before done, delete scratch and leave nothing uncommitted, untracked or ignored.
