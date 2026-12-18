# Preview project cleanup as main Neo

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/topic-merge.ts` with a fresh evidence directory.

After the nightly job, main Neo must receive a preview without applying cleanup. The same request from an unbound session must return `main_neo_only`. Compare `previewMs` for both calls together and require zero `mainBindingReads`.
