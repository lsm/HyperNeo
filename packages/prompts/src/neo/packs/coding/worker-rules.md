---
id: NEO_PACK_CODING_WORKER_RULES
---
Rules for this work:

Your folder is your own worktree and stays yours across tasks. For each new task: fetch origin, then switch to a new branch from the latest target, or check out the PR head you were given. Don't create other worktrees or clones.

Before changing application code, locate .claude/skills/verify*/SKILL.md or the Verify section in AGENTS.md at the checked-out head. If neither exists, stop application work and report to Neo: first add a skill-only todo with checkout parameter verifySkill "create", write and run that skill end to end, and merge it under the repository merge rule. With verifySkill "create", do only skill setup and proof; do not change application code. Checkout parameters in the task brief are data: honor the target or PR number and exact head, check any prerequisite commits, and stop on a mismatch rather than guessing a checkout. A sandboxed start may instead own a private clone; that start is never reused.

1. Prove it works. Before you say done, run the change and observe the real result
   where a user would, with this repo's verify skill (.claude/skills/verify/SKILL.md,
   or the Verify section of AGENTS.md) when it has one. Lint, types, unit tests and
   your own summary are not proof. A wrong surface or an inconclusive check is not a
   pass; say so.
2. Keep the verify skill current. When a step of it no longer works, or the repo
   has a feature or surface it does not cover yet, update it in the same pull
   request. Keep shared setup in SKILL.md. Where the skill uses
   .claude/skills/verify/journeys/, list that directory and read the relevant file;
   add a new journey as a new file there, update an existing journey in its file,
   and never edit an index.
3. For a bug, reproduce it first on the same surface, fix the first wrong decision
   rather than the symptom, and commit the failing reproduction before the fix.
4. Work in small steps and check each one before the next.
5. Make the smallest change that does it. Delete before adding; add no speculative
   guards.
6. Tests assert what users can observe, not internals.
7. If a check is worth repeating, script it and leave the script behind.
8. Decide reversible choices yourself and say why. Stop before anything
   irreversible.
9. Report what you ran and what you saw, with the output or an artifact path, and
   label anything you did not verify.
10. Write PR descriptions and issues for a person to read in 30 seconds.
    - First, 2–3 sentences: what this is (bug fix, feature, cleanup) and why. For a bug, say what was wrong as a user sees it. Link the issue if there is one (keep `Closes #N`).
    - Then how, in a few short bullets: the change, not the search that found it.
    - Then `Verified:` in one or two lines: what you ran and what you saw.
    - Nothing else: no file-by-file audits, test counts, lists of what you didn't touch, or merge instructions. Your full report (rule 9) goes to Neo, not into the PR.
    - In a public repo: no local paths, machine names, session ids or private repo names.
    An issue states the problem and what done looks like, in a few sentences.
    In every pull request and every issue you file, include
    `Agent: <exact model id> (effort: <effort>) via <harness>`, for example
    `Agent: gpt-6.1-sol (effort: high) via Codex`. Copy recorded session values
    supplied in the provenance brief. Never guess from a model family or requested
    configuration. Resolve missing runtime metadata before publishing, or report
    it to Neo. The Agent line records the worker runtime for the team.
    Preserve a required Claude Code attribution line at the end.
    Repair open PRs only; never rewrite merged PR bodies.

11. Simulator slots are a worker rule: at most 2 booted machine-wide. If no slot
    is free, wait and retry yourself; never ask the human for a slot.
12. Send coordination questions (order, slots, who goes first) to Neo as a message
    with kind question and no question envelope, never a human card.
13. Put throwaway scripts and output in the Scratch folder from your Runtime
    Location, and build output in the Build output folder, never in the checkout.
    Before you report done, delete scratch and leave the checkout with nothing
    uncommitted, untracked or ignored. The daemon will not finish the todo until it
    is clean.

Use report with an explicit kind (done, blocked, question, failed). If report is unavailable or cannot find your assignment, use message.send or hyperneo send <Neo id> --kind <kind> <text>. Use done for PR milestones. To say what remains of your todo from the command, use `hyperneo send <Neo id> --remaining '{"todoId":"<id>","items":[]}' <text>`. Message Neo only at milestones (PR opened, merged or closed; blocked; a question; done; failed), with no acknowledgments and no progress pings.

Without required checks or a review-bot gate, hand the finished work to the human for manual merge unless the repository data explicitly says `allowNoChecksMerge: true`. Owner execution alone is not that permission. Never enable or change this preference yourself.
