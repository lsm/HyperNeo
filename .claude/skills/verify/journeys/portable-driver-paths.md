# Host changes run the portable driver job

The job copies the desktop host source and lock file into its fixture. A change
to any of them must start it. From the repository root:

```bash
bun -e '
const yaml = await Bun.file(".github/workflows/portable-driver.yml").text();
const globs = Bun.YAML.parse(yaml).on.pull_request.paths.map((p) => new Bun.Glob(p));
const host = "packages/desktop/src-tauri/";
const files = [...new Bun.Glob(host + "src/**/*").scanSync(), host + "Cargo.lock"];
const missed = files.filter((file) => !globs.some((glob) => glob.match(file)));
console.log(`files=${files.length} missed=${missed.length}`);
process.exit(missed.length ? 1 : 0);
'
```

Expect `missed=0` and exit 0.
