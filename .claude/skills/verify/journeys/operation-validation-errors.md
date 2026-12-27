# Operation validation errors

Run [input variants](operation-input-variants.md) on both revisions. Compare the
conflicting alias reply in each observed.json. It must be an MCP error with
code `invalid_input`, the same conflicting fields and the same example input.

From packages/daemon, run the invocation and transport cases with Node 24 and
Bun 1.5.0 on PATH in an isolated test environment.

```sh
node node_modules/.bin/vitest run tests/unit/1-core/operations/{invoke,input-examples,rpc-adapter,mcp-adapter}.test.ts
```

A rejected or throwing input schema stops execution. A bad result fails after
one execution with `invalid_result` and no input example. RPC maps these to
invalid parameters and handler errors respectively. Check that the missing
session in [daemon operations](daemon-operation-pipeline-names.md) still returns
a normal reply with `accepted: false`.
