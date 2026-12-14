# Operator answer exchange profiles

Goppi has two separate private five-file answer exchange profiles. Historical operator-answer records use
`goppi evalset export-assessment` and a singular `schema.json`. New terminal
[reviewed one-case assessments](OPERATOR_ANSWER_ASSESSMENT.md) use `goppi assessment export` and
plural `schemas.json`. Each has its own manifest and verifier; do not mix their members or commands.
eosa's `evidence_result.v1` supplies a descriptive common vocabulary and grants no read,
acceptance, gate, merge, payment or deployment decision.

## Historical operator-answer profile v1

The common contract uses eosa's
[`contracts/evidence_result.v1.schema.json`](https://github.com/ntts9990/eosa/blob/36f6ace6d9cf2c2a278feb0cf56b26fb42c90b6a/contracts/evidence_result.v1.schema.json)
at commit `36f6ace6d9cf2c2a278feb0cf56b26fb42c90b6a`, with identifier
`urn:eosa:contract:evidence_result.v1` and raw SHA-256
`871b3967641728aae20974368e382fb1b571b1432b873e704ad1aae52e645245`. The
[schema fixture](https://github.com/ntts9990/goppi/blob/main/fixtures/conformance/operator-answer-exchange/ume1-schema.json)
preserves those exact bytes. Biome excludes the five immutable conformance members because
reformatting changes their raw hashes and breaks the closure. The profile tests guard each
byte sequence. The snapshot input and README use ordinary formatting.

The separate eosa count and coordinate invariant helper was added at commit
[`3db31dd60d33422f323a8f19a4a74deff85db573`](https://github.com/ntts9990/eosa/commit/3db31dd60d33422f323a8f19a4a74deff85db573),
with file SHA-256 `d8ad3ff1077d8f4954d46d0bf8c345771a63ccbb4bd950ac6bcb982495683bdb`.
[Third-party notices](../THIRD_PARTY_NOTICES.md) record the source and license attribution.
Goppi owns this profile and eosa owns the common contract. The 2026-12-08 pin change
preceded the first release of the exchange commands. Verification refuses exchanges made
with the earlier `urn:underwrite:contract:evidence_result.v1` pin from commit
`048daf268b63ba67c8c0ad54e3c29c01b14b11fe`. Export them again from the stored assessment.

The installed runtime copy at `resources/operator-answer-exchange/evidence_result.v1.schema.json`
has the same pinned bytes. The source and installed resource tests and the runtime hash
assertion enforce the pin. That file is excluded from Biome formatting.

`0.0.3` is the first specification for which forward compatibility is maintained (maintainer
decision (2026-12-14)); compatibility with and migration from earlier specifications and records
are outside the compatibility guarantee. Use matching Goppi and eosa `0.0.3` versions for
companion inspection. eosa `0.0.3` changes input format identifiers, four digest domain tags
(`eosa.measurement_semantics.v1`, `eosa.expected_case_inventory.v1`, `eosa.declared_claims.v3`
and `eosa.regression_case.v1`), the canonical JSON identifier `eosa-canonical-json/v1`, and the
receipt predicate URI `urn:eosa:contract:receipt.v1`. Regenerate inputs and seals needed under
`0.0.3` from source evidence. For a companion release pair, verify the Goppi candidate's
five-file exchange and check that the matching eosa version accepts its pinned common-result
member. That schema pin identifies the resource used by the Goppi exchange profiles.

### Source and authority boundary

Only a **locally authenticated terminal** operator-answer assessment qualifies: `complete`, `blocked_controls` or `partial_operational`. `activity_unknown` is not reconstructed or exported as a terminal result. The read-only operator-answer service loads the existing integrity key without creating one, validates the stored intent/rows/result/release/completion, then gives the pure profile owner the verified terminal public view, approved draft digest and subject case IDs in authenticated intent order. The public inspect output cannot serve as that input: it lacks the approved digest and carries submission fingerprints. An exported common result does not authenticate the named external agent, the controls' expected labels, verifier correctness or any external verifier network/model activity.

The profile's `assessment.json` schema is `goppi.operator_answer_exchange_assessment.v1`. It retains approved draft identity, terminal status, producer **claim**, all five control counters, exact subject counts and ordered `{case_id,disposition,reason_code}` rows. It drops every submission fingerprint and excludes raw answers, verifier material/path, process/request/receipt data, plain short-answer hashes, local absolute paths and integrity keys. Case IDs and producer labels can still be sensitive, so export is explicit and private by default (directory mode `0700`, files mode `0600`). The conformance fixture is synthetic and does not claim to be a locally authenticated production assessment.

### Export and verify

After an assessment reaches a terminal state, choose a new absolute output directory outside the source project:

```sh
goppi evalset export-assessment --assessment <safe-id> --output /absolute/new-answer-exchange --human
goppi evalset verify-assessment-exchange --input /absolute/new-answer-exchange --human
```

Export rechecks the local authenticated record and its approved subject order before creating the output directory. It writes the manifest last and refuses to replace an existing directory. If publication stops midway, the directory contains an incomplete prefix; verification refuses it. Choose a fresh output path after reviewing the failure. No verifier or model runs during export or verification.

Portable verification checks exact file inventory, stable bounded reads, member hashes and the Goppi profile closure. It does **not** have the local integrity key or independently authenticate source execution, controls, labels or the claimed producer. A self-consistent forged bundle can pass. The result reports `authenticity:"content_digest_only"`, `source_local_authentication_independently_reverified:false` and whether the observed file modes match private defaults. Human review remains required before using it for a decision.

### Descriptive mapping

One item is emitted per approved explore subject in exact order, with zero-based `{kind:"case",index}` coordinates. Controls remain qualification evidence in `assessment.json`, not population items. `population.unit` is `case`; both `planned_count` and `observed_count` equal the subject-row count, including rows with missing or errored outcomes. Every item uses unbound metric index 0, `origin:"source_claim"`, `permitted_effect:"descriptive"`, null method/policy, and applicable status. `verification` is empty because a portable reader cannot independently repeat Goppi's keyed local authentication from these files.

| Source disposition | UME-1 availability | Value | Reason / next action |
| --- | --- | --- | --- |
| `verifier_binary_true` | `observed` | `true` | null / `none` |
| `verifier_binary_false` | `observed` | `false` | null / `none` |
| `verifier_unknown` | `abstained` | null | `SOURCE_ABSTAINED` / `inspect_source` |
| `verifier_indeterminate` | `abstained` | null | `SOURCE_ABSTAINED` / `inspect_source` |
| `operational_failure` | `error` | null | `SOURCE_ERROR` / `inspect_source` |
| `not_provided` | `missing` | null | `SOURCE_MISSING` / `inspect_source` |
| `not_started` | `missing` | null | `SOURCE_MISSING` / `inspect_source` |

The coarser UME category never replaces the exact source disposition and reason in `assessment.json`. False is an observed false, not missing; an explicit omission and an unstarted case both map to missing but remain distinguishable in the source. `processing.state:"analyzed"` says terminal source bytes were parsed, not that the task succeeded. Blocked controls and partial operation are valid terminal **source** states. The profile does not invent a universal score or treat a task-specific verifier as a calibrated judge.

### Five-file closure

The fixed order is `assessment.json`, `evidence-result.json`, `schema.json`, `ume1-schema.json`, then `manifest.json` **last**. `evidence-result.json` uses `schema:"evidence_result.v1"`, format `goppi.operator_answer_assessment`, version `v1`, and `source.identity:{kind:"single_file",raw_hash:<exact assessment.json SHA-256>}`. The manifest claims raw SHA-256 and byte length of the **first four files only**; it never lists itself. Its `content_digest` is domain-separated over the canonical manifest payload without that digest. This topology avoids a result↔manifest hash cycle. `schema.json` contains the strict Goppi source/manifest schemas, exact file roles/order and the pinned schema source project, commit, hash, license and NOTICE attribution.

The pure [profile owner](https://github.com/ntts9990/goppi/blob/main/src/application/offline-assessment/exchange-profile.ts) constructs all five bytes from a terminal snapshot and validates their closure, including the exact seven-way projection, item count, unique ordered coordinates and manifest member claims. The exporter obtains an authenticated snapshot and publishes those bytes with private no-replace primitives; the portable verifier reuses the same closure check after bounded reads. The synthetic [conformance fixture](https://github.com/ntts9990/goppi/blob/main/fixtures/conformance/operator-answer-exchange/README.md) exercises the profile without claiming production agent activity. Bundle self-consistency and a hash do not prove the producer's identity, source truth or human approval.

The generated `schema.json` provides structural JSON Schemas. JSON Schema alone does not express the source disposition–reason pairing or every cross-file and terminal-status invariant. Consumers must run the profile closure validator as well; passing a standalone structural schema is insufficient.

## Reviewed insurance claim shadow exchange

The reviewed profile accepts only an authenticated terminal
`goppi.reviewed_answer_assessment.v1` record. Its fixed member order is
`assessment.json`, `evidence-result.json`, `schemas.json`, `ume1-schema.json`, then
`manifest.json` last. `assessment.json` uses
`goppi.reviewed_answer_exchange_assessment.v1`; the manifest is
`goppi.reviewed_answer_exchange_manifest.v1`. `schemas.json` has fixed bytes for this profile
version (SHA-256 `a6f422bec4e84e004972d870c69508e0db0e74f9418f32d87e9b918955a4ac74`).
Verification compares that digest and never regenerates the schemas, so a later JSON Schema
generator change cannot invalidate an exchange already written. It reads exactly those five
regular files: a directory that also holds the salt file, or any other entry, is
`REVIEWED_ANSWER_VERIFY_INPUT_INVALID`. An exchange in the superseded G0 shape, which recorded the
answer's plain SHA-256 and length, is `REVIEWED_ANSWER_VERIFY_EXCHANGE_INVALID`, as is any changed
member byte. An exchange written with the superseded common schema pin described above is also
`REVIEWED_ANSWER_VERIFY_EXCHANGE_INVALID`; export it again from the stored assessment.

### Source commitment

The exchange carries neither the retained answer nor its plain digest or length: a plain SHA-256
or an exact length lets any reader confirm a guessed short or templated answer.
`assessment.json.source` records `commitment_profile: "salted_length_prefixed_sha256_v1"` and
`source_commitment`. The commitment is the SHA-256 of three length-prefixed parts, written
`sha256:<lowercase hex>`: the UTF-8 domain `goppi:reviewed-answer-source-commitment:v1`, the 32
salt bytes and the exact answer bytes, each part framed as its decimal byte length, a colon and
the bytes. Export draws a new 32-byte salt from a cryptographically secure random generator for
every export, above the 128-bit minimum that
[RFC 9901 §9.3](https://www.rfc-editor.org/rfc/rfc9901.html#section-9.3) recommends so that
enumerating likely values cannot find a salted digest's preimage.

`--source-salt-output` names a second new directory, outside the source project and different
from `--output`. Export checks both destinations, writes the salt first as `source-salt.json`
(mode `0600` in a `0700` directory), then writes the exchange. The salt file is canonical JSON
followed by a newline:

```json
{"salt":"<base64 of the 32 salt bytes>","schema":"goppi.reviewed_answer_exchange_source_salt.v1","source_commitment":"sha256:<the exchange's commitment>"}
```

The salt is never an exchange member and the manifest never lists it. It is as sensitive as the
answer: the salt file repeats the exchange's commitment, so the salt directory alone, or with the
exchange, lets anyone test guesses about a short or templated answer. Never send it with the
exchange. Keep it with the retained answer and give the two only to a reader authorized to see the
answer; checking the answer against the exchange needs both. Export checks that both destinations
are fresh and writable before it writes either, and withdraws a new salt directory that turns out
to be the exchange path under another spelling. If export still fails after it created the salt
directory, the salt directory remains, as can exchange members without their manifest after an
interruption; preserve them and choose fresh paths for both.

`goppi assessment verify-exchange --input <exchange>` checks the five-member content closure. With
both `--source <retained answer>` and `--source-salt <salt directory>` it also recomputes the
commitment. Either option alone is refused as `REVIEWED_ANSWER_VERIFY_SOURCE_PAIR_INCOMPLETE`
rather than reported as an unchecked success. A salt directory from another export is
`REVIEWED_ANSWER_VERIFY_SOURCE_SALT_MISMATCH`; a different answer, including a single changed byte
at the same length, is `REVIEWED_ANSWER_VERIFY_SOURCE_MISMATCH`. The retained answer is identified
by its bytes alone: any one regular file that stays unchanged while it is read is accepted,
whatever its mode, owner or encoding. `privacy_status` reports the exchange's private defaults and
`source_salt_privacy_status` the salt directory's; a salt readable by others is reported, not
refused. Neither mode repeats local key authentication or confirms the insurance recommendation.

### What an exchange still discloses

`assessment.json` copies the assessment ID as written, so choose an ID that does not name a
person, a claim or a policy. Terminal status, control counts and the case disposition are part of
the exchange by design. Anyone can build a self-consistent exchange: verification reports
`authenticity: "content_digest_only"`, so compare the manifest digest with the one the exporter
reported, through a channel you trust, before relying on it.

### Example

This is an adopter-owned synthetic recommendation packet for a shadow pilot. It is not a Goppi schema, contains no real claimant data, and grants no payment, denial, approval or operational authority. Save these exact UTF-8 bytes at `claims/synthetic-claim-packet.json` in the initialized project:

```json
{
  "schema": "example.insurance_claim_shadow_packet.v1",
  "family": "insurance_claim_review",
  "stage": "shadow_pilot",
  "source_claims": [
    {
      "source": "synthetic_policy_terms",
      "claim": "loss type may be covered",
      "status": "adopter_declared"
    }
  ],
  "authority_events": [
    {
      "event": "recommendation_authored",
      "authority": "shadow_review_only",
      "actor_role": "synthetic_claims_analyst"
    }
  ],
  "missing_evidence": [
    {
      "item": "loss_date_support",
      "status": "missing"
    }
  ],
  "next_actions": [
    {
      "action": "request_loss_date_support",
      "owner_role": "claims_reviewer",
      "authority": "adopter_workflow_only"
    }
  ]
}
```

The following sequence keeps the human declaration edit outside the agent transcript. Replace the example instruction, private material, verifier and controls with separately reviewed synthetic files. Both absolute export paths must be new and outside the source project.

```sh
chmod 600 claims/synthetic-claim-packet.json
goppi assessment author \
  --assessment shadow-pilot-001 \
  --instruction cases/instruction.txt \
  --private-material cases/private-material.txt \
  --verifier cases/verifier.cjs \
  --control-pass cases/known-correct.txt \
  --control-fail cases/known-incorrect.txt \
  --answer claims/synthetic-claim-packet.json \
  --family insurance_claim_review \
  --source-kind synthetic \
  --source-reference synthetic/shadow-pilot-001 \
  --human
goppi assessment review-material \
  --assessment shadow-pilot-001 --include-private --human
# Review and complete the returned declaration template out of band.
goppi assessment review \
  --assessment shadow-pilot-001 \
  --declaration .goppi/authoring/offline-assessment-declaration-shadow-pilot-001.json \
  --human
goppi assessment execute --assessment shadow-pilot-001 --human
goppi assessment show --assessment shadow-pilot-001 --human
goppi assessment export \
  --assessment shadow-pilot-001 \
  --output /absolute/new-shadow-pilot-exchange \
  --source-salt-output /absolute/new-shadow-pilot-salt \
  --human
goppi assessment verify-exchange \
  --input /absolute/new-shadow-pilot-exchange --human
goppi assessment verify-exchange \
  --input /absolute/new-shadow-pilot-exchange \
  --source /absolute/project/claims/synthetic-claim-packet.json \
  --source-salt /absolute/new-shadow-pilot-salt \
  --human
```

Optional eosa inspection uses a separately installed CLI. For the released Goppi `0.0.2`,
use eosa `0.0.2`. For Goppi `0.0.3`, verify the matching eosa `0.0.3` release pair. Before using
this step, confirm the installed CLI advertises `inspect-result --view actions` and accepts
the pinned `evidence_result.v1` schema. The command reads only the common-result member.
Goppi verifies the five-file closure separately.

```sh
eosa inspect-result --help
eosa inspect-result \
  /absolute/new-shadow-pilot-exchange/evidence-result.json \
  --view actions --json
```

The packet's `next_actions` is the adopter's insurance-domain recommendation; Goppi's `next_action` is evidence-workflow guidance; the eosa UME item's `next_action` is a structural completeness hint (`none` or `inspect_source`). None authorizes a real claim action. UME `applicability:"applicable"` means the assessment item applies to its case coordinate, not that an insurance policy applies or covers the loss.

Export accepts only a locally authenticated terminal reviewed assessment (`complete`, `blocked_controls`, or `partial_operational`). Its four case-review scopes come from the authenticated case inventory review, so an answer whose review reused an earlier case review exports as well. An assessment that is missing, awaiting review, ready but not executed or with unknown activity keeps that code and its next action, and a historical operator-answer assessment is `ASSESSMENT_EXPORT_UNSUPPORTED`, pointing to `goppi evalset export-assessment`. Neither portable check authenticates the original Goppi project key, proves the producer or verifier was correct, or measures claim accuracy, payout effect or ROI. If the retained packet is not separately read under the adopter's authority, policy source, business authority, missing evidence and domain next action remain unavailable in any combined view.
