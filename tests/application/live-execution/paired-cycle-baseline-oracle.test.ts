import { createHash, createHmac } from "node:crypto"
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, describe, expect, it, vi } from "vitest"

import {
  sealBaselinePreparation,
  sealBaselineResult,
} from "../../../src/application/baseline-discovery/contracts.js"
import {
  loadAuthenticatedBaselineFailureProjection,
  selectRecordedBaselineFailureCases,
} from "../../../src/application/baseline-discovery/projection.js"
import { loadAuthenticatedBaselineDiscoveryControlSource } from "../../../src/application/baseline-discovery/service.js"
import { baselineFailureSource } from "../../../src/application/live-execution/baseline-failure-source-binding.js"
import { createLocalCommandPort } from "../../../src/application/live-execution/command.js"
import { authorPairedPlanDraft } from "../../../src/application/live-execution/paired-plan-authoring.js"
import { authorProposalDraft } from "../../../src/application/live-execution/proposal-authoring.js"
import { importLocalProposal } from "../../../src/application/live-execution/proposal-import.js"
import { VerifierEvidenceBundleSchema } from "../../../src/binding/types.js"
import { calculateVerifierEvidenceDigest } from "../../../src/binding/verifier-evidence-digest.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"

// Captured once from the base commit; see tests/fixtures/paired-cycle-baseline/README.md.
const FIXTURE = fileURLToPath(new URL("../../fixtures/paired-cycle-baseline/", import.meta.url))
const SOURCE_ROOT = fileURLToPath(new URL("../../../src/", import.meta.url))
const RUN = "pi-baseline"
const CASE = "aa-case-001"
const PROPOSAL = "reviewed-proposal"
const SPEC_PATH = ".goppi/authoring/reviewed-proposal-v2.json"
const CONTROL = `.goppi/baseline-discoveries/${RUN}`
const FIXTURE_KEY = Buffer.from("11".repeat(32), "hex")
const roots = new Set<string>()

afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("paired-cycle baseline reads over the captured Pi 1.8.0 fixture", () => {
  it("projects, selects and authors the same bytes in two project roots", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-01T00:00:00.000Z") })
    const first = await observeReads(await materialize())
    const second = await observeReads(await materialize())

    expect(second).toEqual(first)
    // plan.worksheet_sha256 is not the captured value. A new worksheet names
    // goppi.local_native_cycle_plan_authoring.v2, which seals the per-case arm order. That name is
    // the only difference: with v1 in its place, the digest is the captured
    // sha256:c1ff1f40bf1674a93d90b696b8f80d09875187371755a78e6121bc8946f2a443.
    expect(first).toMatchInlineSnapshot(`
      {
        "changed_files": [
          ".goppi/.gitignore",
          ".goppi/authoring/native-plan-b7fae354f9283fa9f3ead815215b88286844f8134df9b1ae2cf5ebc8f300b72d.json",
          ".goppi/authoring/proposal-draft-8afb5caa88368b9d4489d8269bdad0cf0f0be89a86a1efb30389b9bce746bf77.json",
        ],
        "control_digests": {
          "plan": "sha256:5c215461588643af4ea1233622eeb3201e778cbd4a11defb3cc4a6f59b77c595",
          "preparation": "sha256:5248da874f24f81f7f6b25fda28e734444e7e44a607bf0b4a61c488fec79b1a3",
          "result": "sha256:3dfde6c9f84ee706b569fdcd5b1bbec7b207a808c5c73ab8ccb57cd60a1c8150",
        },
        "draft": {
          "draft_sha256": "sha256:f0d27905af58d66f0d385f944212cbc6bcc5791e8711b47280199c75c00fc1f7",
          "outcome": {
            "code": "COMMAND_COMPLETED",
            "data": {
              "action": "proposal_draft",
              "case_id": "aa-case-001",
              "draft_status": "created",
              "import_readiness": "not_checked",
              "next_command": "goppi propose import --spec '.goppi/authoring/proposal-draft-8afb5caa88368b9d4489d8269bdad0cf0f0be89a86a1efb30389b9bce746bf77.json' --human",
              "output_path": ".goppi/authoring/proposal-draft-8afb5caa88368b9d4489d8269bdad0cf0f0be89a86a1efb30389b9bce746bf77.json",
              "proposal_id": "proposal-draft-8afb5caa88368b9d4489d8269bdad0cf0f0be89a86a1efb30389b9bce746bf77",
              "review_fields": [
                "failure_summary.evidence_strength",
                "failure_summary.failure_code",
                "failure_summary.hypothesis",
                "target.component",
                "target.path",
                "target.evolve_block.id",
                "target.evolve_block.start_marker",
                "target.evolve_block.end_marker",
                "target.replacement",
                "prediction.benefit",
                "prediction.regressions",
                "rollout_budget.max_runs",
                "rollout_budget.max_cost_usd",
                "provider.configuration_label",
              ],
              "run": "pi-baseline",
              "schema": "goppi.proposal_draft_result.v1",
              "source_result_digest": "sha256:3dfde6c9f84ee706b569fdcd5b1bbec7b207a808c5c73ab8ccb57cd60a1c8150",
              "summary_id": "baseline-failure-8afb5caa88368b9d4489d8269bdad0cf0f0be89a86a1efb30389b9bce746bf77",
            },
            "exit_code": 0,
            "status": "success",
          },
        },
        "draft_again": {
          "code": "COMMAND_COMPLETED",
          "data": {
            "action": "proposal_draft",
            "case_id": "aa-case-001",
            "draft_status": "existing_preserved",
            "import_readiness": "not_checked",
            "next_command": "goppi propose import --spec '.goppi/authoring/proposal-draft-8afb5caa88368b9d4489d8269bdad0cf0f0be89a86a1efb30389b9bce746bf77.json' --human",
            "output_path": ".goppi/authoring/proposal-draft-8afb5caa88368b9d4489d8269bdad0cf0f0be89a86a1efb30389b9bce746bf77.json",
            "proposal_id": "proposal-draft-8afb5caa88368b9d4489d8269bdad0cf0f0be89a86a1efb30389b9bce746bf77",
            "review_fields": [
              "failure_summary.evidence_strength",
              "failure_summary.failure_code",
              "failure_summary.hypothesis",
              "target.component",
              "target.path",
              "target.evolve_block.id",
              "target.evolve_block.start_marker",
              "target.evolve_block.end_marker",
              "target.replacement",
              "prediction.benefit",
              "prediction.regressions",
              "rollout_budget.max_runs",
              "rollout_budget.max_cost_usd",
              "provider.configuration_label",
            ],
            "run": "pi-baseline",
            "schema": "goppi.proposal_draft_result.v1",
            "source_result_digest": "sha256:3dfde6c9f84ee706b569fdcd5b1bbec7b207a808c5c73ab8ccb57cd60a1c8150",
            "summary_id": "baseline-failure-8afb5caa88368b9d4489d8269bdad0cf0f0be89a86a1efb30389b9bce746bf77",
          },
          "exit_code": 0,
          "status": "success",
        },
        "draft_selected": {
          "code": "COMMAND_COMPLETED",
          "data": {
            "action": "proposal_draft",
            "case_id": "aa-case-001",
            "draft_status": "existing_preserved",
            "import_readiness": "not_checked",
            "next_command": "goppi propose import --spec '.goppi/authoring/proposal-draft-8afb5caa88368b9d4489d8269bdad0cf0f0be89a86a1efb30389b9bce746bf77.json' --human",
            "output_path": ".goppi/authoring/proposal-draft-8afb5caa88368b9d4489d8269bdad0cf0f0be89a86a1efb30389b9bce746bf77.json",
            "proposal_id": "proposal-draft-8afb5caa88368b9d4489d8269bdad0cf0f0be89a86a1efb30389b9bce746bf77",
            "review_fields": [
              "failure_summary.evidence_strength",
              "failure_summary.failure_code",
              "failure_summary.hypothesis",
              "target.component",
              "target.path",
              "target.evolve_block.id",
              "target.evolve_block.start_marker",
              "target.evolve_block.end_marker",
              "target.replacement",
              "prediction.benefit",
              "prediction.regressions",
              "rollout_budget.max_runs",
              "rollout_budget.max_cost_usd",
              "provider.configuration_label",
            ],
            "run": "pi-baseline",
            "schema": "goppi.proposal_draft_result.v1",
            "source_result_digest": "sha256:3dfde6c9f84ee706b569fdcd5b1bbec7b207a808c5c73ab8ccb57cd60a1c8150",
            "summary_id": "baseline-failure-8afb5caa88368b9d4489d8269bdad0cf0f0be89a86a1efb30389b9bce746bf77",
          },
          "exit_code": 0,
          "status": "success",
        },
        "import": {
          "evidence_refs": [
            {
              "digest": "sha256:c35ea3837ad8d7f50856cf388ade4edd0fe925427cb1b85e03433904095fc975",
              "kind": "evidence",
            },
          ],
          "outcome": {
            "code": "COMMAND_COMPLETED",
            "data": {
              "action": "proposal_import",
              "alias": "reviewed-proposal",
              "authority": {
                "apply_authorized": false,
                "human_review": "required",
                "merge_authorized": false,
              },
              "manifest_digest": "sha256:6d5dfb318e06912806e1de6f776f7f1892fb1925b6d8fe11d5ef2ceec3e37133",
              "next_command": "goppi config plan draft --proposal sha256:353e3da3a6372fb2e41f9e37f97d5199fc2b27f4e1a08bba6f1622f8b4756065 --run 'pi-baseline' --case 'aa-case-001' --repeats REVIEWED_REPEAT_COUNT --human",
              "proposal_digest": "sha256:353e3da3a6372fb2e41f9e37f97d5199fc2b27f4e1a08bba6f1622f8b4756065",
              "schema": "goppi.local_command_output.v1",
            },
            "exit_code": 0,
            "status": "success",
          },
          "root_cause_evidence_refs": [
            "sha256:c35ea3837ad8d7f50856cf388ade4edd0fe925427cb1b85e03433904095fc975",
          ],
        },
        "plan": {
          "outcome": {
            "code": "COMMAND_COMPLETED",
            "data": {
              "action": "native_plan_draft",
              "analysis_method": "paired_binary_score_v1",
              "case_id": "aa-case-001",
              "credentials_read": false,
              "draft_status": "created",
              "execution_started": false,
              "interval_method": "tango_score_interval",
              "model_contacted": false,
              "next_action": "Use this v2 worksheet only for a self-improvement gate. After completing and reviewing measurement_policy and gate_policy, seal: goppi config plan seal --spec '.goppi/authoring/native-plan-b7fae354f9283fa9f3ead815215b88286844f8134df9b1ae2cf5ebc8f300b72d.json' --for-self-improvement-gate --human",
              "next_command": "goppi config plan seal --spec '.goppi/authoring/native-plan-b7fae354f9283fa9f3ead815215b88286844f8134df9b1ae2cf5ebc8f300b72d.json' --for-self-improvement-gate --human",
              "output_path": ".goppi/authoring/native-plan-b7fae354f9283fa9f3ead815215b88286844f8134df9b1ae2cf5ebc8f300b72d.json",
              "plan_id": "paired-plan-b7fae354f9283fa9f3ead815215b88286844f8134df9b1ae2cf5ebc8f300b72d",
              "plan_sealed": false,
              "proposal_digest": "sha256:353e3da3a6372fb2e41f9e37f97d5199fc2b27f4e1a08bba6f1622f8b4756065",
              "repeats": 2,
              "review_fields": [
                "measurement_policy",
                "gate_policy",
              ],
              "schema": "goppi.paired_plan_draft_result.v1",
              "source_result_digest": "sha256:3dfde6c9f84ee706b569fdcd5b1bbec7b207a808c5c73ab8ccb57cd60a1c8150",
            },
            "exit_code": 0,
            "status": "success",
          },
          "worksheet_sha256": "sha256:34996f281f64ca1da21d1d11eae848c96c3bb7231b2b84b89af11f01d7fdd07c",
        },
        "plan_again": {
          "code": "COMMAND_COMPLETED",
          "data": {
            "action": "native_plan_draft",
            "analysis_method": "paired_binary_score_v1",
            "case_id": "aa-case-001",
            "credentials_read": false,
            "draft_status": "existing_preserved",
            "execution_started": false,
            "interval_method": "tango_score_interval",
            "model_contacted": false,
            "next_action": "Use this v2 worksheet only for a self-improvement gate. After completing and reviewing measurement_policy and gate_policy, seal: goppi config plan seal --spec '.goppi/authoring/native-plan-b7fae354f9283fa9f3ead815215b88286844f8134df9b1ae2cf5ebc8f300b72d.json' --for-self-improvement-gate --human",
            "next_command": "goppi config plan seal --spec '.goppi/authoring/native-plan-b7fae354f9283fa9f3ead815215b88286844f8134df9b1ae2cf5ebc8f300b72d.json' --for-self-improvement-gate --human",
            "output_path": ".goppi/authoring/native-plan-b7fae354f9283fa9f3ead815215b88286844f8134df9b1ae2cf5ebc8f300b72d.json",
            "plan_id": "paired-plan-b7fae354f9283fa9f3ead815215b88286844f8134df9b1ae2cf5ebc8f300b72d",
            "plan_sealed": false,
            "proposal_digest": "sha256:353e3da3a6372fb2e41f9e37f97d5199fc2b27f4e1a08bba6f1622f8b4756065",
            "repeats": 2,
            "review_fields": [
              "measurement_policy",
              "gate_policy",
            ],
            "schema": "goppi.paired_plan_draft_result.v1",
            "source_result_digest": "sha256:3dfde6c9f84ee706b569fdcd5b1bbec7b207a808c5c73ab8ccb57cd60a1c8150",
          },
          "exit_code": 0,
          "status": "success",
        },
        "projection": {
          "canonical": "{"assignment_digest":"sha256:63caf5eadb5175cfb7d1ad785d8cf258683097688a6b2582dabcd07053c8328e","case_id":"aa-case-001","evalset_digest":"sha256:4d8a21273056bcc94d929526594d4f137492b5d27d8eb772e0bcf19ba9c6b9fc","harness_manifest":{"memory":"sha256:2bc7316bf11cf1c22ebaae43f56418a02b137d30893333b1e8d4ef4a4535b9d7","middleware":"sha256:2bc7316bf11cf1c22ebaae43f56418a02b137d30893333b1e8d4ef4a4535b9d7","skills":"sha256:2bc7316bf11cf1c22ebaae43f56418a02b137d30893333b1e8d4ef4a4535b9d7","subagents":"sha256:2bc7316bf11cf1c22ebaae43f56418a02b137d30893333b1e8d4ef4a4535b9d7","system_prompt":"sha256:2bc7316bf11cf1c22ebaae43f56418a02b137d30893333b1e8d4ef4a4535b9d7","tool_descriptions":"sha256:2bc7316bf11cf1c22ebaae43f56418a02b137d30893333b1e8d4ef4a4535b9d7","tool_implementations":"sha256:1dd71da18c5af27d01475bf30fd0a17a3bf22ab447fa5e258aafc3672a7bbd62"},"harness_version":"sha256:c93e4ef5b872e6af78a150ebaeb2daca9def4d33c9fe964d3b7d635c5af5792f","observation_id":"sha256:80f0e7e2f78076824f31b2feb8af7b11ac8ebf243c7d215cd848d794fd2c9e0b","observation_manifest_digest":"sha256:84e70b1d1165c06d5fb9a87248d9494491df319674415924d757c5edf23f5a88","outcome":"binary_false","preparation_digest":"sha256:5248da874f24f81f7f6b25fda28e734444e7e44a607bf0b4a61c488fec79b1a3","receipt_artifact_digest":"sha256:8fe99bf8422603469513c7b13fe009eb090e341b60b440978a93e40d2a0fe7ec","run_id":"sha256:c397f296742ee3fcf412bde34955ae688be2b2071e9c7486ba8a01ac818a33b6","snapshot_source_digest":"sha256:c1a37bdbbb329c1988373df2d744d4a89b120c928e9b0225805711e9509fce55","source_result_digest":"sha256:3dfde6c9f84ee706b569fdcd5b1bbec7b207a808c5c73ab8ccb57cd60a1c8150","split_policy_digest":"sha256:384a2e70a22514213b88071c4d59eb6b4f17e6d34e2d3c6d5187a6337fd5e18c","verifier_digest":"sha256:c94f09853c9b246be2a57ac79fe9abe8a38d5210783711a51eed10a6d77b985e","verifier_id":"local-aa-verifier-v1","verifier_result_artifact_digest":"sha256:1e1b5db962347cec38cd8520865bce8153d093111038bd8444182a88987732be"}",
          "sha256": "sha256:5d74a1284b2e56632c4efb5fc1189c0a2ff600bcb1940256462447a41b90daee",
        },
        "selection": {
          "case_id": "aa-case-001",
          "kind": "one",
        },
      }
    `)
  }, 60_000)

  it("matches independently recomputed tags, evidence, draft and plan identities", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-01T00:00:00.000Z") })
    const root = await materialize()
    const records = {
      plan: await readJson(root, `${CONTROL}/plan.json`),
      preparation: await readJson(root, `${CONTROL}/preparation.json`),
      consumption: await readJson(root, `${CONTROL}/grant-consumption.json`),
      result: await readJson(root, `${CONTROL}/result.json`),
    }
    const domains = {
      plan: "baseline-discovery-plan-v2",
      preparation: "baseline-discovery-preparation-v2",
      consumption: "baseline-discovery-grant-consumption",
      result: "baseline-discovery-result-v2",
    } as const
    for (const [name, domain] of Object.entries(domains)) {
      const record = records[name as keyof typeof domains]
      const { authentication_tag: tag, ...authenticated } = record
      const { content_digest: digest, ...payload } = authenticated
      expect(digest, name).toBe(
        lengthPrefixedSha256([`goppi:local-aa-native-${domain}:v2`, canonical(payload)]),
      )
      expect(tag, name).toBe(
        `sha256:${createHmac("sha256", FIXTURE_KEY)
          .update(`goppi:local-aa-native-${domain}-auth:v2\0`)
          .update(canonical(authenticated))
          .digest("hex")}`,
      )
    }

    const preparation = records.preparation as unknown as PreparationRecord
    const result = records.result as unknown as ResultRecord
    const partition = (await readJson(
      root,
      `.goppi/evalset/approved/${preparation.approved.draft_digest.slice(7)}/partition-receipt.json`,
    )) as Readonly<{ split_policy_digest: string }>
    const evalset = (await readJson(
      root,
      `.goppi/evalset/approved/${preparation.approved.draft_digest.slice(7)}/evalset.json`,
    )) as Readonly<{ cases: readonly EvalsetCase[] }>
    const verifier = evalset.cases.find((item) => item.case_id === CASE)?.verifier
    const manifests = await Promise.all(
      result.observation_refs.map(async (reference) => ({
        reference,
        manifest: (await readJson(
          root,
          `.goppi/observations/private/baseline/${reference.observation_id.slice(7)}.json`,
        )) as unknown as ObservationManifest,
      })),
    )
    const selected = manifests.find(({ manifest }) => manifest.identity.case_id === CASE)
    if (verifier === undefined || selected === undefined) throw new Error("fixture case missing")
    const expectedProjection = {
      source_result_digest: result.content_digest,
      run_id: result.run_id,
      preparation_digest: preparation.content_digest,
      evalset_digest: preparation.approved.evalset_digest,
      split_policy_digest: partition.split_policy_digest,
      assignment_digest: preparation.approved.assignment_digest,
      harness_version: preparation.harness.harness_version,
      harness_manifest: preparation.harness.manifest,
      snapshot_source_digest: preparation.harness.reference.source_digest,
      case_id: CASE,
      verifier_id: verifier.verifier_id,
      verifier_digest: verifier.verifier_digest,
      observation_id: selected.reference.observation_id,
      observation_manifest_digest: selected.reference.manifest_digest,
      receipt_artifact_digest: selected.manifest.artifacts.receipt.content_digest,
      verifier_result_artifact_digest: selected.manifest.artifacts.verifier_result.content_digest,
      outcome: "binary_false",
    }
    expect(
      await loadAuthenticatedBaselineFailureProjection({
        projectRoot: root,
        alias: RUN,
        caseId: CASE,
      }),
    ).toEqual(expectedProjection)

    const evidence = lengthPrefixedSha256([
      "goppi:proposal-baseline-failure-evidence:v1",
      canonical(expectedProjection),
    ])
    const proposalReference = (await readJson(
      root,
      `.goppi/local-references/proposal/${PROPOSAL}.json`,
    )) as Readonly<{ digest: string }>
    const proposal = (await readJson(
      root,
      `.goppi/proposals/${proposalReference.digest.slice(7)}.json`,
    )) as Readonly<{
      manifest: Readonly<{
        evidence_refs: readonly unknown[]
        root_cause: Readonly<{ evidence_refs: readonly unknown[] }>
      }>
    }>
    expect(proposal.manifest.evidence_refs).toEqual([{ kind: "evidence", digest: evidence }])
    expect(proposal.manifest.root_cause.evidence_refs).toEqual([evidence])

    const draftHex = lengthPrefixedSha256([
      "goppi:proposal-authoring-draft:v1",
      result.content_digest,
      CASE,
      preparation.harness.harness_version,
      canonical(preparation.harness.manifest),
    ]).slice(7)
    const draft = await createLocalCommandPort({})(
      request(root, "propose", ["draft", "--run", RUN, "--case", CASE]),
    )
    expect(draft.data).toMatchObject({
      output_path: `.goppi/authoring/proposal-draft-${draftHex}.json`,
      proposal_id: `proposal-draft-${draftHex}`,
      summary_id: `baseline-failure-${draftHex}`,
    })

    const planHex = lengthPrefixedSha256([
      "goppi:paired-plan-authoring-draft:v1",
      proposalReference.digest,
      result.content_digest,
      preparation.content_digest,
      CASE,
      preparation.approved.draft_digest,
      preparation.harness.harness_version,
      canonical(preparation.harness.manifest),
      "2",
    ]).slice(7)
    const plan = await createLocalCommandPort({})(request(root, "config", planArgs(RUN)))
    expect(plan.data).toMatchObject({
      plan_id: `paired-plan-${planHex}`,
      output_path: `.goppi/authoring/native-plan-${planHex}.json`,
    })
  }, 60_000)

  it("refuses tampered baseline records without writing and keeps each cause chain", async () => {
    const observed: Record<string, unknown> = {}
    const remediations = new Map<string, string>()
    for (const [name, mutation] of Object.entries(TAMPERING)) {
      const root = await materialize()
      await mutation(root)
      observed[name] = await observeRefusal(root, remediations)
    }
    expect({
      cases: observed,
      remediations: Object.fromEntries([...remediations].sort()),
    }).toMatchInlineSnapshot(`
      {
        "cases": {
          "bundle_outcome_flipped": {
            "changed_files": [],
            "draft_case": {
              "chain": "ProposalDraftError:PROPOSAL_DRAFT_SOURCE_INVALID > LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > TypeError:BASELINE_EXCHANGE_SOURCE_INVALID",
              "outcome": "refused COMMAND_FAILED 3 PROPOSAL_DRAFT_SOURCE_INVALID remediation=bad8eb1d",
            },
            "draft_selected": {
              "chain": "resolved:no_recorded_binary_failure",
              "outcome": "setup_incomplete COMMAND_COMPLETED 2 {"action":"proposal_draft","draft_status":"no_recorded_binary_failure","next_command":"goppi baseline inspect --run 'pi-baseline' --human","output_path":null,"run":"pi-baseline","schema":"goppi.proposal_draft_result.v1"}",
            },
            "import": {
              "chain": "LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > TypeError:BASELINE_EXCHANGE_SOURCE_INVALID",
              "outcome": "refused COMMAND_FAILED 3 BASELINE_FAILURE_INVALID remediation=a3238c40",
            },
            "plan": {
              "chain": "PairedPlanDraftError:PAIRED_PLAN_DRAFT_SOURCE_INVALID > LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > TypeError:BASELINE_EXCHANGE_SOURCE_INVALID",
              "outcome": "refused COMMAND_FAILED 3 PAIRED_PLAN_DRAFT_SOURCE_INVALID remediation=3253696c",
            },
          },
          "observation_object_changed": {
            "changed_files": [],
            "draft_case": {
              "chain": "ProposalDraftError:PROPOSAL_DRAFT_SOURCE_INVALID > LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > ObservationStoreError:OBSERVATION_ARTIFACT_INVALID > ZodError",
              "outcome": "refused COMMAND_FAILED 3 PROPOSAL_DRAFT_SOURCE_INVALID remediation=bad8eb1d",
            },
            "draft_selected": {
              "chain": "ProposalDraftError:PROPOSAL_DRAFT_SOURCE_INVALID > LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > ObservationStoreError:OBSERVATION_ARTIFACT_INVALID > ZodError",
              "outcome": "refused COMMAND_FAILED 3 PROPOSAL_DRAFT_SOURCE_INVALID remediation=bad8eb1d",
            },
            "import": {
              "chain": "LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > ObservationStoreError:OBSERVATION_ARTIFACT_INVALID > ZodError",
              "outcome": "refused COMMAND_FAILED 3 BASELINE_FAILURE_INVALID remediation=a3238c40",
            },
            "plan": {
              "chain": "PairedPlanDraftError:PAIRED_PLAN_DRAFT_SOURCE_INVALID > LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > ObservationStoreError:OBSERVATION_ARTIFACT_INVALID > ZodError",
              "outcome": "refused COMMAND_FAILED 3 PAIRED_PLAN_DRAFT_SOURCE_INVALID remediation=3253696c",
            },
          },
          "preparation_of_another_alias": {
            "changed_files": [],
            "draft_case": {
              "chain": "ProposalDraftError:PROPOSAL_DRAFT_SOURCE_INVALID > LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > BaselineDiscoveryError:BASELINE_DISCOVERY_IDENTITY_CONFLICT",
              "outcome": "refused COMMAND_FAILED 3 PROPOSAL_DRAFT_SOURCE_INVALID remediation=bad8eb1d",
            },
            "draft_selected": {
              "chain": "ProposalDraftError:PROPOSAL_DRAFT_SOURCE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > BaselineDiscoveryError:BASELINE_DISCOVERY_IDENTITY_CONFLICT",
              "outcome": "refused COMMAND_FAILED 3 PROPOSAL_DRAFT_SOURCE_INVALID remediation=bad8eb1d",
            },
            "import": {
              "chain": "LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > BaselineDiscoveryError:BASELINE_DISCOVERY_IDENTITY_CONFLICT",
              "outcome": "refused COMMAND_FAILED 3 BASELINE_FAILURE_INVALID remediation=a3238c40",
            },
            "plan": {
              "chain": "PairedPlanDraftError:PAIRED_PLAN_DRAFT_SOURCE_INVALID > LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > BaselineDiscoveryError:BASELINE_DISCOVERY_IDENTITY_CONFLICT",
              "outcome": "refused COMMAND_FAILED 3 PAIRED_PLAN_DRAFT_SOURCE_INVALID remediation=3253696c",
            },
          },
          "result_one_byte": {
            "changed_files": [],
            "draft_case": {
              "chain": "ProposalDraftError:PROPOSAL_DRAFT_SOURCE_INVALID > LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > BaselineDiscoveryError:BASELINE_DISCOVERY_ARTIFACT_INVALID > ProjectError:AUTHENTICATED_ARTIFACT_INVALID > LocalAaError:LOCAL_AA_ARTIFACT_INVALID",
              "outcome": "refused COMMAND_FAILED 3 PROPOSAL_DRAFT_SOURCE_INVALID remediation=bad8eb1d",
            },
            "draft_selected": {
              "chain": "ProposalDraftError:PROPOSAL_DRAFT_SOURCE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > BaselineDiscoveryError:BASELINE_DISCOVERY_ARTIFACT_INVALID > ProjectError:AUTHENTICATED_ARTIFACT_INVALID > LocalAaError:LOCAL_AA_ARTIFACT_INVALID",
              "outcome": "refused COMMAND_FAILED 3 PROPOSAL_DRAFT_SOURCE_INVALID remediation=bad8eb1d",
            },
            "import": {
              "chain": "LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > BaselineDiscoveryError:BASELINE_DISCOVERY_ARTIFACT_INVALID > ProjectError:AUTHENTICATED_ARTIFACT_INVALID > LocalAaError:LOCAL_AA_ARTIFACT_INVALID",
              "outcome": "refused COMMAND_FAILED 3 BASELINE_FAILURE_INVALID remediation=a3238c40",
            },
            "plan": {
              "chain": "PairedPlanDraftError:PAIRED_PLAN_DRAFT_SOURCE_INVALID > LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > BaselineDiscoveryError:BASELINE_DISCOVERY_ARTIFACT_INVALID > ProjectError:AUTHENTICATED_ARTIFACT_INVALID > LocalAaError:LOCAL_AA_ARTIFACT_INVALID",
              "outcome": "refused COMMAND_FAILED 3 PAIRED_PLAN_DRAFT_SOURCE_INVALID remediation=3253696c",
            },
          },
          "result_resealed_with_another_key": {
            "changed_files": [],
            "draft_case": {
              "chain": "ProposalDraftError:PROPOSAL_DRAFT_SOURCE_INVALID > LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > BaselineDiscoveryError:BASELINE_DISCOVERY_ARTIFACT_INVALID > ProjectError:AUTHENTICATED_ARTIFACT_INVALID > LocalAaError:LOCAL_AA_ARTIFACT_INVALID",
              "outcome": "refused COMMAND_FAILED 3 PROPOSAL_DRAFT_SOURCE_INVALID remediation=bad8eb1d",
            },
            "draft_selected": {
              "chain": "ProposalDraftError:PROPOSAL_DRAFT_SOURCE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > BaselineDiscoveryError:BASELINE_DISCOVERY_ARTIFACT_INVALID > ProjectError:AUTHENTICATED_ARTIFACT_INVALID > LocalAaError:LOCAL_AA_ARTIFACT_INVALID",
              "outcome": "refused COMMAND_FAILED 3 PROPOSAL_DRAFT_SOURCE_INVALID remediation=bad8eb1d",
            },
            "import": {
              "chain": "LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > BaselineDiscoveryError:BASELINE_DISCOVERY_ARTIFACT_INVALID > ProjectError:AUTHENTICATED_ARTIFACT_INVALID > LocalAaError:LOCAL_AA_ARTIFACT_INVALID",
              "outcome": "refused COMMAND_FAILED 3 BASELINE_FAILURE_INVALID remediation=a3238c40",
            },
            "plan": {
              "chain": "PairedPlanDraftError:PAIRED_PLAN_DRAFT_SOURCE_INVALID > LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > BaselineDiscoveryError:BASELINE_DISCOVERY_ARTIFACT_INVALID > ProjectError:AUTHENTICATED_ARTIFACT_INVALID > LocalAaError:LOCAL_AA_ARTIFACT_INVALID",
              "outcome": "refused COMMAND_FAILED 3 PAIRED_PLAN_DRAFT_SOURCE_INVALID remediation=3253696c",
            },
          },
        },
        "remediations": {
          "3253696c": "Check --proposal, --run and --case. This command accepts only a baseline that ran with the supported Pi version, a proposal that came from this baseline run and case, and a harness that did not change after that run. For a baseline that ran with Claude Code, write the plan as docs/BASELINE_DISCOVERY.md describes. After a new baseline, make a new proposal from it with goppi propose draft --run <new baseline>. If all this is right, a stored source artifact is damaged or missing: restore the original; the draft command does not repair or substitute it.",
          "a3238c40": "The selected baseline case is not an authenticated binary-false explore observation for this unchanged harness. Inspect the baseline export and current harness, then choose the exact run and case ID; missing, passed, scalar, endpoint-failure or stale evidence cannot author this proposal.",
          "bad8eb1d": "Inspect the authenticated baseline source, exact explore case, verifier result and current harness. Restore original sealed artifacts or choose a valid recorded failure; the draft command does not repair them.",
        },
      }
    `)
  }, 120_000)

  it("refuses rolled-back baseline records with and without a history witness", async () => {
    const observed: Record<string, unknown> = {}
    const remediations = new Map<string, string>()
    for (const [name, mutation] of Object.entries(ROLLBACK)) {
      const root = await materialize()
      await mutation(root)
      observed[name] = await observeRefusal(root, remediations)
    }
    expect({
      cases: observed,
      remediations: Object.fromEntries([...remediations].sort()),
    }).toMatchInlineSnapshot(`
      {
        "cases": {
          "plan_only_with_history_witness": {
            "changed_files": [],
            "draft_case": {
              "chain": "ProposalDraftError:PROPOSAL_DRAFT_SOURCE_INVALID > LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > BaselineDiscoveryError:BASELINE_DISCOVERY_ARTIFACT_INVALID",
              "outcome": "refused COMMAND_FAILED 3 PROPOSAL_DRAFT_SOURCE_INVALID remediation=bad8eb1d",
            },
            "draft_selected": {
              "chain": "ProposalDraftError:PROPOSAL_DRAFT_SOURCE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > BaselineDiscoveryError:BASELINE_DISCOVERY_ARTIFACT_INVALID",
              "outcome": "refused COMMAND_FAILED 3 PROPOSAL_DRAFT_SOURCE_INVALID remediation=bad8eb1d",
            },
            "import": {
              "chain": "LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > BaselineDiscoveryError:BASELINE_DISCOVERY_ARTIFACT_INVALID",
              "outcome": "refused COMMAND_FAILED 3 BASELINE_FAILURE_INVALID remediation=a3238c40",
            },
            "plan": {
              "chain": "PairedPlanDraftError:PAIRED_PLAN_DRAFT_SOURCE_INVALID > LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > BaselineDiscoveryError:BASELINE_DISCOVERY_ARTIFACT_INVALID",
              "outcome": "refused COMMAND_FAILED 3 PAIRED_PLAN_DRAFT_SOURCE_INVALID remediation=3253696c",
            },
          },
          "plan_only_without_history": {
            "changed_files": [],
            "draft_case": {
              "chain": "ProposalDraftError:PROPOSAL_DRAFT_SOURCE_INVALID > LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > BaselineDiscoveryError:BASELINE_DISCOVERY_NOT_PREPARED",
              "outcome": "refused COMMAND_FAILED 3 PROPOSAL_DRAFT_SOURCE_INVALID remediation=bad8eb1d",
            },
            "draft_selected": {
              "chain": "ProposalDraftError:PROPOSAL_DRAFT_SOURCE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > BaselineDiscoveryError:BASELINE_DISCOVERY_NOT_PREPARED",
              "outcome": "refused COMMAND_FAILED 3 PROPOSAL_DRAFT_SOURCE_INVALID remediation=bad8eb1d",
            },
            "import": {
              "chain": "LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > BaselineDiscoveryError:BASELINE_DISCOVERY_NOT_PREPARED",
              "outcome": "refused COMMAND_FAILED 3 BASELINE_FAILURE_INVALID remediation=a3238c40",
            },
            "plan": {
              "chain": "PairedPlanDraftError:PAIRED_PLAN_DRAFT_SOURCE_INVALID > LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > BaselineDiscoveryError:BASELINE_DISCOVERY_NOT_PREPARED",
              "outcome": "refused COMMAND_FAILED 3 PAIRED_PLAN_DRAFT_SOURCE_INVALID remediation=3253696c",
            },
          },
        },
        "remediations": {
          "3253696c": "Check --proposal, --run and --case. This command accepts only a baseline that ran with the supported Pi version, a proposal that came from this baseline run and case, and a harness that did not change after that run. For a baseline that ran with Claude Code, write the plan as docs/BASELINE_DISCOVERY.md describes. After a new baseline, make a new proposal from it with goppi propose draft --run <new baseline>. If all this is right, a stored source artifact is damaged or missing: restore the original; the draft command does not repair or substitute it.",
          "a3238c40": "The selected baseline case is not an authenticated binary-false explore observation for this unchanged harness. Inspect the baseline export and current harness, then choose the exact run and case ID; missing, passed, scalar, endpoint-failure or stale evidence cannot author this proposal.",
          "bad8eb1d": "Inspect the authenticated baseline source, exact explore case, verifier result and current harness. Restore original sealed artifacts or choose a valid recorded failure; the draft command does not repair them.",
        },
      }
    `)
  }, 120_000)

  it("refuses over-budget sources, deadlines and invalid aliases without writing", async () => {
    const observed: Record<string, unknown> = {}
    const remediations = new Map<string, string>()
    for (const [name, limit] of Object.entries(LIMITS)) {
      const root = await materialize()
      await limit.prepare?.(root)
      observed[name] = await observeRefusal(root, remediations, limit)
    }
    expect({
      cases: observed,
      remediations: Object.fromEntries([...remediations].sort()),
    }).toMatchInlineSnapshot(`
      {
        "cases": {
          "control_record_over_16_mib": {
            "changed_files": [],
            "draft_case": {
              "chain": "ProposalDraftError:PROPOSAL_DRAFT_SOURCE_INVALID > LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > ProjectArtifactTooLargeError:ARTIFACT_TOO_LARGE",
              "outcome": "refused COMMAND_FAILED 3 PROPOSAL_DRAFT_SOURCE_INVALID remediation=bad8eb1d",
            },
            "draft_selected": {
              "chain": "ProposalDraftError:PROPOSAL_DRAFT_SOURCE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > ProjectArtifactTooLargeError:ARTIFACT_TOO_LARGE",
              "outcome": "refused COMMAND_FAILED 3 PROPOSAL_DRAFT_SOURCE_INVALID remediation=bad8eb1d",
            },
            "import": {
              "chain": "LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > ProjectArtifactTooLargeError:ARTIFACT_TOO_LARGE",
              "outcome": "refused COMMAND_FAILED 3 BASELINE_FAILURE_INVALID remediation=a3238c40",
            },
            "plan": {
              "chain": "PairedPlanDraftError:PAIRED_PLAN_DRAFT_SOURCE_INVALID > LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > ProjectArtifactTooLargeError:ARTIFACT_TOO_LARGE",
              "outcome": "refused COMMAND_FAILED 3 PAIRED_PLAN_DRAFT_SOURCE_INVALID remediation=3253696c",
            },
          },
          "draft_after_90_seconds": {
            "changed_files": [],
            "draft_case": {
              "chain": "ProposalDraftError:PROPOSAL_DRAFT_LIMIT_EXCEEDED",
              "outcome": "refused COMMAND_FAILED 3 PROPOSAL_DRAFT_LIMIT_EXCEEDED remediation=dc7d4121",
            },
            "draft_selected": {
              "chain": "ProposalDraftError:PROPOSAL_DRAFT_LIMIT_EXCEEDED",
              "outcome": "refused COMMAND_FAILED 3 PROPOSAL_DRAFT_LIMIT_EXCEEDED remediation=dc7d4121",
            },
          },
          "invalid_run_alias": {
            "changed_files": [],
            "draft_case": {
              "chain": "ZodError",
              "outcome": "refused COMMAND_INPUT_INVALID 3 LOCAL_COMMAND_INPUT_INVALID remediation=935121dc",
            },
            "draft_selected": {
              "chain": "ZodError",
              "outcome": "refused COMMAND_INPUT_INVALID 3 LOCAL_COMMAND_INPUT_INVALID remediation=935121dc",
            },
            "import": {
              "chain": "ZodError",
              "outcome": "refused COMMAND_INPUT_INVALID 3 LOCAL_COMMAND_INPUT_INVALID {"invalid_fields":["failure_summary.baseline_failure.run"]} remediation=fb071272",
            },
            "plan": {
              "chain": "PairedPlanDraftError:PAIRED_PLAN_DRAFT_INPUT_INVALID",
              "outcome": "refused COMMAND_INPUT_INVALID 3 LOCAL_COMMAND_INPUT_INVALID remediation=8360b1f0",
            },
          },
          "observation_manifest_over_64_kib": {
            "changed_files": [],
            "draft_case": {
              "chain": "ProposalDraftError:PROPOSAL_DRAFT_SOURCE_INVALID > LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > ObservationStoreError:OBSERVATION_MANIFEST_INVALID > ProjectArtifactTooLargeError:ARTIFACT_TOO_LARGE",
              "outcome": "refused COMMAND_FAILED 3 PROPOSAL_DRAFT_SOURCE_INVALID remediation=bad8eb1d",
            },
            "draft_selected": {
              "chain": "ProposalDraftError:PROPOSAL_DRAFT_SOURCE_INVALID > LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > ObservationStoreError:OBSERVATION_MANIFEST_INVALID > ProjectArtifactTooLargeError:ARTIFACT_TOO_LARGE",
              "outcome": "refused COMMAND_FAILED 3 PROPOSAL_DRAFT_SOURCE_INVALID remediation=bad8eb1d",
            },
            "import": {
              "chain": "LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > ObservationStoreError:OBSERVATION_MANIFEST_INVALID > ProjectArtifactTooLargeError:ARTIFACT_TOO_LARGE",
              "outcome": "refused COMMAND_FAILED 3 BASELINE_FAILURE_INVALID remediation=a3238c40",
            },
            "plan": {
              "chain": "PairedPlanDraftError:PAIRED_PLAN_DRAFT_SOURCE_INVALID > LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > ObservationStoreError:OBSERVATION_MANIFEST_INVALID > ProjectArtifactTooLargeError:ARTIFACT_TOO_LARGE",
              "outcome": "refused COMMAND_FAILED 3 PAIRED_PLAN_DRAFT_SOURCE_INVALID remediation=3253696c",
            },
          },
          "projection_after_30_seconds": {
            "changed_files": [],
            "draft_case": {
              "chain": "ProposalDraftError:PROPOSAL_DRAFT_SOURCE_INVALID > LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > TypeError:BASELINE_EXCHANGE_SOURCE_INVALID",
              "outcome": "refused COMMAND_FAILED 3 PROPOSAL_DRAFT_SOURCE_INVALID remediation=bad8eb1d",
            },
            "draft_selected": {
              "chain": "ProposalDraftError:PROPOSAL_DRAFT_SOURCE_INVALID > LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > TypeError:BASELINE_EXCHANGE_SOURCE_INVALID",
              "outcome": "refused COMMAND_FAILED 3 PROPOSAL_DRAFT_SOURCE_INVALID remediation=bad8eb1d",
            },
            "import": {
              "chain": "LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > TypeError:BASELINE_EXCHANGE_SOURCE_INVALID",
              "outcome": "refused COMMAND_FAILED 3 BASELINE_FAILURE_INVALID remediation=a3238c40",
            },
            "plan": {
              "chain": "PairedPlanDraftError:PAIRED_PLAN_DRAFT_SOURCE_INVALID > LocalProposalImportError:BASELINE_FAILURE_INVALID > BaselineFailureProjectionError:BASELINE_FAILURE_PROJECTION_INVALID > TypeError:BASELINE_EXCHANGE_SOURCE_INVALID",
              "outcome": "refused COMMAND_FAILED 3 PAIRED_PLAN_DRAFT_SOURCE_INVALID remediation=3253696c",
            },
          },
        },
        "remediations": {
          "3253696c": "Check --proposal, --run and --case. This command accepts only a baseline that ran with the supported Pi version, a proposal that came from this baseline run and case, and a harness that did not change after that run. For a baseline that ran with Claude Code, write the plan as docs/BASELINE_DISCOVERY.md describes. After a new baseline, make a new proposal from it with goppi propose draft --run <new baseline>. If all this is right, a stored source artifact is damaged or missing: restore the original; the draft command does not repair or substitute it.",
          "8360b1f0": "Use goppi config plan draft --proposal <digest-or-alias> --run <baseline-alias> --case <exact-explore-id> --repeats <reviewed-1..100>.",
          "935121dc": "Use the exact command syntax and a strict project-relative JSON spec.",
          "a3238c40": "The selected baseline case is not an authenticated binary-false explore observation for this unchanged harness. Inspect the baseline export and current harness, then choose the exact run and case ID; missing, passed, scalar, endpoint-failure or stale evidence cannot author this proposal.",
          "bad8eb1d": "Inspect the authenticated baseline source, exact explore case, verifier result and current harness. Restore original sealed artifacts or choose a valid recorded failure; the draft command does not repair them.",
          "dc7d4121": "The bounded source, harness or template limit was exceeded. Inspect local artifacts and use a smaller reviewed baseline; no new draft was admitted.",
          "fb071272": "Review the listed fields (up to the first eight; others may remain) in the private proposal spec and docs/FIRST_OWN_EVALUATION.md. Preserve generated source bindings; claim strong evidence only when independently reviewed evidence supports it. Import does not apply a change or approve execution.",
        },
      }
    `)
  }, 120_000)
})

