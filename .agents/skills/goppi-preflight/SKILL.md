---
name: goppi-preflight
description: Select and run local Goppi checks proportional to changed behavior, from focused tests to full release acceptance. Use for Goppi code, tests, dependencies, build and CI work.
---

# Goppi preflight

Read the repository AGENTS.md and docs/LOCAL_CI.md. LOCAL_CI.md owns the verification
scope policy; this skill does not impose a larger gate. Use Node from .nvmrc and
pnpm from packageManager.

Before editing, inspect the diff, changed behavior, semantic owner, callers and
existing regressions. Choose the smallest checks that can establish the intended
claim:

- Prose/comments only: review changed text, links and examples. No automatic suite.
- Bounded code/refactor: affected regressions and direct-consumer tests, plus relevant
  lint/type checks. Add build or an affected entry-point smoke when needed.
- Shared contracts, serialization/digests, authentication/spending, storage/process
  lifecycle, dependencies/build, or broad refactors: assess propagation explicitly.
  Run full if effects are broad or uncertain; acceptance if installation or several
  runtime entry points are affected. A filename alone does not select a gate.
- Release candidate: complete acceptance and the exact-tarball release procedure.
- Docker changes: relevant explicit Docker tests; Docker is not needed for unrelated
  native or documentation work. Workflow changes: actionlint when available.

A commit, push, handoff, stale receipt, or new user turn does not itself require full.
Batch related edits and run an expensive gate once at the required checkpoint.
During iteration rerun affected checks. Do not repeatedly run the full product suite
for a small follow-up, or add tests that restate prose or implementation details.

The push hook runs quality:quick and fails on nonzero; it does not prove product
coverage. Record the chosen tests, selection reason, outcome and gaps. Standard quality
gates save private JSON/log records automatically; wrap manual focused commands with
`node scripts/record-verification.mjs focused -- <command>`. Keep an earlier
full result distinct from a focused check of later changes; never claim stale evidence
as an exact-current-tree pass. For explicit acceptance on an unchanged full-verified
checkout, --reuse-full validates its receipt and runs the acceptance-only stages;
a mismatch intentionally falls back to complete acceptance. Choose that command only
when acceptance is actually required.

Read failures before retrying. For a timeout, preserve logs, investigate the affected
path and host load, and run it in isolation. Do not inflate deadlines, skip failures,
or claim a focused pass completed a failed full gate. Repeat a whole gate only if the
required verification claim still needs that gate. Do not bypass a failed Git hook.

For a full/acceptance run, freeze source and docs through completion and compare the
worktree state afterward. Use the actual source/toolchain/dependency/environment scope
when interpreting receipts. In parallel worktrees record the path and terminal session;
stop only your owned session, and establish PID/worktree ownership before signaling.
Do not run competing heavy suites on the same host without measured capacity.

Use existing commands rather than a new testing framework. Install locked dependencies
only when needed; resolve toolchain problems locally. Report unavailable checks as gaps,
not passes. No remote GitHub job or paid provider call is needed for ordinary preflight.
