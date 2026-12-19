---
id: neo.preferences.set
---
Set the primary model, provider and thinking level for Neo and its projects, for the user only. Optional fallbacks stores an ordered preference list; runtime recovery uses the ordinary session policy. An empty list clears saved fallbacks; omitting it preserves the saved chain. Optional compaction on each model sets turnEndTokens (compact once a turn ends above it) and hardLimitTokens (compact mid-turn at it); omitting it keeps that model's saved limits and an empty object restores the defaults.