const TAMPERING: Readonly<Record<string, (root: string) => Promise<void>>> = {
  result_one_byte: async (root) => {
    const path = join(root, `${CONTROL}/result.json`)
    const text = await readFile(path, "utf8")
    const at =
      text.indexOf('"authentication_tag":"sha256:') + '"authentication_tag":"sha256:'.length
    const replacement = text[at] === "0" ? "1" : "0"
    await writeFile(path, `${text.slice(0, at)}${replacement}${text.slice(at + 1)}`)
  },
  result_resealed_with_another_key: async (root) => {
    const {
      content_digest: _digest,
      authentication_tag: _tag,
      ...payload
    } = await readJson(root, `${CONTROL}/result.json`)
    await writeJson(root, `${CONTROL}/result.json`, sealBaselineResult(payload, otherKey()))
  },
  observation_object_changed: async (root) => {
    const path = join(root, await selectedVerifierResultObject(root))
    const text = await readFile(path, "utf8")
    await writeFile(
      path,
      text.replace(
        '"outcome":{"kind":"binary","value":false}',
        '"outcome":{"kind":"binary","value":true}',
      ),
    )
  },
  preparation_of_another_alias: async (root) => {
    const {
      content_digest: _digest,
      authentication_tag: _tag,
      ...payload
    } = await readJson(root, `${CONTROL}/preparation.json`)
    await writeJson(
      root,
      `${CONTROL}/preparation.json`,
      sealBaselinePreparation({ ...payload, alias: "another-baseline" }, FIXTURE_KEY),
    )
  },
  bundle_outcome_flipped: async (root) => {
    const {
      content_digest: _digest,
      authentication_tag: _tag,
      ...payload
    } = await readJson(root, `${CONTROL}/result.json`)
    const bundle = VerifierEvidenceBundleSchema.parse(Reflect.get(payload, "baseline_evidence"))
    const outcomes = bundle.outcomes.map((outcome) =>
      outcome.case_id === CASE
        ? { ...outcome, outcome: { kind: "binary" as const, value: true } }
        : outcome,
    )
    const withoutDigest = { ...bundle, outcomes }
    await writeJson(
      root,
      `${CONTROL}/result.json`,
      sealBaselineResult(
        {
          ...payload,
          observed_true: 2,
          observed_false: 0,
          baseline_evidence: {
            ...withoutDigest,
            content_digest: calculateVerifierEvidenceDigest(withoutDigest),
          },
        },
        FIXTURE_KEY,
      ),
    )
  },
}

