# goppi working agreements

These notes apply to people and coding agents changing this repository. Start with
[CONTRIBUTING.md](CONTRIBUTING.md); it links the user documentation and the support matrix.

## Product decisions

- Make human and AI-agent workflows agree on state, missing evidence, spending
  boundaries, and next actions. Simplicity must not fabricate approval or success.
- Check the first-use instructions and actual output when changing user-facing
  behavior; remove stale or conflicting guidance that prevents a successful first run.

## Consistent engineering

Use the [Engineering policy](docs/ENGINEERING_POLICY.md) for implementation owners and
review evidence. Reuse an existing narrow implementation for the same semantics, and
record the reason when different semantics need a different path. Run regressions
before refactoring and reverify the final change. Never substitute a test count or a
successful slice for evidence of user or market success.

## Required local verification

For every code, dependency, test, build, or CI change, follow the
[preflight skill](.agents/skills/goppi-preflight/SKILL.md) before editing and before
reporting completion. For prose-only changes, check links and examples; do not launch
product tests. When examples alter a runtime contract, test that affected behavior.

- Use Node from `.nvmrc` and pnpm from `packageManager`.
- Add regression coverage for changed behavior. Preserve native, Docker-optional operation.
- Select verification by behavioral impact using [Local CI](docs/LOCAL_CI.md). Bounded
  changes need their affected tests and relevant lint/type/build checks.
- Report exact commands, results, and skipped checks. Changes after verification
  invalidate that evidence.
- Add a new scheduled job or external service only when the task requires it. Add a
  dependency or automatic publication only when the maintainer has approved it.

The Git pre-push hook runs quick checks and aborts on failure. Install it with
`sh scripts/install-quality-hook.sh`. Local hooks can be bypassed; pull request checks
are the shared gate.
