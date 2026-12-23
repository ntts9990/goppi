# Engineering policy

Goppi's purpose is to help people evaluate task-specific outcomes of harness changes and the
AI behavior they affect, interpret improvements, regressions and missing evidence, and use that
interpretation to guide the next revision and independent re-evaluation. Broader comparisons of
AI-behavior changes are a goal, not a currently supported claim without a suitable contract.
It should make a specific evaluation task easy to finish and give the person evidence they can
act on. Easier review is useful only when it helps this performance-improvement loop without
weakening decision accuracy. This document maps that purpose to Goppi's implementation owners
and development checks; it does not certify product quality or another repository's
release.

## Authority and sources of truth

| Source | Owns |
| --- | --- |
| Explicit task authority and [AGENTS.md](../AGENTS.md) | Authorized scope, workspace boundaries and working agreements |
| [Product contract](PRODUCT_CONTRACT.md), [measurement profiles](MEASUREMENT_PROFILES.md), [report schema](REPORT_SCHEMA.md) | Domain meanings and versioned evidence contracts |
| [Support matrix](SUPPORT_MATRIX.md) and architecture tests | Supported boundaries and capabilities |
| [Local CI](LOCAL_CI.md) and [preflight skill](../.agents/skills/goppi-preflight/SKILL.md) | Verification selection, exact commands and runtime requirements |
| This document | Goppi's engineering principles, review evidence and development checks |

Follow all applicable owners. A conflict is a defect to reconcile, not a choice
of whichever rule is easier. Identify the affected contract/owner, preserve the
existing evidence and authority boundary, and document the resolution. An approved
contract change needs its own compatibility decision and verification. A green
test, a plan, a local receipt or a task approval cannot manufacture missing facts.
Do not copy gate commands into another policy; link the maintained selector.

## Common principles mapped to Goppi

These IDs identify material invariants, not a checklist for every line of code.
They label Goppi review subjects. Related projects can align these subjects without
forcing a common language, implementation, schema or release process.

| ID | Principle | Review question |
| --- | --- | --- |
| EP1 | Intended outcome | Who is trying to do what, what inspectable result do they get, and what is the next useful action? |
| EP2 | Evidence honesty | Are unknown, missing, observed failure, source claims and independent verification distinct? Are original records and comparison conditions preserved? |
| EP3 | Authority separation | Are asset review, spending intent, execution, quality decision and deployment authority still distinct? |
| EP4 | Clear ownership | Does domain code own meaning, application code sequence the use case, and adapters implement external protocols and effects through narrow typed ports without re-deciding domain policy? Does the public boundary remain deliberate? |
| EP5 | Consistent implementation | Does the same decision, policy or contract use one semantic owner even where prior code looked different? Are callers, reuse and any genuinely different authority/version boundary explicit? |
| EP6 | Fresh verification | Does current evidence cover the changed behavior, its material failure modes and its actual supported use path? |
| EP7 | Reviewable change | Are scope, compatibility, dependencies, documentation and concurrent file ownership explicit? |
| EP8 | Reproducible cost and operation | Are resource limits, runtime/source provenance, private data and local-first verification handled explicitly? |
| EP9 | Focused advantage and delegation | Which narrow result does Goppi uniquely make verifiable? Can an existing agent or tool own candidate creation, analysis or prose while Goppi supplies a precise evidence contract instead of duplicating it? |
| EP10 | Human decision bandwidth | Can a person find the current state, decisive evidence, uncertainty, required judgment and next action without remembering opaque IDs, reading raw traces first or trusting an unexplained recommendation? |

Missing measurements do not become zero. Content hashes identify bytes; they do
not certify provenance, human review or truthful scoring. Fixture results do not
establish customer effectiveness. Repetition does not create independent cases.
A local check does not establish provider billing or cross-host exactly-once
execution. Implementation, verification, adoption and deployment are separate facts.

Prefer a small, distinctive outcome over broad feature coverage. Goppi should own
execution-bound evidence, condition binding, missingness and authority boundaries
where it can verify them. Let the calling agent or person author candidates and let
specialized consumers such as eosa inspect or analyze exported evidence.
Connect those responsibilities with narrow, versioned contracts. Add a competing
generator, judge, report writer or generic orchestration layer only after a concrete
user task shows that delegation cannot deliver the required result, and verify that
the added scope improves that task without weakening existing evidence contracts.

## Low-friction authoring and automatic continuation