const ROLLBACK: Readonly<Record<string, (root: string) => Promise<void>>> = {
  plan_only_with_history_witness: async (root) => {
    for (const name of ["preparation.json", "grant-consumption.json", "result.json"])
      await rm(join(root, CONTROL, name))
  },
  plan_only_without_history: async (root) => {
    for (const name of ["preparation.json", "grant-consumption.json", "result.json"])
      await rm(join(root, CONTROL, name))
    await rm(join(root, CONTROL, "activity-owners"), { recursive: true })
  },
}

type Entry = "draft_case" | "draft_selected" | "import" | "plan"
type Limit = Readonly<{
  prepare?: (root: string) => Promise<void>
  clock?: Readonly<{ caller: string; limitMs: number }>
  alias?: string
  entries?: readonly Entry[]
}>

const LIMITS: Readonly<Record<string, Limit>> = {
  control_record_over_16_mib: {
    prepare: async (root) => {
      const path = join(root, `${CONTROL}/result.json`)
      const bytes = (await readFile(path)).byteLength
      await appendFile(path, " ".repeat(16 * 1024 * 1024 + 1 - bytes))
    },
  },
  observation_manifest_over_64_kib: {
    prepare: async (root) => {
      const path = join(root, await selectedManifestPath(root))
      const bytes = (await readFile(path)).byteLength
      await appendFile(path, " ".repeat(64 * 1024 + 1 - bytes))
    },
  },
  projection_after_30_seconds: {
    clock: { caller: "application/baseline-discovery/projection.ts", limitMs: 30_000 },
  },
  draft_after_90_seconds: {
    clock: { caller: "application/live-execution/proposal-authoring.ts", limitMs: 90_000 },
    entries: ["draft_case", "draft_selected"],
  },
  invalid_run_alias: {
    alias: "Not A Run Alias",
    prepare: async (root) => {
      const spec = await readJson(root, SPEC_PATH)
      const summary = Object(Reflect.get(spec, "failure_summary")) as Record<string, unknown>
      await writeFile(
        join(root, SPEC_PATH),
        `${canonicalJson({
          ...spec,
          failure_summary: {
            ...summary,
            baseline_failure: { run: "Not A Run Alias", case_id: CASE },
          },
        })}\n`,
        { mode: 0o600 },
      )
    },
  },
}

