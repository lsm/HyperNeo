# `hyperneo config show` and `config migrate`

```sh
.claude/skills/verify/config-cli.sh
```

Runs the real CLI against a temporary `HYPERNEO_DATA_DIR` with a clean env, so
the real data directory is never touched. It passes when `show` names each
value's source (flag, env, file, default), `migrate` copies env values into
`config.json` while keeping its other content, `show` then reports them from the
file, and a broken `config.json` is refused and left unchanged. Use it after
changing either command or the loader they share.
