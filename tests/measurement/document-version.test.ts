import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  readQueryEnvelope,
  validatedPlanBackend,
} from "../../src/application/agent-surface/command-results.js"
import { agentSurfaceProfile } from "../../src/application/agent-surface/envelope.js"
import { sealApplicationCommandResult } from "../../src/application/command-contracts.js"
import {
  localRunViewCauses,
  refuseUnreadableLocalRunView,
  unreadableLocalRunView,
  unreadableLocalRunViewFailure,
  unreadableLocalRunViewRefusal,
} from "../../src/application/command-presentation.js"
import { createLocalDockerCommandPort } from "../../src/application/live-execution/command.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import { inspectLocalEvidenceSources } from "../../src/application/live-execution/local-evidence-source.js"
import { parseLocalCyclePlan } from "../../src/application/live-execution/local-plan.js"
import {
  loadLocalNativeCyclePlan,
  parseLocalNativeCyclePlanAuthoring,
  storeLocalNativeCyclePlan,
} from "../../src/application/live-execution/native-plan.js"
import {
  prepareLocalNativeCycle,
  validateLocalNativePlanResources,
} from "../../src/application/live-execution/native-preparation.js"
import {
  createLocalDockerCyclePlan,
  loadLocalDockerCyclePlan,
  storeLocalDockerCyclePlan,
} from "../../src/application/live-execution/plan.js"
import {
  prepareLocalDockerCycle,
  validateLocalDockerPlanResources,
} from "../../src/application/live-execution/preparation.js"
import {
  createLocalRunReservation,
  loadLocalRunResult,
  storeLocalRunResult,
} from "../../src/application/live-execution/run-store.js"
import {
  calculateLocalAaAuthoringDigest,
  createLocalAaPairPlan,
  verifyLocalAaPairPlan,
} from "../../src/application/local-aa/backend-contracts.js"
import { createNativeAaPairPlan } from "../../src/application/local-aa/native-plan.js"
import { runLocalAaPair } from "../../src/application/local-aa/service.js"
import {
  exportRestoredLegacyTerminalClosure,
  inspectRestoredLegacyTerminalClosure,
} from "../../src/application/observations/legacy-terminal-closure.js"
import { executeApplicationCommand } from "../../src/application/orchestration/command-service.js"
import { executeReadQuery } from "../../src/application/run-query.js"
import { runAa } from "../../src/cli/aa.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import {
  assertNotRemovedGoppiDocumentVersion,
  checkGoppiDocumentVersion,
  DocumentVersionError,
  readRemovedDocumentVersion,
} from "../../src/measurement/document-version.js"
import {
  calculateMeasurementPolicyDigest,
  canonicalMeasurementPolicy,
  parseMeasurementPolicy,
  parseMeasurementRequest,
} from "../../src/measurement/policy.js"
import { measureStableBinary } from "../../src/measurement/provider.js"
import {
  createHistoricalLocalRunReservation,
  publishHistoricalLocalRunReservation,
  writeRemovedLocalRunResultFixture,
} from "../application/live-execution/historical-run-artifacts.js"
import {
  fixtureAuthoring,
  removedFixtureAuthoring,
  runFixtureCycle,
} from "../application/live-execution/stored-run-fixtures.js"
import { createProviderFixture } from "./fixed-horizon-fixtures.js"

const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

const REMOVED_SPEC_VERSIONS = [
  [
    "goppi.measurement_policy.v1",
    "Read the run with goppi 0.0.6. For a new test, write the new policy.",
  ],
  [
    "goppi.local_docker_cycle_plan.v1",
    "Read the run with goppi 0.0.6. For a new test, write the new policy.",
  ],
  [
    "goppi.local_docker_cycle_plan.v2",
    "Read the run with goppi 0.0.6. For a new test, write the new policy.",
  ],
  [
    "goppi.local_docker_cycle_plan.v3",
    "Read the run with goppi 0.0.6. For a new test, write a new plan.",
  ],
  [
    "goppi.local_docker_cycle_plan.v4",
    "Read the run with goppi 0.0.6. For a new test, write a new plan.",
  ],
  [
    "goppi.local_docker_cycle_plan_authoring.v1",
    "Read the run with goppi 0.0.6. For a new test, write the new policy.",
  ],
  [
    "goppi.local_docker_cycle_plan_authoring.v2",
    "Read the run with goppi 0.0.6. For a new test, write the new policy.",
  ],
  [
    "goppi.local_docker_cycle_plan_authoring.v3",
    "Read the run with goppi 0.0.6. For a new test, write a new plan.",
  ],
  [
    "goppi.local_docker_cycle_plan_authoring.v4",
    "Read the run with goppi 0.0.6. For a new test, write a new plan.",
  ],
  [
    "goppi.local_native_cycle_plan.v1",
    "Read the run with goppi 0.0.6. For a new test, write a new plan.",
  ],
  [
    "goppi.local_native_cycle_plan_authoring.v1",
    "Read the run with goppi 0.0.6. For a new test, write a new plan.",
  ],
  ["goppi.local_run_result.v1", "Read the run with goppi 0.0.6."],
  ["goppi.local_run_result.v2", "Read the run with goppi 0.0.6."],
  ["goppi.local_run_result.v3", "Read the run with goppi 0.0.6."],
  ["goppi.local_run_view.v1", "Make the view again from the run."],
  ["goppi.local_run_view.v2", "Make the view again from the run."],
  ["goppi.local_run_view.v3", "Make the view again from the run."],
  ["goppi.local_run_view.v4", "Make the view again from the run."],
  ["goppi.local_run_view.v5", "Make the view again from the run."],
] as const