async function observeReads(root: string) {
  const execute = createLocalCommandPort({})
  const before = await projectFiles(root)
  const projection = await loadAuthenticatedBaselineFailureProjection({
    projectRoot: root,
    alias: RUN,
    caseId: CASE,
  })
  const controls = await loadAuthenticatedBaselineDiscoveryControlSource({
    projectRoot: root,
    alias: RUN,
  })
  const draft = await execute(request(root, "propose", ["draft", "--run", RUN, "--case", CASE]))
  const draftBytes = await readFile(join(root, outputPath(draft.data)))
  const draftAgain = await execute(
    request(root, "propose", ["draft", "--run", RUN, "--case", CASE]),
  )
  const draftSelected = await execute(request(root, "propose", ["draft", "--run", RUN]))
  const imported = await execute(request(root, "propose", ["import", "--spec", SPEC_PATH]))
  const proposalDigest = String(Reflect.get(Object(imported.data), "proposal_digest"))
  const stored = (await readJson(root, `.goppi/proposals/${proposalDigest.slice(7)}.json`)) as {
    manifest: { evidence_refs: unknown; root_cause: { evidence_refs: unknown } }
  }
  const plan = await execute(request(root, "config", planArgs(RUN)))
  const planBytes = await readFile(join(root, outputPath(plan.data)))
  const planAgain = await execute(request(root, "config", planArgs(RUN)))
  const after = await projectFiles(root)
  return {
    projection: { canonical: canonicalJson(projection), sha256: sha256(canonicalJson(projection)) },
    selection: await selectRecordedBaselineFailureCases({ projectRoot: root, alias: RUN }),
    control_digests: {
      plan: controls.plan.content_digest,
      preparation: controls.preparation.content_digest,
      result: controls.result.content_digest,
    },
    draft: { outcome: draft, draft_sha256: sha256(draftBytes) },
    draft_again: draftAgain,
    draft_selected: draftSelected,
    import: {
      outcome: imported,
      evidence_refs: stored.manifest.evidence_refs,
      root_cause_evidence_refs: stored.manifest.root_cause.evidence_refs,
    },
    plan: { outcome: plan, worksheet_sha256: sha256(planBytes) },
    plan_again: planAgain,
    changed_files: changedFiles(before, after),
  }
}

