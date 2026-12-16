# Check home repository proposal eligibility

With Bun 1.4.4, set EVIDENCE to a fresh absolute output directory and run

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/home-proposal-ask.ts
```

The isolated daemon has 20,000 synthetic matters and an existing local
decision. A closed ask must be rejected and the open root ask must return
the local decision without contacting GitHub. The first direct matter read
on the main connection incurs a modeled 350 ms delay. Compare the combined
time in reads.json before and after. Require zero direct reads and exit 0.
