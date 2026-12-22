# The plan checker judges coverage, not step progress

The checker brief is the prompt a checker worker receives. For an
implementation plan it must not fail because step PRs are open or not yet
started; steps only run after the plan is done.

From `packages/daemon`, print the brief as the checker receives it and assert
the rule is present:

```bash
bun -e "import {NEO_WORK_PLAN_CHECK} from '@hyperneo/prompts'; const t=String(NEO_WORK_PLAN_CHECK); console.log(t.includes('Judge only whether the recorded steps cover the plan'))"
bun test tests/unit/1-core/operations/neo-todo-follow-up.test.ts -t "coverage rule"
```

Expect `true`, then one passing test.