async function observeRefusal(root: string, remediations: Map<string, string>, limit: Limit = {}) {
  const alias = limit.alias ?? RUN
  const execute = createLocalCommandPort({})
  const spec = await readJson(root, SPEC_PATH)
  const before = await projectFiles(root)
  const entries: Readonly<
    Record<Entry, Readonly<{ command: () => Promise<unknown>; direct: () => Promise<unknown> }>>
  > = {
    draft_case: {
      command: () => execute(request(root, "propose", ["draft", "--run", alias, "--case", CASE])),
      direct: () =>
        authorProposalDraft({ projectRoot: root, alias, caseId: CASE }, baselineFailureSource),
    },
    draft_selected: {
      command: () => execute(request(root, "propose", ["draft", "--run", alias])),
      direct: () => authorProposalDraft({ projectRoot: root, alias }, baselineFailureSource),
    },
    import: {
      command: () => execute(request(root, "propose", ["import", "--spec", SPEC_PATH])),
      direct: () => importLocalProposal(root, spec, baselineFailureSource),
    },
    plan: {
      command: () => execute(request(root, "config", planArgs(alias))),
      direct: () =>
        authorPairedPlanDraft(
          {
            projectRoot: root,
            proposal: PROPOSAL,
            alias,
            caseId: CASE,
            repeats: "2",
          },
          baselineFailureSource,
        ),
    },
  }
  const observed: Record<string, unknown> = {}
  for (const name of limit.entries ?? (Object.keys(entries) as Entry[])) {
    const entry = entries[name]
    const outcome = summarizeOutcome(await withClock(limit.clock, entry.command), remediations)
    const chain = await withClock(limit.clock, async () => {
      try {
        const value = await entry.direct()
        return [
          `resolved:${String(Reflect.get(Object(value), "draft_status") ?? Reflect.get(Object(value), "kind"))}`,
        ]
      } catch (error) {
        return causeChain(error)
      }
    })
    observed[name] = { outcome, chain: chain.join(" > ") }
  }
  return { ...observed, changed_files: changedFiles(before, await projectFiles(root)) }
}

