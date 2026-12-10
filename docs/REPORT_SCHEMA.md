# Review report schema

`goppi.review_report.v1` is the canonical, machine-readable review record for one sealed manual cycle. Its canonical JSON byte stream is authoritative; Markdown is a deterministic derived view and is never read by a gate.

Native execution is the default; its local process evidence has no image/container identity.
See [Native execution and replay](LOCAL_NATIVE_EVALUATION.md) for its trust and recovery limits.

## Input boundary

`goppi.review_report_request.v1` accepts only:

- a digest-verified `goppi.manual_cycle_result.v1` with digest-verified stage artifacts;
- optional condition audits bound to a listed stage-artifact digest; and
- an optional proposal status/digest, never proposal text or a patch.

The renderer rejects unknown fields, invalid content digests, duplicate or unbound condition audits, and strings that resemble credentials or raw prompt boundaries. It does not retain hidden task instructions, verifier output, full prompts, environment values, or tokens.

Nested measurement receipts must also satisfy their versioned internal missingness-count
relationships. A receipt with a valid historical digest but contradictory complete, planned,
imputation, missing-rate, or worst-case-estimate fields is refused at the existing receipt parser;
the report renderer does not clamp or repair it. Existing files are preserved byte for byte, and no
historical-store completeness claim is implied.

## Canonical fields

| Field | Meaning |
| --- | --- |
| `run` | Run ID, cycle-result digest, cycle status, classification, and lifecycle state. |
| `stages` | One safe summary per sealed stage: IDs/digests, classification, and `goppi://` content-addressed artifact reference. |
| `condition_audit` | Bound audit counts/status when supplied; otherwise explicit `not_measured`. Case identifiers are never emitted. |
| `counts` | Aggregated task, pair, missing, and repeat-observation counts. |
| `missingness_sensitivity` | Per-stage sealed complete-case and extreme-imputation counts, missing rates, and confirmation eligibility. Markdown derives recorded paired binary counts from these existing fields without changing a statistical read. |
| `effects` | Only sealed interval signals, including estimate and interval. |
| `reliability` | Only sealed reliability signal scores. |
| `cost` / `time` | Sum of sealed sequential provider units; time remains `not_measured` because stage evidence has no duration contract. |
| `hard_failures` / `limitations` | De-duplicated safety failures and redacted source-limitation digests; visible generic limits remain in the Markdown view. |
| `claim_reads` | Sealed claim-read summaries plus domain-separated digests of claim and provider-method identifiers. |
| `gate` | Classification, lifecycle state, reasons, and whether a failing `non_regression` read was recorded. A false flag means only that no such failure read was recorded; it is not evidence that regression was absent. |
| `proposal` | `not_requested`, `available` with only a digest, or `unavailable` with a limitation. |
| `experimental` | `stable_only` or `experimental_advisory`; experimental evidence never independently confirms a stable claim. |
| `authority` | Always `human_review: required`, `merge_authorized: false`, `revert_authorized: false`. |
| `human_actions` | Explicit review steps; never an automated mutation command. |
| `content_digest` | SHA-256 length-prefixed digest of every canonical field except itself. |

## Determinism and references

The report renderer uses canonical JSON, fixed English headings, lexical ordering, and no clock, locale, or timezone inputs. Free-text limitations, unavailable-proposal explanations, and provider method strings are hashed rather than copied into the report. The same sealed input therefore produces byte-identical JSON and Markdown across runs and timezones.

The Markdown view includes a stage-scoped **Recorded paired binary counts** section. Baseline and
candidate successes use the same complete-primary denominator, and the observed difference is the
candidate-success count minus the baseline-success count over that denominator. When no complete
primary pair exists, those rates and the observed difference are unavailable rather than zero. A
separate descriptive extreme-imputation range uses the planned-primary denominator and the sealed
candidate-worst/baseline-best and candidate-best/baseline-worst counts. That range is descriptive;
it is not a confidence interval, gate read, repeat aggregate, or interpretation of scalar or
experimental signals. Stages remain separate.

Each `goppi://runs/<run-id>/artifacts/<artifact-digest>` reference denotes the immutable artifact stored below `.goppi/runs/<run-id>/artifacts/<artifact-digest-without-prefix>.json`. The report validates that every rendered stage reference came from the sealed cycle result before rendering.
For a current authenticated local result, list, show, diagnose and report also reopen each
referenced stage copy before describing the run as reviewable. A missing, invalid or differently
bound copy makes list/show/diagnose mark that run's storage invalid with no review action; the
direct report command refuses with a typed stored-artifact failure. The sealed result still embeds
the stage bytes, but reads do not recreate the missing copy. Historical
v1–v3 results retain their established reader scope; this local availability check does not
change canonical report bytes or establish producer origin or grading validity.

## Exit-code mapping and renderer versions

`goppi gate` exits with the `quality_exit_code` of the local run view:

| Classification | Exit code | Meaning |
| --- | ---: | --- |
| `screened` / `confirmed` | 0 | Report rendered; human review remains required. |
| `indeterminate` / `incomplete` | 2 | Evidence is insufficient or a stage is incomplete. |
| `rejected` | 3 | A gate or hard-failure rejection was sealed. |

A newer renderer can derive different Markdown from unchanged canonical report JSON, so historical
Markdown must remain preserved and is not silently rewritten. Canonical JSON and its report digest
remain the machine-readable authority.

The local run `report` view and the CLI command result embed that derived Markdown. A renderer-only
change therefore preserves canonical report JSON and `report_digest` while changing the enclosing
local-run-view bytes and any command-result digest that covers those bytes. Golden view digests may
be refreshed only after the sealed plan, run identity, authentication tag, stored result bytes,
canonical report JSON, and report digest are independently confirmed unchanged. Record whether
gate and report views intentionally change, then pin their new bytes; unrelated changes still fail.

Current local run views use one v5 writer and include `evidence_scope.v1`. A stored-result read
marks local HMAC verification separately from stage source binding. Only a complete, read-time
recheck of a non-repeated deterministic Docker isolated JSON explore stage can mark that stage
`checked`; normal binary failure is still a checked source when its original chain is complete.
Native, Pi, repeated, held-out, historical and closed stages carry explicit unsupported or
not-captured reasons. A direct view over a caller-held result stays `not_checked`. Neither a local
HMAC nor matching source digests independently establishes producer origin, verifier correctness,
container identity separation or statistical validity. The same boundary reaches machine data and
human CLI/MCP text. Canonical report JSON and its digest do not change. Derived local gate/report
view digests intentionally change, including for historical stored runs; the unchanged stored
plan/result bytes and authentication tags remain the preservation oracle.

The Markdown labels the canonical report's policy value **sealed cycle classification**. A local
run report additionally shows **local execution evidence classification** in its accounting
section; this can be `incomplete` when the sealed cycle is `indeterminate` because primary
evidence is missing or a stage closed partially. Storage completion is a separate fact.
