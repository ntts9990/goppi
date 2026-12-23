High risk: <!-- yes or no, with the reason -->

<!-- Keep the line above first. The answer is yes if the change touches: conclusions, statistics or
     grading rules; formats that goppi and eosa exchange; security, secrets, deletion or
     recovery; a release or the public snapshot.
     Sections 3 and 4 are optional if the change is not high risk and has at most 100
     changed lines, counting tests and documentation. -->

## What changed

<!-- One or two sentences. Link the roadmap item or the issue when there is one. -->

## Why

<!-- The observed failure, the evidence gap, or the roadmap requirement this addresses.
     Prefer a reproduced problem over a speculative improvement. -->

- Source: `W#` / `P#` plan item, or `newly discovered` with the observed evidence:
- Track: `A correctness` / `B structure` / `C evolution` / `D verification and evidence`:

## 1. Evidence for each completion condition

<!-- For each condition: the command you ran and what it returned. For a behaviour change,
     show red -> green. For a high-risk change, include these inputs: a small sample, no
     difference, missing values, a submitter who can pick favorable values or see the
     answers, input at the size limit, old records read by the new code. -->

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

## 2. Checks on this commit

- Finished, with results:
- Pending, skipped or not run (none of these is a pass):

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

## 3. Documentation compared with actual output

<!-- What you compared, and the result. -->

## 4. What did I miss?

<!-- What you found when you asked this again, and what you did about it. For a high-risk
     change, ask a person or a new agent that sees only the original request and the diff. -->

## Scope and limits

<!-- State what this change does NOT claim. -->

For cross-repository integration claims, name the other repo's branch and commit;
state separately whether the claimed command or contract exists on its public `main`.

- [ ] No new dependency, or the maintainer approved the dependency (reason and approval above)
- [ ] No change to approval, merge, revert or release authority
- [ ] Support matrix and docs updated if the supported surface changed
- [ ] No credential, private evalset, or customer data in the diff or the evidence
