# Check a replacement key before saving

Run the isolated model discovery journey with synthetic credentials.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/provider-model-discovery.ts
```

For Claude, confirm the three verdicts for a model list, HTTP 401 and HTTP 503.
After two reads through Settings' model list RPC, the daemon has a warm cache.
The helper calls the internal registry check directly because there is no save
option yet. Only the replacement key receives a 403. For each of the five
providers in the journey, inspect `provider-model-discovery.json` for a refused
verdict. A normal read still shows the cached model. A forced read sends the
original key and shows the same model. The helper intercepts provider traffic.