describe("Goppi document version refusal (PR 1 + PR 2 removed schemas)", () => {
  it.each(REMOVED_SPEC_VERSIONS)(
    "refuses removed %s with VERSION_NOT_READ and exact guidance",
    (version, advice) => {
      const checked = checkGoppiDocumentVersion({ version, action: "read" })
      expect(checked).toEqual({
        kind: "refused",
        code: "VERSION_NOT_READ",
        message: `This document version is not read: ${version}. ${advice}`,
        remediation: advice,
      })

      expect(() => assertNotRemovedGoppiDocumentVersion({ schema: version })).toThrow(
        DocumentVersionError,
      )
      try {
        assertNotRemovedGoppiDocumentVersion({ schema: version })
      } catch (error) {
        expect(error).toMatchObject({
          code: "VERSION_NOT_READ",
          version,
          message: `This document version is not read: ${version}. ${advice}`,
          remediation: advice,
        })
      }
    },
  )

  it.each([null, undefined, "", 1, {}, [], "constructor", "__proto__", "toString", "unknown.v99"])(
    "refuses missing, hostile, or unknown version %j with VERSION_NOT_READ",
    (version) => {
      const checked = checkGoppiDocumentVersion({ version, action: "read" })
      expect(checked.kind).toBe("refused")
      if (checked.kind === "refused") expect(checked.code).toBe("VERSION_NOT_READ")
    },
  )

  it("refuses removed goppi.measurement_policy.v1 across policy, provider, native-plan, and docker-plan entry points", async () => {
    const fixture = createProviderFixture()
    const v1Policy = {
      ...fixture.request.policy,
      schema: "goppi.measurement_policy.v1",
    }

    for (const fn of [
      () => parseMeasurementPolicy(v1Policy),
      () => canonicalMeasurementPolicy(v1Policy),
      () => calculateMeasurementPolicyDigest(v1Policy),
      () => parseMeasurementRequest({ input: fixture.request.input, policy: v1Policy }),
      () =>
        parseLocalNativeCyclePlanAuthoring({
          schema: "goppi.local_native_cycle_plan_authoring.v2",
          measurement_policy: v1Policy,
        }),
      () =>
        createLocalDockerCyclePlan(
          {
            ...fixtureAuthoring("v5", 1),
            measurement_policy: v1Policy,
          },
          {
            approvedDraftDigest: `sha256:${"a".repeat(64)}`,
            proposalDigest: `sha256:${"b".repeat(64)}`,
          },
        ),
      () =>
        parseLocalCyclePlan({
          schema: "goppi.local_docker_cycle_plan.v5",
          measurement_policy: v1Policy,
        }),
    ]) {
      expect(fn).toThrow(DocumentVersionError)
      try {
        fn()
      } catch (error) {
        expect(error).toMatchObject({
          code: "VERSION_NOT_READ",
          version: "goppi.measurement_policy.v1",
          remediation: "Read the run with goppi 0.0.6. For a new test, write the new policy.",
        })
      }
    }

    const providerResult = measureStableBinary({
      ...fixture,
      request: { ...fixture.request, policy: v1Policy },
    })
    const claim = providerResult.measurement.claims.find(
      (item) => item.claim_id === "target_improvement",
    )
    expect(claim?.read).toBe("not_measured")
    expect(claim?.limitations).toContain(
      "VERSION_NOT_READ: This document version is not read: goppi.measurement_policy.v1. Read the run with goppi 0.0.6. For a new test, write the new policy.",
    )

    const root = await mkdtemp(join(tmpdir(), "goppi-native-v1-policy-load-"))
    roots.add(root)
    const digest = `sha256:${"a".repeat(64)}`
    await mkdir(join(root, ".goppi/native-plans"), { recursive: true, mode: 0o700 })
    await writeFile(
      join(root, `.goppi/native-plans/${digest.slice(7)}.json`),
      `${JSON.stringify({ schema: "goppi.local_native_cycle_plan.v2", measurement_policy: v1Policy, content_digest: digest })}\n`,
      { mode: 0o600 },
    )
    await expect(loadLocalNativeCyclePlan(root, digest)).rejects.toMatchObject({
      code: "VERSION_NOT_READ",
      version: "goppi.measurement_policy.v1",
    })
  })

  it.each([
    ["v1", "Read the run with goppi 0.0.6. For a new test, write the new policy."],
    ["v2", "Read the run with goppi 0.0.6. For a new test, write the new policy."],
    ["v3", "Read the run with goppi 0.0.6. For a new test, write a new plan."],
    ["v4", "Read the run with goppi 0.0.6. For a new test, write a new plan."],
  ] as const)(
    "refuses removed local_docker_cycle_plan.%s on seal and load with VERSION_NOT_READ",
    async (version, expectedRemediation) => {
      const authoring = removedFixtureAuthoring(version, version === "v2" ? 2 : 1)
      expect(() =>
        createLocalDockerCyclePlan(authoring, {
          approvedDraftDigest: `sha256:${"a".repeat(64)}`,
          proposalDigest: `sha256:${"b".repeat(64)}`,
        }),
      ).toThrow(DocumentVersionError)
      expect(() =>
        parseLocalCyclePlan({
          schema: `goppi.local_docker_cycle_plan.${version}`,
        }),
      ).toThrow(DocumentVersionError)

      const root = await mkdtemp(join(tmpdir(), `goppi-removed-docker-plan-${version}-`))
      roots.add(root)
      await mkdir(join(root, ".goppi/docker-plans"), { recursive: true, mode: 0o700 })
      const digest = `sha256:${"b".repeat(64)}`
      const schema = `goppi.local_docker_cycle_plan.${version}`
      await writeFile(
        join(root, `.goppi/docker-plans/${digest.slice(7)}.json`),
        `${JSON.stringify({ schema, content_digest: digest })}\n`,
        { mode: 0o600 },
      )
      await expect(loadLocalDockerCyclePlan(root, digest)).rejects.toMatchObject({
        code: "VERSION_NOT_READ",
        version: schema,
        remediation: expectedRemediation,
      })

      await writeFile(join(root, "removed-plan.json"), `${JSON.stringify(authoring)}\n`, {
        mode: 0o600,
      })
      const execute = createLocalDockerCommandPort({})
      const outcome = await execute({
        schema: "goppi.command_request.v1",
        command: "config",
        args: ["docker-plan", "seal", "--spec", "removed-plan.json"],
        format: "json",
        host: { kind: "cli", trusted: true, has_ui: false },
        system: {
          cwd: root,
          env: {},
          node_version: process.versions.node,
          platform: process.platform,
        },
      })
      expect(outcome).toMatchObject({
        status: "refused",
        exit_code: 3,
        data: {
          failure_code: "VERSION_NOT_READ",
          remediation: expectedRemediation,
        },
      })
    },
  )

  it("refuses removed local_native_cycle_plan.v1 and authoring.v1 on seal and load with VERSION_NOT_READ", async () => {
    const expectedRemediation = "Read the run with goppi 0.0.6. For a new test, write a new plan."
    const authoring = {
      schema: "goppi.local_native_cycle_plan_authoring.v1",
      backend: "native",
    }
    expect(() => parseLocalNativeCyclePlanAuthoring(authoring)).toThrow(DocumentVersionError)
    expect(() => parseLocalCyclePlan({ schema: "goppi.local_native_cycle_plan.v1" })).toThrow(
      DocumentVersionError,
    )

    const root = await mkdtemp(join(tmpdir(), "goppi-removed-native-plan-v1-"))
    roots.add(root)
    await mkdir(join(root, ".goppi/native-plans"), { recursive: true, mode: 0o700 })
    const digest = `sha256:${"c".repeat(64)}`
    await writeFile(
      join(root, `.goppi/native-plans/${digest.slice(7)}.json`),
      `${JSON.stringify({ schema: "goppi.local_native_cycle_plan.v1", content_digest: digest })}\n`,
      { mode: 0o600 },
    )
    await expect(loadLocalNativeCyclePlan(root, digest)).rejects.toMatchObject({
      code: "VERSION_NOT_READ",
      version: "goppi.local_native_cycle_plan.v1",
      remediation: expectedRemediation,
    })

    await writeFile(join(root, "removed-native-plan.json"), `${JSON.stringify(authoring)}\n`, {
      mode: 0o600,
    })
    const execute = createLocalDockerCommandPort({})
    const outcome = await execute({
      schema: "goppi.command_request.v1",
      command: "config",
      args: ["plan", "seal", "--spec", "removed-native-plan.json"],
      format: "json",
      host: { kind: "cli", trusted: true, has_ui: false },
      system: {
        cwd: root,
        env: {},
        node_version: process.versions.node,
        platform: process.platform,
      },
    })
    expect(outcome).toMatchObject({
      status: "refused",
      exit_code: 3,
      data: {
        failure_code: "VERSION_NOT_READ",
        remediation: expectedRemediation,
      },
    })
  })

  it.each([
    "goppi.local_run_result.v1",
    "goppi.local_run_result.v2",
    "goppi.local_run_result.v3",
  ] as const)(
    "refuses removed %s through both store load and report CLI command with VERSION_NOT_READ",
    async (schema) => {
      const root = await mkdtemp(join(tmpdir(), `goppi-removed-result-${schema.slice(-2)}-`))
      roots.add(root)
      const key = await loadLocalIntegrityKey(root, { create: true })
      const repeats = schema.endsWith("v2") ? 2 : 1
      const { plan, cycle } = await runFixtureCycle(root, fixtureAuthoring("v5", repeats))
      const alias = `removed-${schema.slice(-2)}`
      const reservation = createHistoricalLocalRunReservation({
        schema: "goppi.local_run_reservation.v1",
        alias,
        plan_digest: plan.content_digest,
        execution_identity_digest: plan.content_digest,
        run_id: cycle.run_id,
        workspace_namespace: "a".repeat(64),
        baseline_snapshot_digest: plan.content_digest,
        candidate_snapshot_digest: plan.content_digest,
      })
      await publishHistoricalLocalRunReservation(root, reservation)
      await writeRemovedLocalRunResultFixture(
        root,
        {
          schema,
          reservation,
          cycle,
          profile: "synthetic_conformance",
          observations: [],
          ...(schema === "goppi.local_run_result.v3"
            ? { holdout_exposure: { status: "not_reached" } }
            : {}),
        },
        key,
      )

      await expect(loadLocalRunResult(root, alias, key)).rejects.toMatchObject({
        code: "VERSION_NOT_READ",
        version: schema,
        remediation: "Read the run with goppi 0.0.6.",
      })

      const execute = createLocalDockerCommandPort({})
      const outcome = await execute({
        schema: "goppi.command_request.v1",
        command: "report",
        args: ["--run", alias],
        format: "json",
        host: { kind: "cli", trusted: true, has_ui: false },
        system: {
          cwd: root,
          env: {},
          node_version: process.versions.node,
          platform: process.platform,
        },
      })
      expect(outcome).toMatchObject({
        status: "refused",
        exit_code: 3,
        data: {
          failure_code: "VERSION_NOT_READ",
          message: `This document version is not read: ${schema}. Read the run with goppi 0.0.6.`,
          remediation: "Read the run with goppi 0.0.6.",
        },
      })
    },
  )

  it.each([
    "goppi.local_run_view.v1",
    "goppi.local_run_view.v2",
    "goppi.local_run_view.v3",
    "goppi.local_run_view.v4",
    "goppi.local_run_view.v5",
  ] as const)(
    "refuses removed %s in view presentation with VERSION_NOT_READ rather than a goppi defect",
    (schema) => {
      const expectedMessage = `This document version is not read: ${schema}. Make the view again from the run.`
      const causes = localRunViewCauses({ schema })
      expect(causes).toEqual([`VERSION_NOT_READ: ${expectedMessage}`])
      expect(unreadableLocalRunViewFailure(causes ?? [])).toEqual({
        failure_code: "VERSION_NOT_READ",
        message: expectedMessage,
        remediation: "Make the view again from the run.",
      })
      const refusal = unreadableLocalRunViewRefusal("report", causes ?? [])
      expect(refusal).toMatchObject({
        status: "refused",
        code: "COMMAND_INPUT_INVALID",
        exit_code: 3,
        data: {
          failure_code: "VERSION_NOT_READ",
          message: expectedMessage,
          remediation: "Make the view again from the run.",
        },
      })
      const wrapped = sealApplicationCommandResult({
        schema: "goppi.command_result.v1",
        command: "report",
        status: "success",
        code: "COMMAND_COMPLETED",
        exit_code: 0,
        data: { schema },
        human_review: "required",
        merge_authorized: false,
        revert_authorized: false,
      })
      const human = unreadableLocalRunView(wrapped)
      expect(human).toContain(`ERROR: ${expectedMessage}`)
      expect(human).toContain("goppi report: refused (VERSION_NOT_READ)")
      expect(human).toContain("Remediation: Make the view again from the run.")
      expect(human).not.toContain("goppi defect")
      expect(human).not.toContain("LOCAL_RUN_VIEW_UNREADABLE")
      expect(refuseUnreadableLocalRunView(wrapped)).toMatchObject({
        status: "refused",
        code: "COMMAND_INPUT_INVALID",
        exit_code: 3,
        data: {
          failure_code: "VERSION_NOT_READ",
          remediation: "Make the view again from the run.",
        },
      })
    },
  )

  it("refuses removed measurement_policy.v1 in read queries and agent-surface envelopes", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-read-query-v1-"))
    roots.add(root)
    const fixtureUrl = new URL("../fixtures/goppi-0.0.5-compatible-endpoint/", import.meta.url)
    const manifest = JSON.parse(await readFile(new URL("manifest.json", fixtureUrl), "utf8")) as {
      files: readonly { path: string }[]
    }
    for (const file of manifest.files) {
      const target = join(root, file.path)
      await mkdir(dirname(target), { recursive: true, mode: 0o700 })
      await writeFile(target, await readFile(new URL(`project/${file.path}`, fixtureUrl)), {
        mode: 0o600,
      })
    }

    const planDigest = "sha256:75fe321584021380e45bf8d64db112bb95b5bdf2f58dc8b9aed68b35c98c6455"
    const profile = agentSurfaceProfile(true, root)

    const expectedPlanAdvice = "Read the run with goppi 0.0.6. For a new test, write a new plan."

    const validated = await executeReadQuery(root, { action: "validate_plan", plan: planDigest })
    expect(validated).toMatchObject({
      status: "refused",
      code: "COMMAND_INPUT_INVALID",
      exit_code: 3,
      data: {
        failure_code: "VERSION_NOT_READ",
        remediation: expectedPlanAdvice,
      },
    })
    expect(await validatedPlanBackend(root, validated)).toBeUndefined()
    expect(
      readQueryEnvelope({ action: "validate_plan", plan: planDigest }, validated, profile),
    ).toMatchObject({
      operation: "plan.validate",
      status: "refused",
      error: { code: "VERSION_NOT_READ" },
      subject: { data: { failure_code: "VERSION_NOT_READ" } },
    })

    const shown = await executeReadQuery(root, { action: "get_run", run_alias: "stored-paired" })
    expect(shown).toMatchObject({
      status: "refused",
      exit_code: 3,
      data: {
        failure_code: "VERSION_NOT_READ",
        remediation: expectedPlanAdvice,
      },
    })
    expect(
      readQueryEnvelope({ action: "get_run", run_alias: "stored-paired" }, shown, profile),
    ).toMatchObject({
      operation: "run.get",
      status: "refused",
      error: { code: "VERSION_NOT_READ" },
      subject: { data: { failure_code: "VERSION_NOT_READ" } },
    })

    const state = await executeReadQuery(root, {
      action: "get_execution_state",
      run_alias: "stored-paired",
    })
    expect(state).toMatchObject({
      status: "refused",
      exit_code: 3,
      data: { failure_code: "VERSION_NOT_READ" },
    })
    expect(
      readQueryEnvelope(
        { action: "get_execution_state", run_alias: "stored-paired" },
        state,
        profile,
      ),
    ).toMatchObject({
      operation: "run.state",
      status: "refused",
      error: { code: "VERSION_NOT_READ" },
    })

    const diagnosed = await executeReadQuery(root, {
      action: "diagnose_run",
      run_alias: "stored-paired",
    })
    expect(diagnosed).toMatchObject({
      status: "refused",
      exit_code: 3,
      data: { failure_code: "VERSION_NOT_READ" },
    })

    const listed = await executeReadQuery(root, { action: "list_runs" })
    expect(listed).toMatchObject({
      status: "success",
      exit_code: 0,
      data: {
        items: [
          {
            run_alias: "stored-paired",
            storage_state: "invalid",
            reason_codes: ["VERSION_NOT_READ"],
            remediation: expectedPlanAdvice,
          },
        ],
      },
    })
  })

  it("refuses removed local_run_result.v1..v3 in restored legacy terminal closures with VERSION_NOT_READ", async () => {
    const dest = await mkdtemp(join(tmpdir(), "goppi-legacy-closure-v1-"))
    const exportDest = await mkdtemp(join(tmpdir(), "goppi-legacy-closure-v1-export-"))
    roots.add(dest)
    roots.add(exportDest)

    const resultJson = JSON.stringify({
      schema: "goppi.local_run_result.v1",
      cycle: { run_id: `sha256:${"c".repeat(64)}` },
    })
    const resultBytes = Buffer.from(resultJson, "utf8")
    const rawSha = `sha256:${createHash("sha256").update(resultBytes).digest("hex")}`
    const runId = `sha256:${"c".repeat(64)}`
    const planDigest = `sha256:${"d".repeat(64)}`
    const entries = [
      {
        source_path: `.goppi/runs/${"c".repeat(64)}/local-result.json`,
        roles: ["authenticated_result"] as const,
        raw_sha256: rawSha,
        bytes: resultBytes.byteLength,
      },
    ] as const
    const closureId = calculateLengthPrefixedSha256([
      "goppi:legacy-terminal-closure-identity:v1",
      "old-terminal",
      runId,
      canonicalJson(entries),
    ])
    const manifestPayload = {
      schema: "goppi.legacy_terminal_closure.v1" as const,
      closure_id: closureId,
      alias: "old-terminal",
      run_id: runId,
      backend: "docker" as const,
      cycle_status: "completed" as const,
      terminal_scope: "full_cycle" as const,
      writers_quiesced_declared: true as const,
      authenticity: "content_digest_only" as const,
      source_verification: "source_graph_verified_at_export" as const,
      attempt_journal_verification:
        "native_authenticated_or_docker_project_scope_and_receipt_bound" as const,
      destination_reauthentication: "not_performed" as const,
      execution_authority: "not_included" as const,
      live_alias_installation: "not_included" as const,
      closure_scope: "internal_inspection_evidence" as const,
      external_dependencies: {
        runtime_executable_bytes: "not_archived_digest_provenance_only" as const,
        container_image_bytes: "not_archived_digest_provenance_only" as const,
        provider_services: "not_archived" as const,
      },
      original_root_digest: `sha256:${"1".repeat(64)}`,
      original_local_integrity_identity_digest: `sha256:${"2".repeat(64)}`,
      plan_digest: planDigest,
      execution_identity_digest: `sha256:${"3".repeat(64)}`,
      entries,
    }
    const manifest = {
      ...manifestPayload,
      content_digest: calculateLengthPrefixedSha256([
        "goppi:legacy-terminal-closure:v1",
        canonicalJson(manifestPayload),
      ]),
    }
    const base = join(dest, `.goppi/imported-terminal-runs/private/${closureId.slice(7)}`)
    await mkdir(join(base, "objects/sha256"), { recursive: true, mode: 0o700 })
    await writeFile(
      join(base, `objects/sha256/${rawSha.slice(7)}.json`),
      `${JSON.stringify({
        schema: "goppi.legacy_terminal_blob.v1",
        raw_sha256: rawSha,
        bytes: resultBytes.byteLength,
        content_base64: resultBytes.toString("base64"),
      })}\n`,
      { mode: 0o600 },
    )
    await writeFile(join(base, "completion.json"), `${JSON.stringify(manifest)}\n`, {
      mode: 0o600,
    })

    await expect(inspectRestoredLegacyTerminalClosure(dest, closureId)).rejects.toMatchObject({
      code: "VERSION_NOT_READ",
      version: "goppi.local_run_result.v1",
      remediation: "Read the run with goppi 0.0.6.",
    })
    await expect(
      exportRestoredLegacyTerminalClosure(dest, exportDest, closureId),
    ).rejects.toMatchObject({
      code: "VERSION_NOT_READ",
      version: "goppi.local_run_result.v1",
    })

    const cliShow = await executeApplicationCommand({
      schema: "goppi.command_request.v1",
      command: "run",
      args: ["show-terminal", "--closure", closureId],
      format: "json",
      host: { kind: "cli", trusted: true, has_ui: false },
      system: {
        cwd: dest,
        env: {},
        node_version: process.versions.node,
        platform: process.platform,
      },
    })
    expect(cliShow).toMatchObject({
      status: "refused",
      code: "COMMAND_INPUT_INVALID",
      exit_code: 3,
      data: {
        failure_code: "VERSION_NOT_READ",
        remediation: "Read the run with goppi 0.0.6.",
      },
    })
  })

  it("refuses restored 0.0.5 terminal closures carrying local_run_result.v4 + measurement_policy.v1 in show-terminal and export-terminal", async () => {
    const dest = await mkdtemp(join(tmpdir(), "goppi-legacy-closure-005-v4-"))
    const exportDest = await mkdtemp(join(tmpdir(), "goppi-legacy-closure-005-v4-export-"))
    roots.add(dest)
    roots.add(exportDest)

    const fixtureUrl = new URL(
      "../fixtures/goppi-0.0.5-compatible-endpoint/project/",
      import.meta.url,
    )
    const planPath =
      ".goppi/native-plans/75fe321584021380e45bf8d64db112bb95b5bdf2f58dc8b9aed68b35c98c6455.json"
    const resultPath =
      ".goppi/runs/8be63edb19754188c9b96b794ca0b578f2f7df733c25d2935af87da6af207533/local-result.json"
    const planBytes = await readFile(new URL(planPath, fixtureUrl))
    const resultBytes = await readFile(new URL(resultPath, fixtureUrl))
    const planSha = `sha256:${createHash("sha256").update(planBytes).digest("hex")}`
    const resultSha = `sha256:${createHash("sha256").update(resultBytes).digest("hex")}`
    const runId = "sha256:8be63edb19754188c9b96b794ca0b578f2f7df733c25d2935af87da6af207533"
    const planDigest = "sha256:75fe321584021380e45bf8d64db112bb95b5bdf2f58dc8b9aed68b35c98c6455"

    const entries = [
      {
        source_path: planPath,
        roles: ["sealed_plan"] as const,
        raw_sha256: planSha,
        bytes: planBytes.byteLength,
      },
      {
        source_path: resultPath,
        roles: ["authenticated_result"] as const,
        raw_sha256: resultSha,
        bytes: resultBytes.byteLength,
      },
    ] as const
    const closureId = calculateLengthPrefixedSha256([
      "goppi:legacy-terminal-closure-identity:v1",
      "stored-paired",
      runId,
      canonicalJson(entries),
    ])
    const manifestPayload = {
      schema: "goppi.legacy_terminal_closure.v1" as const,
      closure_id: closureId,
      alias: "stored-paired",
      run_id: runId,
      backend: "native" as const,
      cycle_status: "paused" as const,
      terminal_scope: "authenticated_fixed_scope" as const,
      writers_quiesced_declared: true as const,
      authenticity: "content_digest_only" as const,
      source_verification: "source_graph_verified_at_export" as const,
      attempt_journal_verification:
        "native_authenticated_or_docker_project_scope_and_receipt_bound" as const,
      destination_reauthentication: "not_performed" as const,
      execution_authority: "not_included" as const,
      live_alias_installation: "not_included" as const,
      closure_scope: "internal_inspection_evidence" as const,
      external_dependencies: {
        runtime_executable_bytes: "not_archived_digest_provenance_only" as const,
        container_image_bytes: "not_archived_digest_provenance_only" as const,
        provider_services: "not_archived" as const,
      },
      original_root_digest: `sha256:${"1".repeat(64)}`,
      original_local_integrity_identity_digest: `sha256:${"2".repeat(64)}`,
      plan_digest: planDigest,
      execution_identity_digest:
        "sha256:c6cf7e3728ae61c44362b1f3a5cafbfa88503733cea93cfec426ec19d1431dc2",
      entries,
    }
    const manifest = {
      ...manifestPayload,
      content_digest: calculateLengthPrefixedSha256([
        "goppi:legacy-terminal-closure:v1",
        canonicalJson(manifestPayload),
      ]),
    }
    const base = join(dest, `.goppi/imported-terminal-runs/private/${closureId.slice(7)}`)
    await mkdir(join(base, "objects/sha256"), { recursive: true, mode: 0o700 })
    for (const [sha, bytes] of [
      [planSha, planBytes],
      [resultSha, resultBytes],
    ] as const) {
      await writeFile(
        join(base, `objects/sha256/${sha.slice(7)}.json`),
        `${JSON.stringify({
          schema: "goppi.legacy_terminal_blob.v1",
          raw_sha256: sha,
          bytes: bytes.byteLength,
          content_base64: bytes.toString("base64"),
        })}\n`,
        { mode: 0o600 },
      )
    }
    await writeFile(join(base, "completion.json"), `${JSON.stringify(manifest)}\n`, {
      mode: 0o600,
    })

    const expectedAdvice = "Read the run with goppi 0.0.6. For a new test, write a new plan."
    await expect(inspectRestoredLegacyTerminalClosure(dest, closureId)).rejects.toMatchObject({
      code: "VERSION_NOT_READ",
      version: "goppi.local_native_cycle_plan.v1",
      remediation: expectedAdvice,
    })
    await expect(
      exportRestoredLegacyTerminalClosure(dest, exportDest, closureId),
    ).rejects.toMatchObject({
      code: "VERSION_NOT_READ",
      version: "goppi.local_native_cycle_plan.v1",
      remediation: expectedAdvice,
    })

    for (const args of [
      ["show-terminal", "--closure", closureId],
      ["export-terminal", "--closure", closureId, "--output", join(exportDest, "re-export")],
    ]) {
      const outcome = await executeApplicationCommand({
        schema: "goppi.command_request.v1",
        command: "run",
        args,
        format: "json",
        host: { kind: "cli", trusted: true, has_ui: false },
        system: {
          cwd: dest,
          env: {},
          node_version: process.versions.node,
          platform: process.platform,
        },
      })
      expect(outcome).toMatchObject({
        status: "refused",
        code: "COMMAND_INPUT_INVALID",
        exit_code: 3,
        data: {
          failure_code: "VERSION_NOT_READ",
          remediation: expectedAdvice,
        },
      })
    }
  })

  it("refuses removed measurement_policy.v1 across local-aa contracts, service, and CLI", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-local-aa-v1-"))
    roots.add(root)
    const v1Policy = {
      ...createProviderFixture().request.policy,
      schema: "goppi.measurement_policy.v1",
    }
    const v1AaAuthoring = {
      schema: "goppi.local_aa_pair_plan_authoring.v2",
      backend: "native",
      measurement_policy: v1Policy,
    }
    const dummyKey = new Uint8Array(32).fill(1)

    expect(() => calculateLocalAaAuthoringDigest(v1AaAuthoring)).toThrow(DocumentVersionError)
    expect(() =>
      createLocalAaPairPlan({
        authoring: v1AaAuthoring,
        approvedDraftDigest: `sha256:${"a".repeat(64)}`,
        integrityKey: dummyKey,
      }),
    ).toThrow(DocumentVersionError)
    expect(() =>
      createNativeAaPairPlan({
        authoring: v1AaAuthoring,
        approvedDraftDigest: `sha256:${"a".repeat(64)}`,
        integrityKey: dummyKey,
      }),
    ).toThrow(DocumentVersionError)
    expect(() => verifyLocalAaPairPlan(v1AaAuthoring, dummyKey)).toThrow(DocumentVersionError)
    await expect(
      runLocalAaPair({ projectRoot: root, plan: v1AaAuthoring, alias: "aa-v1" }),
    ).rejects.toMatchObject({
      code: "VERSION_NOT_READ",
      version: "goppi.measurement_policy.v1",
    })

    await writeFile(join(root, "aa-v1.json"), `${JSON.stringify(v1AaAuthoring)}\n`, {
      mode: 0o600,
    })
    let jsonOut = ""
    const jsonExit = await runAa(["--plan", "aa-v1.json", "--run", "aa-v1", "--json"], {
      cwd: root,
      stdout: (text) => {
        jsonOut += text
      },
    })
    expect(jsonExit).toBe(3)
    expect(JSON.parse(jsonOut)).toMatchObject({
      status: "refused",
      code: "VERSION_NOT_READ",
      remediation: "Read the run with goppi 0.0.6. For a new test, write the new policy.",
    })
    let humanOut = ""
    const humanExit = await runAa(["--plan", "aa-v1.json", "--run", "aa-v1", "--human"], {
      cwd: root,
      stdout: (text) => {
        humanOut += text
      },
    })
    expect(humanExit).toBe(3)
    expect(humanOut).toContain("VERSION_NOT_READ")
    expect(humanOut).toContain(
      "Read the run with goppi 0.0.6. For a new test, write the new policy.",
    )
  })

  it("ignores prototype-inherited schema and guards direct storage/preparation helpers", async () => {
    const inherited = Object.create({ schema: "goppi.measurement_policy.v1" }) as unknown
    expect(readRemovedDocumentVersion(inherited)).toBeUndefined()

    const root = await mkdtemp(join(tmpdir(), "goppi-direct-helpers-v1-"))
    roots.add(root)
    const removedDockerPlan = { schema: "goppi.local_docker_cycle_plan.v1" } as never
    const removedNativePlan = {
      schema: "goppi.local_native_cycle_plan.v1",
      measurement_policy: { schema: "goppi.measurement_policy.v1" },
    } as never
    const removedResult = { schema: "goppi.local_run_result.v2" }
    const dummyKey = new Uint8Array(32).fill(2)

    await expect(storeLocalDockerCyclePlan(root, removedDockerPlan)).rejects.toMatchObject({
      code: "VERSION_NOT_READ",
    })
    await expect(storeLocalNativeCyclePlan(root, removedNativePlan)).rejects.toMatchObject({
      code: "VERSION_NOT_READ",
    })
    await expect(storeLocalRunResult(root, removedResult, dummyKey)).rejects.toMatchObject({
      code: "VERSION_NOT_READ",
    })
    await expect(validateLocalDockerPlanResources(root, removedDockerPlan)).rejects.toMatchObject({
      code: "VERSION_NOT_READ",
    })
    await expect(
      prepareLocalDockerCycle({ projectRoot: root, plan: removedDockerPlan, runAlias: "direct-1" }),
    ).rejects.toMatchObject({ code: "VERSION_NOT_READ" })
    await expect(validateLocalNativePlanResources(root, removedNativePlan)).rejects.toMatchObject({
      code: "VERSION_NOT_READ",
    })
    await expect(
      prepareLocalNativeCycle({ projectRoot: root, plan: removedNativePlan, runAlias: "direct-2" }),
    ).rejects.toMatchObject({ code: "VERSION_NOT_READ" })

    const reservation = createLocalRunReservation({
      schema: "goppi.local_run_reservation.v3",
      alias: "direct-3",
      backend: "docker",
      plan_digest: `sha256:${"a".repeat(64)}`,
      execution_identity_digest: `sha256:${"b".repeat(64)}`,
      run_id: `sha256:${"c".repeat(64)}`,
      workspace_namespace: "d".repeat(64),
      baseline_snapshot_digest: `sha256:${"e".repeat(64)}`,
      candidate_snapshot_digest: `sha256:${"f".repeat(64)}`,
      result_contract: { schema: "goppi.local_run_result.v4", holdout_exposure: "prohibited" },
    })
    await expect(
      inspectLocalEvidenceSources({
        projectRoot: root,
        reservation: reservation as never,
        plan: removedDockerPlan,
        cycle: {} as never,
        key: dummyKey,
      }),
    ).rejects.toMatchObject({ code: "VERSION_NOT_READ" })
  })

  it("keeps still-supported PR 2 schemas allowed (only scheduled plans remain)", () => {
    for (const version of [
      "goppi.local_native_cycle_plan.v2",
      "goppi.local_native_cycle_plan_authoring.v2",
      "goppi.local_docker_cycle_plan.v5",
      "goppi.local_docker_cycle_plan_authoring.v5",
      "goppi.local_run_result.v4",
      "goppi.local_run_view.v6",
      "goppi.local_run_view.v7",
    ]) {
      expect(checkGoppiDocumentVersion({ version, action: "read" })).toEqual({
        kind: "allowed",
        version,
      })
    }
    expect(
      checkGoppiDocumentVersion({ version: "goppi.measurement_policy.v2", action: "read" }),
    ).toEqual({
      kind: "allowed",
      version: "goppi.measurement_policy.v2",
    })
  })
})