For EP1 and EP5, derive supported schema/profile choices and mechanical identities
from validated artifacts and the existing profile/authoring owners. Generate
private preparatory files and return their locations and concrete next commands;
do not make people copy case IDs or hand-assemble a known review worksheet. CLI,
MCP and Pi must use the same application decision. Unknown or ambiguous meanings
remain explicit, and a generated worksheet does not constitute approval.

Keep product versions, serialized contract versions, and operating methods distinct.
Name user choices by purpose or effect, such as baseline/paired assessment,
native/Docker execution, or explicit answer inclusion. Do not expose schema generations
as routine `v1`/`v2` modes. Use the current representation through its existing owner,
preserve required historical readers and bytes, and refuse missing evidence rather than
silently falling back to weaker claims. Retiring a selector also requires updating help,
generated next commands and maintained callers; disclosure choices remain explicit.

When a new path supersedes an internal implementation, remove the old writer,
dispatcher and unused helpers in the same verified transition. Do not leave two
ways to make the same decision or call them user-facing `v1` and `v2` merely to
avoid cleanup. Keep a historical reader only when real persisted/public evidence
still needs it; record that compatibility reason and test it. Delete it when that
need ends. Distinct methods or trust contracts retain distinct names and owners.

Within the accepted objective, continue necessary implementation and follow-up
work through the delivery loop without asking the user to approve each routine
next step. Apply EP3 to real authority decisions, not to ordinary reversible
development.

## Human and agent decision surfaces

Goppi currently has no graphical interface. Apply this section first to CLI,
MCP, machine-readable files, and agent-facing results. If a graphical interface
is added later, it must project the same application result without recalculating
its judgment or authority, and its usability and accessibility need separate
validation. Apply the same information discipline to development handoffs:
show state, decisive evidence links, missingness, the remaining human choice,
and the next safe action before raw logs.

For EP1 and EP10, present one application result in two projections: a strict
machine-readable contract and a short human view. Both must preserve the same
state, evidence scope, missingness, limitations and authority. The human view
starts with the answer to the user's current question, then shows the decisive
reason, what remains unknown, the choice only a person can make and one concrete
next action when one is safe; otherwise say why none is available. Link to
bounded raw receipts for inspection instead of putting a
full trace in the primary view. A longer explanation is useful only if it helps
the reader verify a claim or make the next decision.

Prefer recognition to recall: carry authenticated aliases and digests forward,
generate reviewable private worksheets, show meaningful field paths and make
commands copyable. Never ask a user or agent to reconstruct a known schema from
memory or to infer `missing` from an empty result. Do not hide an unresolved
policy behind a prefilled number or show a command as ready when its worksheet
cannot yet pass validation. Give agents structured fields for the same state;
prose instructions are not a substitute for machine-readable refusal reasons.

Treat code as information for future humans and agents. Keep one semantic owner,
name modules by reason for change, and remove obsolete paths. A reviewer should
be able to trace an output field to its source contract and distinguish a pure
calculation from the effect that stores or executes it without a broad search.
Reduce incidental indirection, but keep a boundary when it prevents a distinct
policy or authority from being silently re-decided.

Validate these claims on a real task, not by counting tests or documentation
pages. Measure unaided task completion, time and manual lookups, incorrect
adoption decisions, ability to explain the evidence and its limits, and effort
spent verifying Goppi's output. Compare against the previous workflow under
matched input and budget. Until that is observed, describe the interface as
implemented and locally verified, not as proven to reduce cognitive load.

## Established implementation paths

Before adding code, find the existing owner and an applicable test. Prefer these
paths over a second implementation of the same concern:

| Concern | Existing owner / example | Avoid |
| --- | --- | --- |
| Exact required key/value option mechanics | `src/application/required-options.ts` | Per-command copies or a new general CLI framework |
| Domain schemas and versioned digests | The owning module's contracts; `src/content-addressing/` | Parallel validators or normalizing old stored bytes |
| Private artifact reads and immutable publication | `src/project/artifacts.ts`, `authenticated-artifacts.ts`, `immutable-artifacts.ts`, `private-filesystem.ts` | Raw replacement writes that bypass existing path, ownership or durability checks; feature-specific authentication errors inside common file I/O |
| Formats that goppi and eosa exchange | `fixtures/exchange-contract/`, with the steps in [Exchange contract](EXCHANGE_CONTRACT.md) | A format change without a contract change and an eosa import |
| Execution, cancellation and recovery | `src/application/live-execution/`, `src/runtime/` | A second runner, retry loop or spending ledger hidden in a wrapper |
| Human/agent projections and diagnostics | Application projections and `src/project/display-text.ts` | Recomputing verdicts in a presentation, printing raw secrets, or confusing historic attempts with new calls |
| Private model credential policy | `src/application/live-execution/credentials.ts`; private resolver ports in application composition | Reading private values during authoring/inspection, forwarding sanitized host environment as a credential, or revalidating the key differently in an adapter |
| Layer and effect boundaries | `tests/architecture/semantic-boundary-policy.ts` and its adversarial tests | A competing import allowlist or exceptions added only to silence a failure |
| Allowed findings that only shrink (frozen edges, unreachable files, grammar copies, source and test text patterns) | `tests/architecture/ratchet-ledger.ts`, its registry `tests/architecture/ratchets.ts`, judged by `architecture:check` | A ledger with its own format, comparison or gate (until C0-h-2b, the agent surface ledger and its growth files in `tests/quality/agent-surface-growth/` keep their own), or a test (Vitest or node:test) that walks the real tree |

