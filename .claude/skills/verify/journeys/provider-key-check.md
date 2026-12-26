# Check a replacement key before saving

Run the isolated model discovery journey with synthetic credentials.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/provider-model-discovery.ts
```

Inspect `provider-key-check.json` for six fresh requests per provider across
nine built-ins and one custom HTTPS endpoint. Confirm acceptance, refusals
for 401 and 403, unknown for 500 and timeout, then a fresh acceptance.
The custom endpoint requires the configured tenant header on both the
anonymous challenge and the request carrying the typed key. Each request
gets its own timeout signal.
Provider records and auth status must stay unchanged.

After two reads through Settings' model list RPC, the daemon has a warm cache.
The helper calls the internal registry check directly because there is no save
option yet. Only the replacement key receives a 403. For each of the five
providers in the journey, inspect `provider-model-discovery.json` for a refused
verdict. A normal read still shows the cached model. A forced read sends the
original key and shows the same model. The helper intercepts provider traffic.

## Ollama Cloud endpoint evidence

On 2026-12-26, direct requests to `https://ollama.com` gave these results.
Neither request used a real key.

| Request | No authorization | Invalid Bearer token |
| --- | --- | --- |
| GET /api/tags | 200 | 200 |
| POST /api/me | 401 | 401 |

The public catalog cannot establish key acceptance. Ollama's
[cloud handler](https://github.com/ollama/ollama/blob/09eb4b80afb0ea8b8cb321362421c0c16d0451f9/server/routes.go#L2793-L2804)
calls [Whoami](https://github.com/ollama/ollama/blob/09eb4b80afb0ea8b8cb321362421c0c16d0451f9/api/client.go#L586-L592)
with an empty POST. Its [user response](https://github.com/ollama/ollama/blob/09eb4b80afb0ea8b8cb321362421c0c16d0451f9/api/types.go#L1206-L1215)
includes name and email. The journey simulates a successful Bearer response.