/** One line per outcome; its remediation text is pinned once by a short content identifier. */
function summarizeOutcome(value: unknown, remediations: Map<string, string>): string {
  const outcome = value as Readonly<{
    status: string
    code: string
    exit_code: number
    data?: Readonly<Record<string, unknown>>
  }>
  const head = `${outcome.status} ${outcome.code} ${outcome.exit_code}`
  const { failure_code: failureCode, remediation, ...rest } = outcome.data ?? {}
  if (typeof failureCode !== "string" || typeof remediation !== "string")
    return `${head} ${canonicalJson(outcome.data ?? null)}`
  const id = sha256(remediation).slice(7, 15)
  remediations.set(id, remediation)
  const extra = Object.keys(rest).length === 0 ? "" : ` ${canonicalJson(rest)}`
  return `${head} ${failureCode}${extra} remediation=${id}`
}

/**
 * The deadline owners read performance.now() themselves, so only their source path can tell one
 * deadline's reads from the others'. The first read sets that owner's deadline and later reads
 * pass it. A renamed or moved owner would leave this clock unused, so it must fire.
 */
async function withClock<T>(clock: Limit["clock"], action: () => Promise<T>): Promise<T> {
  if (clock === undefined) return action()
  const real = performance.now.bind(performance)
  let calls = 0
  const spy = vi.spyOn(performance, "now").mockImplementation(() => {
    if (immediateSourceCaller() !== clock.caller) return real()
    calls += 1
    return calls === 1 ? 0 : clock.limitMs + 1
  })
  try {
    const value = await action()
    expect(calls, `${clock.caller} deadline reads`).toBeGreaterThanOrEqual(2)
    return value
  } finally {
    spy.mockRestore()
  }
}