Reuse does not mean treating unlike contracts as identical. The shared required-option parser
owns required pairs only; callers retain diagnostic labels, Boolean flags, domain checks, authority
and effect order. Raw byte hashes and versioned semantic digests have different
purposes. Native cache publication has a different mode/completion contract from
private evidence files. Keep these differences explicit and tested.

Within the private artifact read/publication owner, transient filesystem `dev`/`ino`
identities stay as bigint from acquisition through comparison. Do not round them to
numbers, serialize them into historical evidence, or treat a content digest as a
replacement for pathname ownership. Numeric sizes and usage budgets keep their
existing contracts. Other filesystem owners require their own failure-mode review
before claiming the same exact-identity guarantee.

Keep schemas near their semantic owner. Use existing typed errors and redaction
patterns. New abstraction requires a present repeated need, a bounded interface,
and less maintenance work than the existing alternatives. File length is a prompt
for investigation, not proof that splitting a module will improve it.

## Semantic ownership, ports and adapters

Before implementation, write down the affected decisions and invariants, their
current owner, input/output contracts and callers. A common module is selected by
shared meaning and reason for change, not by textual similarity. When two paths
decide the same credential validity, evidence state, authorization transition or
report meaning, route them through the existing owner even if their old conditionals
were shaped differently. Keep separate owners when authority, version, trust or
failure meaning differs; do not hide those boundaries behind flags in a generic
utility.

Goppi's domain contracts and pure calculations own policy. Application services
sequence validation, authority and effects. CLI, MCP, filesystem, process, provider
and persistence code are adapters around narrow typed ports. Adapters own technology-specific protocols, safety and technical error translation;
they must not re-decide domain policy. For example, the local
credential owner validates the exact private credential shape; command composition
may lazily connect a private resolver port to it, while the adapter neither copies
the key rules nor resolves credentials during authoring or inspection.

### Input, output and dependency boundary

| Boundary | Accepts and returns | Must not own |
| --- | --- | --- |
| Domain semantic modules (contracts and pure calculations within `measurement`, `evidence`, `gates`, `evalset`, `proposals`) | Validated, normalized, versioned facts and pure calculations with explicit missing/unknown states, units, comparison scope and provenance references | CLI text, filesystem paths, credentials, process lifecycle, private draft files or partially valid policies |
| Application use cases (`src/application/`) | Validates ingress, sequences authorization and effects through existing owners, and returns typed results or explicit refusals; authoring may create an **incomplete** private worksheet | A second statistical rule, evidence verdict, execution loop or storage authority |
| Adapters (CLI/MCP, process and provider bindings, project storage, wherever the module lives) | Translate external protocols and raw bytes to application inputs; preserve raw receipts and render the returned meaning for each client | Reinterpreting missingness, changing a gate decision or silently completing an unresolved policy |

Data flows from an adapter through an application use case into the core, then
back through an application result to an adapter. Compile-time dependencies point
inward: core modules never import application, CLI, MCP, report or runner modules.
Classify a module by its responsibility, not just its directory; for example, a
Git reader beside evalset contracts is still an external adapter.
The architecture guard also applies a conservative directory-level **no outward composition**
rule to reviewed-case, project, runtime, security and verifier owners. This protects dependency direction;
it does not declare every file in those directories pure. A reviewed-case storage adapter may
depend on authenticated project storage while neither owner imports application or host
orchestration. The runner-to-verifier observation is a shared contract rather than a verifier
import from a runner implementation. Other mixed areas still need responsibility-level
classification before the same guard is extended to them.
Only the owning core contract normalizes a value's meaning. Keep raw source bytes
and normalized projections separate; a content digest proves byte identity, not
producer truth or human approval. Never turn missing, infrastructure failure,
unmeasured and observed task failure into one score. Fixed common metrics keep
their stated estimand; any future domain extension needs its own named contract,
unit, source and policy instead of coercion into a universal score.

