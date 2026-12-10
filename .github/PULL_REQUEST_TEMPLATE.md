## What changed

<!-- One or two sentences. Link the roadmap item or the issue when there is one. -->

## Why

<!-- The observed failure, the evidence gap, or the roadmap requirement this addresses.
     Prefer a reproduced problem over a speculative improvement. -->

- Source: `W#` / `P#` plan item, or `newly discovered` with the observed evidence:
- Track: `A correctness` / `B structure` / `C evolution` / `D verification and evidence`:

## Evidence

<!-- The commands you ran and what they returned. For a behaviour change, show red -> green. -->

For code changes, keep this map short and specific to the touched boundary:

- Failure/invariant or measured bottleneck; semantic owner and affected callers:
- Observable contracts: `preserve` / `intentional_change` / `not_applicable` for
  stored bytes/digest, machine/human output, domain state/reason, invocation
  mode/effects, command status, process exit, resources, authority, historical
  reader and CLI/MCP consumers (give reasons for N/A):
- Preservation oracle from outside the changed path; intentional-change target
  fixed from the owning contract or a reproduced task before edits:
- Selected failure, effect and resource witnesses; important exclusions:
- Actual entry-point result and evidence limit:

- [ ] Verification scope selected using `docs/LOCAL_CI.md`; record the affected
      behavior/callers, selected commands, exit codes, skipped checks and exclusions.
      Prose-only and bounded changes do not require full product tests by default.
- [ ] Full/acceptance used when broad propagation, runtime installation or release
      risk requires it; explain why. Distinguish an earlier full checkpoint from
      focused checks of subsequent changes. Quick CI and the push hook are not full coverage.
- [ ] Docker adapter verification when Docker paths change:
      `pnpm run test:docker`, plus the relevant explicit Docker E2E
      (`test:e2e:docker`, `test:e2e:preview:docker`, `test:e2e:pi-host:docker`,
      `test:e2e:task-run:docker`)
- [ ] A regression test accompanies each behaviour change

## Scope and limits

<!-- State what this change does NOT claim. -->

For cross-repository integration claims, name the other repo's branch and commit;
state separately whether the claimed command or contract exists on its public `main`.

- [ ] No new dependency, or the dependency is justified above
- [ ] No change to approval, merge, revert or release authority
- [ ] Support matrix and docs updated if the supported surface changed
- [ ] No credential, private evalset, or customer data in the diff or the evidence