function immediateSourceCaller(): string | undefined {
  const frame = (new Error().stack ?? "").split("\n").find((line) => line.includes(SOURCE_ROOT))
  return frame?.slice(frame.indexOf(SOURCE_ROOT) + SOURCE_ROOT.length).replace(/:\d+:\d+\)?$/u, "")
}

function causeChain(error: unknown): readonly string[] {
  const links: string[] = []
  let current: unknown = error
  while (current !== undefined && links.length < 16) {
    if (!(current instanceof Error)) {
      links.push(`thrown:${typeof current}`)
      break
    }
    const code = Reflect.get(current, "code")
    links.push(
      current.name === "ZodError"
        ? "ZodError"
        : `${current.name}:${typeof code === "string" ? code : current.message}`,
    )
    current = current.cause
  }
  return links
}

async function materialize(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-paired-cycle-baseline-"))
  roots.add(root)
  const manifest = JSON.parse(await readFile(join(FIXTURE, "manifest.json"), "utf8")) as Readonly<{
    schema: string
    files: readonly Readonly<{ path: string; bytes: number; sha256: string }>[]
  }>
  if (manifest.schema !== "goppi.paired_cycle_baseline_fixture_manifest.v1")
    throw new Error("fixture manifest schema mismatch")
  for (const file of manifest.files) {
    const bytes = await readFile(join(FIXTURE, "project", file.path))
    if (bytes.byteLength !== file.bytes || sha256(bytes).slice(7) !== file.sha256)
      throw new Error(`fixture bytes changed: ${file.path}`)
    const target = join(root, file.path)
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    await writeFile(target, bytes, { flag: "wx", mode: 0o600 })
  }
  return root
}

async function projectFiles(root: string): Promise<ReadonlyMap<string, string>> {
  const files = new Map<string, string>()
  const visit = async (relative: string) => {
    for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
      const path = relative === "" ? entry.name : `${relative}/${entry.name}`
      if (entry.isDirectory()) await visit(path)
      else files.set(path, sha256(await readFile(join(root, path))))
    }
  }
  await visit("")
  return files
}

function changedFiles(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): readonly string[] {
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter((path) => before.get(path) !== after.get(path))
    .sort()
}

async function selectedManifestPath(root: string): Promise<string> {
  const directory = ".goppi/observations/private/baseline"
  for (const name of (await readdir(join(root, directory))).sort()) {
    const manifest = (await readJson(
      root,
      `${directory}/${name}`,
    )) as unknown as ObservationManifest
    if (manifest.identity.case_id === CASE) return `${directory}/${name}`
  }
  throw new Error("fixture has no selected observation manifest")
}

async function selectedVerifierResultObject(root: string): Promise<string> {
  const manifest = (await readJson(
    root,
    await selectedManifestPath(root),
  )) as unknown as ObservationManifest
  return `.goppi/observations/private/objects/sha256/${manifest.artifacts.verifier_result.content_digest.slice(7)}.json`
}

function planArgs(alias: string): readonly string[] {
  return ["plan", "draft", "--proposal", PROPOSAL, "--run", alias, "--case", CASE, "--repeats", "2"]
}

function request(root: string, command: "propose" | "config", args: readonly string[]) {
  return {
    schema: "goppi.command_request.v1" as const,
    command,
    args,
    format: "json" as const,
    host: { kind: "cli" as const, trusted: true, has_ui: false },
    system: { cwd: root, env: {}, node_version: process.version, platform: process.platform },
  }
}

function outputPath(data: unknown): string {
  const path = Reflect.get(Object(data), "output_path")
  if (typeof path !== "string") throw new Error("expected a written output path")
  return path
}

async function readJson(root: string, path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(root, path), "utf8")) as Record<string, unknown>
}

async function writeJson(root: string, path: string, value: unknown): Promise<void> {
  await writeFile(join(root, path), `${canonicalJson(value)}\n`, { mode: 0o600 })
}

function otherKey(): Uint8Array {
  return Buffer.from("22".repeat(32), "hex")
}

function sha256(value: string | Uint8Array): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`
}

/** Independent of src: sorted-key JSON with platform scalar encoding. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
    .join(",")}}`
}

/** Independent of src: SHA-256 over each UTF-8 part framed as `<byte length>:<part>`. */
function lengthPrefixedSha256(parts: readonly string[]): string {
  const hash = createHash("sha256")
  for (const part of parts) hash.update(`${Buffer.byteLength(part, "utf8")}:${part}`, "utf8")
  return `sha256:${hash.digest("hex")}`
}

type PreparationRecord = Readonly<{
  content_digest: string
  approved: Readonly<{ draft_digest: string; evalset_digest: string; assignment_digest: string }>
  harness: Readonly<{
    harness_version: string
    manifest: unknown
    reference: Readonly<{ source_digest: string }>
  }>
}>
type ResultRecord = Readonly<{
  content_digest: string
  run_id: string
  observation_refs: readonly Readonly<{ observation_id: string; manifest_digest: string }>[]
}>
type EvalsetCase = Readonly<{
  case_id: string
  verifier: Readonly<{ verifier_id: string; verifier_digest: string }>
}>
type ObservationManifest = Readonly<{
  identity: Readonly<{ case_id: string }>
  artifacts: Readonly<{
    receipt: Readonly<{ content_digest: string }>
    verifier_result: Readonly<{ content_digest: string }>
  }>
}>