An authoring worksheet with `null` choices is an application artifact, not a
valid measurement or gate policy. It cannot cross the core plan-seal boundary
until the existing strict schemas accept it. The core may export schema literals
and invariant declarations for authoring to reuse, but it does not construct
invalid worksheet objects. Protect this boundary with the import-direction
architecture tests and an entry-point test that rejects an unfinished worksheet
before a sealed plan, alias, credential read or model dispatch.

The owning contract drives Zod/boundary validation and human- and model-facing
projections. Protect that relationship with contract tests containing meaningful
valid and invalid cases. Also test the supported entry point so composition is
real: lazy private resolvers, adapter wiring and failure-before-write/dispatch order
need execution-path evidence, not only import-boundary or helper tests.

Goppi's architecture rule uses ports-and-adapters and inward dependency
direction from [Ports and Adapters](https://alistair.cockburn.us/hexagonal-architecture)
and [Clean Architecture](https://blog.cleancoder.com/uncle-bob/2012/08/13/the-clean-architecture.html)
as reference patterns, not as a mandated directory layout, formal certification
or reason to create an interface per file, a generic framework or a wholesale
rewrite. Existing narrow modules remain preferred.

## The development loop

1. **Plan a bounded outcome.** Record the observed failure or measured bottleneck,
   intended user, affected decisions/invariants, semantic owner, inputs/outputs,
   callers, existing path to reuse, acceptance criteria and meaningful exclusions.
   If a new port is needed, state the concrete external/authority/testing
   boundary that existing ports cannot represent. Before detailed code changes,
   review the full product architecture
   at the depth the slice warrants: end-to-end data and authority flow, ownership,
   storage, failure recovery, compatibility and the cost of the current structure.
   Record the structural decision and the simpler alternatives considered.
   For a cross-repository capability claim, pin the other repository's branch
   and commit, verify public `main` separately from local or unmerged work, and
   name which revision actually supplies the command or contract.
2. **Lock each observable contract.** Before refactoring, mark the affected stored
   canonical bytes/digests, machine and human outputs, domain state/reason,
   invocation mode and effects, command status, process exit, resource lifetime,
   authority, historical readers, and CLI/MCP consumers as `preserve`,
   `intentional_change`, or `not_applicable` with a reason.
   One slice may preserve stored evidence while intentionally changing a derived
   view. Run meaningful regressions on the original implementation and keep a
   before/after record. Use an oracle obtained outside the changed path for a
   preservation claim: pre-change bytes/digests, an earlier installed package, or
   a separately fixed expected result. Generating and checking a value with the
   same changed code proves internal consistency, not preservation. For an
   intentional change, fix the expected result from the owning product contract
   or a reproduced user task before editing, then check red-to-green behavior
   through the supported entry point.
3. **Implement and verify.** Make the smallest coherent change; reuse the owner above.
   Start with targeted tests, then run the gate selected by Local CI/preflight.
4. **Refactor from architecture to detail.** Use the system-level review to decide
   whether ownership or boundaries need repair, then simplify the affected code:
   remove observed duplication, unnecessary branches and inconsistent contracts
   while behavior is locked. Review the detailed diff separately from the
   architecture decision. Every code slice receives an explicit simplification
   audit for dead paths, duplicated decisions, excess layers, naming, error and
   I/O consistency, and maintenance cost; known unnecessary code blocks completion.
   Do not force a wholesale rewrite or ceremonial edit when the reviewed structure
   is already the simpler option; record that conclusion and its evidence.
   Reverify changed code.
5. **Review the result.** Assess code, architecture, documentation and actual output
   against EP1–EP9. Name the semantic owner and callers, the reused path, the reason
   for any new port, and the real-entry-point negative-path evidence. A different
   validation lens must complement the main checks. A different reviewer and an
   independent verification oracle answer different questions; record the review of
   every change, and the oracle where the claim needs it. Test a claimed next
   user/agent action at a supported entry point rather than inferring it from a
   passing suite.
6. **Checkpoint and re-plan.** Commit only the verified unchanged slice. Record
   commands, results, skips, artifact/source references, remaining gaps and the next
   highest-value bounded task. For architecture work, put `Source:` (the planned item
   or a newly discovered issue), `Track:` (A accuracy, B structure, C evolution,
   D verification/evidence), and `Friction:` (the actual files read and modules
   changed, or `not_measured`) in the commit message trailers as well as the PR
   description. A mutable PR description is not the durable provenance record;
   these labels are not evidence that implementation, deployment, or user benefit
   is complete. One checkpoint does not complete an open-ended goal.

Every pull request gets one independent review from a person or agent that did not
write the change. The review goes deeper when a change affects conclusions, statistics
or grading rules; formats exchanged with eosa; security, secrets, deletion or recovery;
or a release or the public snapshot. The reviewer then writes the expected answer before
reading the code and checks it another way.
Do not label author self-checks independent approval. If required independent
review is unavailable, keep the gap visible, do not claim that requirement passed, and
do not merge.

Tests should expose a real failure or protect a material contract; avoid tests
that merely restate an implementation. A refactor must not weaken the expected
behavior to make tests pass. Skipped, stale, interrupted or failed checks are not
passes. Changes after verification require the appropriate fresh verification.

Select failure witnesses from the contract, not a fixed checklist. Always retain
a normal-path witness; use malformed, missing, corrupt, replay, interruption,
recovery, concurrency, cancellation, resource exhaustion and cleanup witnesses
where the affected boundary makes them relevant, and state why important ones do
not apply. In particular, a file/receipt check does not establish process or
resource effects, and an import graph does not establish correct user guidance.
Prefer deleting duplicated decisions and dead paths, but do not use deletion
counts or a fixed number of refactor sessions as a quality target. If no observed
failure or measured maintenance cost justifies a code change, record a no-code
decision and move to the next product-relevant bottleneck.

## Quality assessment and exceptions

Use an evidence table, not a single numeric score:

| Dimension | Useful evidence |
| --- | --- |
| Purpose-fit usability | A reproducible first-task flow, actual output, documented prerequisites and next action; separate maintainer trials from independent user studies |
| Correctness and evidence | Contract and negative/recovery tests; fixed comparison inputs; explicit missingness and provenance limitations |
| Architecture and maintainability | Boundary checks, diff/owner review, removal of demonstrated duplication, rationale for exceptions |
| Operation and reproducibility | Exact runtime/commit/input/command, bounded execution, recovery/restore checks and reusable artifacts |
| Compatibility and privacy | Versioned behavior, old-byte preservation, package checks and absence of unintended private data |
| Competitive value | Comparable workloads, pinned tool versions, declared environment and metrics; documentation alone is insufficient |

For each material claim record **verified within scope**, **failed**, **unmeasured**
or **not applicable with a reason**. A failed invariant blocks the slice; an average
score cannot hide it. Passing software checks does not turn adoption or competitive
advantage from unmeasured into verified. Test count and lines removed are context,
not quality outcomes on their own.

An exception needs a short review-visible record: scope, reason, alternatives,
invariants retained, tests, accountable owner/reviewer and revisit condition.
It cannot waive truthful evidence, user authority or original-record preservation.
A language-specific toolchain or a genuinely different contract is not itself an
exception. Do not introduce a new policy or implementation merely to bypass a
failed existing one.

## Alignment with eosa

Treat eosa as an optional first-party reference consumer, not a Git
submodule or a required Goppi runtime/package dependency. First-party means the
integration contract, examples and cross-repository conformance are maintained
deliberately; it does not give eosa authority over Goppi's execution facts,
scoring, adoption or release. Goppi exports a consumer-neutral, versioned evidence
contract, and eosa reads it through its own adapter and release cycle.
An installed eosa may be offered as a next action, but Goppi's basic flow
must work without cloning, configuring or installing that repository.
Keep a pinned public exchange fixture and an installed-command compatibility
check in both repositories for every supported handoff. A label of first-party
support requires those checks and an owner for breakage; matching schema names or
two passing unit tests alone do not establish semantic compatibility.

The reviewed eosa guidance already emphasizes the person's intended result,
structured evidence, explicit unknowns, pure/effectful boundaries, fresh preflight
and controlled dependency/version changes. Goppi adopts those shared
meanings here and makes implementation consistency explicit through EP5.

Each repository retains its own contract vocabulary and toolchain. eosa's
Python/uv/import boundaries are not Goppi's TypeScript/Zod/native execution gates.
Do not unify their schemas, error states or approval workflows by renaming fields.
Goppi keeps its stronger existing dependency restrictions and adds a scheduled CI job
only when a task requires it.
Version bumps and external publication need explicit release authority; a successful
slice is not that authority.

