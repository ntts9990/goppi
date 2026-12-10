import { createHash } from "node:crypto"
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, describe, expect, it, vi } from "vitest"
import type { ApplicationCommandRequest } from "../../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import { createLocalCommandPort } from "../../../src/application/live-execution/command.js"
import { sealLocalCommandOutcome } from "../../../src/application/local-command.js"

const resourceFailure = vi.hoisted(() => ({ fail: false, oversize: false }))
vi.mock("../../../src/operator-answer-exchange-resource.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../src/operator-answer-exchange-resource.js")>()
  return {
    ...actual,
    loadOperatorAnswerUme1SchemaBytes: async () => {
      if (resourceFailure.fail) throw new Error("packaged-resource-path-and-private-canary")
      const bytes = await actual.loadOperatorAnswerUme1SchemaBytes()
      return resourceFailure.oversize ? Buffer.concat([bytes, Buffer.from(" ")]) : bytes
    },
  }
})

import {
  exportReviewedAnswerAssessment,
  ReviewedAnswerExchangeExportResultSchema,
} from "../../../src/application/offline-assessment/reviewed-exchange-export.js"
import {
  parseReviewedAnswerSourceSalt,
  REVIEWED_ANSWER_EXCHANGE_ARTIFACT_NAMES,
  reviewedAnswerSourceCommitment,
  validateReviewedAnswerExchangeClosure,
} from "../../../src/application/offline-assessment/reviewed-exchange-profile.js"
import {
  prepareReviewedOfflineAssessment,
  reviewPreparedOfflineAssessment,
} from "../../../src/application/offline-assessment/reviewed-preparation.js"
import {
  assessReviewedOperatorAnswerSet,
  loadAuthenticatedReviewedAnswerExchangeSnapshot,
} from "../../../src/application/offline-assessment/service.js"
import { approveCanarySaltEvalset, canaryLocations, runCapturedCli } from "../split-salt-canary.js"
import { materializeLegacyOfflineAssessmentFixture } from "./legacy-fixture-helper.js"
import {
  completedSingleCaseDeclaration,
  createSingleCaseAssessmentFixture,
  SINGLE_CASE_ANSWER,
  SINGLE_CASE_ASSESSMENT_ID,
  singleCaseAuthoringSpec,
} from "./single-case-fixture.js"

const roots = new Set<string>()

afterEach(async () => {
  resourceFailure.fail = false
  resourceFailure.oversize = false
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("reviewed answer exchange authenticated export", () => {
  it("reports a missing pinned package resource separately before output reservation", async () => {
    const { root } = await completedAssessment()
    const parent = await temporary("goppi-reviewed-resource-failure-")
    const { outputRoot, sourceSaltOutput } = destinations(parent)
    resourceFailure.fail = true
    const failure = await exportReviewedAnswerAssessment({
      projectRoot: root,
      assessmentId: SINGLE_CASE_ASSESSMENT_ID,
      outputRoot,
      sourceSaltOutput,
    }).then(
      () => undefined,
      (cause: unknown) => cause,
    )
    expect(failure).toMatchObject({ code: "REVIEWED_ANSWER_EXPORT_RESOURCE_UNAVAILABLE" })
    expect(failure).not.toHaveProperty("cause")
    expect(JSON.stringify(failure)).not.toContain("packaged-resource-path-and-private-canary")
    await expect(lstat(outputRoot)).rejects.toMatchObject({ code: "ENOENT" })
    await expect(lstat(sourceSaltOutput)).rejects.toMatchObject({ code: "ENOENT" })

    const request = {
      schema: "goppi.command_request.v1",
      command: "assessment",
      args: [
        "export",
        "--assessment",
        SINGLE_CASE_ASSESSMENT_ID,
        "--output",
        outputRoot,
        "--source-salt-output",
        sourceSaltOutput,
      ],
      format: "json",
      host: { kind: "cli", trusted: true, has_ui: false },
      system: {
        cwd: root,
        env: {},
        node_version: process.versions.node,
        platform: process.platform,
      },
    } satisfies ApplicationCommandRequest
    const outcome = await createLocalCommandPort({})(request)
    expect(outcome).toMatchObject({
      status: "refused",
      code: "COMMAND_FAILED",
      data: { failure_code: "REVIEWED_ANSWER_EXPORT_RESOURCE_UNAVAILABLE" },
    })
    expect(JSON.stringify(outcome.data)).toContain("packaged pinned UME schema resource")
    expect(JSON.stringify(outcome.data)).not.toContain("Restore the reviewed assessment")
    await expect(lstat(outputRoot)).rejects.toMatchObject({ code: "ENOENT" })
    await expect(lstat(sourceSaltOutput)).rejects.toMatchObject({ code: "ENOENT" })
  }, 30_000)

  it("tells a person reading the export that the salt alone exposes a short answer", async () => {
    const { root } = await completedAssessment()
    const parent = await temporary("goppi-reviewed-export-human-")
    const { outputRoot, sourceSaltOutput } = destinations(parent)
    const humanRequest = {
      schema: "goppi.command_request.v1",
      command: "assessment",
      args: [
        "export",
        "--assessment",
        SINGLE_CASE_ASSESSMENT_ID,
        "--output",
        outputRoot,
        "--source-salt-output",
        sourceSaltOutput,
      ],
      format: "human",
      host: { kind: "cli", trusted: true, has_ui: false },
      system: {
        cwd: root,
        env: {},
        node_version: process.versions.node,
        platform: process.platform,
      },
    } satisfies ApplicationCommandRequest
    const outcome = sealLocalCommandOutcome(
      humanRequest,
      await createLocalCommandPort({})(humanRequest),
    )
    expect(outcome.status).toBe("success")
    const human = renderApplicationCommand(outcome)
    expect(human).toContain(
      "The salt is as sensitive as the answer: alone or with this exchange, it lets anyone test guesses about a short or templated answer. Never send it with the exchange; keep it with the retained answer for a reader authorized to see that answer.",
    )
    for (const path of [outputRoot, sourceSaltOutput]) expect(human).not.toContain(path)
  }, 30_000)

  it("loads the complete authenticated chain and publishes a private manifest-last closure", async () => {
    const { root } = await completedAssessment()
    const parent = await temporary("goppi-reviewed-export-")
    const { outputRoot, sourceSaltOutput } = destinations(parent)
    const written: string[] = []

    const fixedSalt = new Uint8Array(32).fill(7)
    const snapshot = await loadAuthenticatedReviewedAnswerExchangeSnapshot({
      projectRoot: root,
      assessmentId: SINGLE_CASE_ASSESSMENT_ID,
      sourceSalt: fixedSalt,
    })
    expect(snapshot).toMatchObject({
      assessment_id: SINGLE_CASE_ASSESSMENT_ID,
      terminal_status: "complete",
      case: { coordinate: { kind: "case", index: 0 }, disposition: "verifier_binary_true" },
      controls: { controls_matched: 2 },
      counts: { binary_true: 1 },
      review_declarations: {
        answer_review_required_scope: "complete_locally_authenticated_declaration",
        reviewer_identity_authenticated: false,
      },
      source: {
        commitment_profile: "salted_length_prefixed_sha256_v1",
        source_commitment: reviewedAnswerSourceCommitment(
          fixedSalt,
          Buffer.from(SINGLE_CASE_ANSWER),
        ),
      },
    })

    const result = await exportReviewedAnswerAssessment(
      { projectRoot: root, assessmentId: SINGLE_CASE_ASSESSMENT_ID, outputRoot, sourceSaltOutput },
      {
        beforeWrite: (name) => {
          written.push(name)
        },
      },
    )
    expect(ReviewedAnswerExchangeExportResultSchema.parse(result)).toEqual(result)
    expect(result).toMatchObject({
      schema: "goppi.reviewed_answer_exchange_export_result.v1",
      action: "export",
      status: "exported",
      terminal_status: "complete",
      subject_count: 1,
      verifier_process_starts: 0,
      model_or_provider_calls: 0,
      provider_credential_resolver_called: false,
      operational_effect_authorized: false,
      source_salt: "written_outside_exchange",
    })
    expect(written).toEqual(REVIEWED_ANSWER_EXCHANGE_ARTIFACT_NAMES)
    // The salt sits in its own private directory beside the exchange and commits to the answer.
    expect((await stat(sourceSaltOutput)).mode & 0o777).toBe(0o700)
    expect(await readdir(sourceSaltOutput)).toEqual(["source-salt.json"])
    const saltMetadata = await lstat(join(sourceSaltOutput, "source-salt.json"))
    expect(saltMetadata.mode & 0o777).toBe(0o600)
    expect(saltMetadata.nlink).toBe(1)
    const salt = parseReviewedAnswerSourceSalt(
      await readFile(join(sourceSaltOutput, "source-salt.json")),
    )
    expect(salt.source_commitment).toBe(result.source_binding.source_commitment)
    expect(reviewedAnswerSourceCommitment(salt.salt, Buffer.from(SINGLE_CASE_ANSWER))).toBe(
      result.source_binding.source_commitment,
    )
    expect(result.source_binding.source_commitment).not.toBe(snapshot.source.source_commitment)
    expect((await stat(outputRoot)).mode & 0o777).toBe(0o700)
    const artifacts = await Promise.all(
      REVIEWED_ANSWER_EXCHANGE_ARTIFACT_NAMES.map(async (name) => {
        const path = join(outputRoot, name)
        const metadata = await lstat(path)
        expect(metadata.isFile()).toBe(true)
        expect(metadata.nlink).toBe(1)
        expect(metadata.mode & 0o777).toBe(0o600)
        return { name, bytes: await readFile(path) }
      }),
    )
    expect(validateReviewedAnswerExchangeClosure(artifacts).manifest.content_digest).toBe(
      result.manifest_digest,
    )
    const publicBytes = Buffer.concat(artifacts.map(({ bytes }) => bytes)).toString("utf8")
    for (const canary of [
      SINGLE_CASE_ANSWER,
      "reviewer-one",
      root,
      "hmac-sha256:",
      createHash("sha256").update(SINGLE_CASE_ANSWER).digest("hex"),
      Buffer.from(salt.salt).toString("base64"),
      "source_byte_length",
    ])
      expect(publicBytes).not.toContain(canary)
    expect(result).not.toHaveProperty("output")
    expect(result).not.toHaveProperty("source_path")
  }, 30_000)

  it("keeps each assessment state's own code and writes nothing for it", async () => {
    const { root: readyRoot } = await createSingleCaseAssessmentFixture()
    roots.add(readyRoot)
    const historicalRoot = await materializeLegacyOfflineAssessmentFixture()
    roots.add(historicalRoot)
    const { root: damagedRoot } = await completedAssessment()
    await writeFile(
      join(damagedRoot, ".goppi/offline-assessments", SINGLE_CASE_ASSESSMENT_ID, "result.json"),
      "{}\n",
      { mode: 0o600 },
    )
    const { root: activityRoot } = await createSingleCaseAssessmentFixture()
    roots.add(activityRoot)
    await expect(
      assessReviewedOperatorAnswerSet({
        projectRoot: activityRoot,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
        testHooks: {
          afterIntent: () => {
            throw new Error("stop after authenticated intent")
          },
        },
      }),
    ).rejects.toMatchObject({ code: "OFFLINE_ASSESSMENT_ARTIFACT_INVALID" })
    const parent = await temporary("goppi-reviewed-refusal-")

    for (const [projectRoot, assessmentId, leaf, code] of [
      [readyRoot, SINGLE_CASE_ASSESSMENT_ID, "ready", "OFFLINE_ASSESSMENT_READY_NOT_EXECUTED"],
      [readyRoot, "absent-assessment", "absent", "OFFLINE_ASSESSMENT_NOT_FOUND"],
      [
        activityRoot,
        SINGLE_CASE_ASSESSMENT_ID,
        "activity-unknown",
        "OFFLINE_ASSESSMENT_ACTIVITY_UNKNOWN",
      ],
      [historicalRoot, "legacy-v1-terminal", "historical", "ASSESSMENT_EXPORT_UNSUPPORTED"],
      [damagedRoot, SINGLE_CASE_ASSESSMENT_ID, "damaged", "REVIEWED_ANSWER_EXPORT_SOURCE_INVALID"],
    ] as const) {
      const { outputRoot, sourceSaltOutput } = destinations(parent, leaf)
      await expect(
        exportReviewedAnswerAssessment({ projectRoot, assessmentId, outputRoot, sourceSaltOutput }),
      ).rejects.toMatchObject({ code })
      await expect(lstat(outputRoot)).rejects.toMatchObject({ code: "ENOENT" })
      await expect(lstat(sourceSaltOutput)).rejects.toMatchObject({ code: "ENOENT" })
    }
  }, 30_000)

  it("leaves only an invalid immutable prefix after interruption and requires a fresh path", async () => {
    const { root } = await completedAssessment()
    const parent = await temporary("goppi-reviewed-prefix-")
    const { outputRoot, sourceSaltOutput } = destinations(parent)
    const failure = await exportReviewedAnswerAssessment(
      { projectRoot: root, assessmentId: SINGLE_CASE_ASSESSMENT_ID, outputRoot, sourceSaltOutput },
      {
        beforeWrite: (name) => {
          if (name === "manifest.json") throw new Error("private-declaration-and-path-canary")
        },
      },
    ).then(
      () => undefined,
      (cause: unknown) => cause,
    )
    expect(failure).toMatchObject({ code: "REVIEWED_ANSWER_EXPORT_OUTPUT_INVALID" })
    expect(failure).not.toHaveProperty("cause")
    expect(JSON.stringify(failure)).not.toContain("private-declaration-and-path-canary")
    expect((await readdir(outputRoot)).sort()).toEqual(
      REVIEWED_ANSWER_EXCHANGE_ARTIFACT_NAMES.slice(0, -1).toSorted(),
    )
    expect(await readdir(sourceSaltOutput)).toEqual(["source-salt.json"])
    await expect(
      exportReviewedAnswerAssessment({
        projectRoot: root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
        outputRoot,
        sourceSaltOutput: join(parent, "fresh-salt"),
      }),
    ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_EXPORT_OUTPUT_INVALID" })
    await expect(lstat(join(parent, "fresh-salt"))).rejects.toMatchObject({ code: "ENOENT" })
  }, 30_000)

  it("refuses a replaced output directory instead of reporting a split closure as exported", async () => {
    const { root } = await completedAssessment()
    const parent = await temporary("goppi-reviewed-directory-race-")
    const { outputRoot, sourceSaltOutput } = destinations(parent)
    const displaced = join(parent, "displaced")
    await expect(
      exportReviewedAnswerAssessment(
        {
          projectRoot: root,
          assessmentId: SINGLE_CASE_ASSESSMENT_ID,
          outputRoot,
          sourceSaltOutput,
        },
        {
          beforeWrite: async (name) => {
            if (name !== "evidence-result.json") return
            await rename(outputRoot, displaced)
            await mkdir(outputRoot, { mode: 0o700 })
          },
        },
      ),
    ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_EXPORT_OUTPUT_INVALID" })
    expect(await readdir(displaced)).toEqual(["assessment.json"])
    expect(await readdir(outputRoot)).toEqual([])
  }, 30_000)

  it("does not publish the manifest after a member loses its private mode", async () => {
    const { root } = await completedAssessment()
    const parent = await temporary("goppi-reviewed-mode-race-")
    const { outputRoot, sourceSaltOutput } = destinations(parent)
    await expect(
      exportReviewedAnswerAssessment(
        {
          projectRoot: root,
          assessmentId: SINGLE_CASE_ASSESSMENT_ID,
          outputRoot,
          sourceSaltOutput,
        },
        {
          beforeWrite: async (name) => {
            if (name === "evidence-result.json")
              await chmod(join(outputRoot, "assessment.json"), 0o644)
          },
        },
      ),
    ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_EXPORT_OUTPUT_INVALID" })
    expect((await lstat(join(outputRoot, "assessment.json"))).mode & 0o777).toBe(0o644)
    await expect(lstat(join(outputRoot, "manifest.json"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  }, 30_000)

  it("refuses mutable-parent symlinks and a raced leaf without following or replacing them", async () => {
    const { root } = await completedAssessment()
    const parent = await temporary("goppi-reviewed-path-")
    const realParent = join(parent, "real")
    await chmod(parent, 0o700)
    await mkdir(realParent, { mode: 0o700 })
    const linkedParent = join(parent, "linked")
    await symlink(realParent, linkedParent)
    await expect(
      exportReviewedAnswerAssessment({
        projectRoot: root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
        outputRoot: join(linkedParent, "exchange"),
        sourceSaltOutput: join(parent, "linked-salt"),
      }),
    ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_EXPORT_OUTPUT_INVALID" })
    await expect(lstat(join(realParent, "exchange"))).rejects.toMatchObject({ code: "ENOENT" })

    const racedOutput = join(parent, "raced")
    await expect(
      exportReviewedAnswerAssessment(
        {
          projectRoot: root,
          assessmentId: SINGLE_CASE_ASSESSMENT_ID,
          outputRoot: racedOutput,
          sourceSaltOutput: join(parent, "raced-salt"),
        },
        {
          beforeWrite: async (name) => {
            if (name === "assessment.json")
              await symlink("../outside-canary", join(racedOutput, name))
          },
        },
      ),
    ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_EXPORT_OUTPUT_INVALID" })
    expect(await readlink(join(racedOutput, "assessment.json"))).toBe("../outside-canary")

    const hardlinkSeed = join(parent, "hardlink-seed")
    await writeFile(hardlinkSeed, "private-hardlink-canary", { mode: 0o600 })
    const hardlinkOutput = join(parent, "hardlink-raced")
    await expect(
      exportReviewedAnswerAssessment(
        {
          projectRoot: root,
          assessmentId: SINGLE_CASE_ASSESSMENT_ID,
          outputRoot: hardlinkOutput,
          sourceSaltOutput: join(parent, "hardlink-salt"),
        },
        {
          beforeWrite: async (name) => {
            if (name === "assessment.json") await link(hardlinkSeed, join(hardlinkOutput, name))
          },
        },
      ),
    ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_EXPORT_OUTPUT_INVALID" })
    expect(await readFile(hardlinkSeed, "utf8")).toBe("private-hardlink-canary")

    const nonregularOutput = join(parent, "nonregular-raced")
    await expect(
      exportReviewedAnswerAssessment(
        {
          projectRoot: root,
          assessmentId: SINGLE_CASE_ASSESSMENT_ID,
          outputRoot: nonregularOutput,
          sourceSaltOutput: join(parent, "nonregular-salt"),
        },
        {
          beforeWrite: async (name) => {
            if (name === "assessment.json")
              await mkdir(join(nonregularOutput, name), { mode: 0o700 })
          },
        },
      ),
    ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_EXPORT_OUTPUT_INVALID" })
    expect((await lstat(join(nonregularOutput, "assessment.json"))).isDirectory()).toBe(true)
  }, 30_000)

  it("classifies an exchange member over its bound as a failed command, not invalid input", async () => {
    const { root } = await completedAssessment()
    const parent = await temporary("goppi-reviewed-limit-")
    const { outputRoot, sourceSaltOutput } = destinations(parent)
    resourceFailure.oversize = true
    const outcome = await createLocalCommandPort({})({
      schema: "goppi.command_request.v1",
      command: "assessment",
      args: [
        "export",
        "--assessment",
        SINGLE_CASE_ASSESSMENT_ID,
        "--output",
        outputRoot,
        "--source-salt-output",
        sourceSaltOutput,
      ],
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
      code: "COMMAND_FAILED",
      data: { failure_code: "REVIEWED_ANSWER_EXPORT_LIMIT_EXCEEDED" },
    })
    await expect(lstat(outputRoot)).rejects.toMatchObject({ code: "ENOENT" })
    await expect(lstat(sourceSaltOutput)).rejects.toMatchObject({ code: "ENOENT" })
  }, 30_000)

  it("reports a damaged historical record as damaged, not as the other format", async () => {
    const historicalRoot = await materializeLegacyOfflineAssessmentFixture()
    roots.add(historicalRoot)
    // A missing row passes the layout check, so only the historical record's own inspection
    // can find the damage.
    await rm(join(historicalRoot, ".goppi/offline-assessments/legacy-v1-terminal/rows/0004.json"))
    const parent = await temporary("goppi-reviewed-damaged-historical-")
    await expect(
      exportReviewedAnswerAssessment({
        projectRoot: historicalRoot,
        assessmentId: "legacy-v1-terminal",
        ...destinations(parent),
      }),
    ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_EXPORT_SOURCE_INVALID" })
  }, 30_000)

  it("refuses a member changed after its read-back even once the manifest is written", async () => {
    const { root } = await completedAssessment()
    const parent = await temporary("goppi-reviewed-late-change-")
    const { outputRoot, sourceSaltOutput } = destinations(parent)
    await expect(
      exportReviewedAnswerAssessment(
        {
          projectRoot: root,
          assessmentId: SINGLE_CASE_ASSESSMENT_ID,
          outputRoot,
          sourceSaltOutput,
        },
        {
          beforeWrite: async (name) => {
            if (name === "manifest.json")
              await chmod(join(outputRoot, "evidence-result.json"), 0o644)
          },
        },
      ),
    ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_EXPORT_OUTPUT_INVALID" })
  }, 30_000)

  it("refuses a salt file that loses its private mode before the exchange is written", async () => {
    const { root } = await completedAssessment()
    const parent = await temporary("goppi-reviewed-salt-mode-")
    const { outputRoot, sourceSaltOutput } = destinations(parent)
    await expect(
      exportReviewedAnswerAssessment(
        {
          projectRoot: root,
          assessmentId: SINGLE_CASE_ASSESSMENT_ID,
          outputRoot,
          sourceSaltOutput,
        },
        {
          afterSourceSaltWrite: () => chmod(join(sourceSaltOutput, "source-salt.json"), 0o644),
        },
      ),
    ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_EXPORT_SALT_OUTPUT_INVALID" })
    await expect(lstat(outputRoot)).rejects.toMatchObject({ code: "ENOENT" })
  }, 30_000)

  it("leaves nothing for an unwritable exchange parent or one entry named twice", async () => {
    const { root } = await completedAssessment()
    const parent = await realpath(await temporary("goppi-reviewed-one-entry-"))
    const locked = join(parent, "locked")
    await mkdir(locked, { mode: 0o500 })
    await expect(
      exportReviewedAnswerAssessment({
        projectRoot: root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
        outputRoot: join(locked, "exchange"),
        sourceSaltOutput: join(parent, "locked-salt"),
      }),
    ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_EXPORT_OUTPUT_INVALID" })
    await expect(lstat(join(parent, "locked-salt"))).rejects.toMatchObject({ code: "ENOENT" })
    await chmod(locked, 0o700)

    const aliases: [string, string][] = []
    await writeFile(join(parent, "Probe"), "")
    if (
      await lstat(join(parent, "probe")).then(
        () => true,
        () => false,
      )
    )
      aliases.push([join(parent, "CaseExchange"), join(parent, "caseexchange")])
    if (process.platform === "darwin")
      aliases.push([join(parent, "same"), `/System/Volumes/Data${join(parent, "same")}`])
    for (const [outputRoot, sourceSaltOutput] of aliases) {
      await expect(
        exportReviewedAnswerAssessment({
          projectRoot: root,
          assessmentId: SINGLE_CASE_ASSESSMENT_ID,
          outputRoot,
          sourceSaltOutput,
        }),
      ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_EXPORT_SALT_OUTPUT_INVALID" })
      await expect(lstat(outputRoot)).rejects.toMatchObject({ code: "ENOENT" })
    }
    expect((await readdir(parent)).sort()).toEqual(["Probe", "locked"])
  }, 30_000)

  it("exports an answer whose case review was reused from an earlier assessment", async () => {
    const { root } = await completedAssessment()
    const secondId = "reviewed-assessment-two"
    await writeFile(join(root, "answers/second.txt"), SINGLE_CASE_ANSWER, { mode: 0o600 })
    const prepared = await prepareReviewedOfflineAssessment({
      projectRoot: root,
      assessmentId: secondId,
      caseSpec: singleCaseAuthoringSpec(
        await readFile(
          join(dirname(fileURLToPath(import.meta.url)), "fixtures/single-case-verifier.cjs"),
          "utf8",
        ),
      ),
      finalAnswerPath: "answers/second.txt",
      resources: {
        workload_timeout_ms: 5_000,
        termination_grace_ms: 1_000,
        stdout_bytes: 64 * 1024,
        stderr_bytes: 64 * 1024,
      },
      producerClaim: { id: "operator-result", version: "v1" },
    })
    const review = await reviewPreparedOfflineAssessment({
      projectRoot: root,
      assessmentId: secondId,
      declaration: {
        ...(await completedSingleCaseDeclaration(root, prepared.declaration_template_path)),
        reviewer_id: "reviewer-two",
        reviewed_at: "2026-11-03T02:00:00.000Z",
        instructions_and_private_material_reviewed: false,
        controls_reviewed: false,
        verifier_source_reviewed: false,
        source_claims_reviewed: false,
      },
    })
    expect(review.case_review).toMatchObject({ reused: true })
    await assessReviewedOperatorAnswerSet({ projectRoot: root, assessmentId: secondId })
    const parent = await temporary("goppi-reviewed-reused-")
    await expect(
      exportReviewedAnswerAssessment({
        projectRoot: root,
        assessmentId: secondId,
        ...destinations(parent),
      }),
    ).resolves.toMatchObject({
      status: "exported",
      assessment_id: secondId,
      case_inventory_review_local_authentication: "checked_existing_key",
    })
  }, 60_000)

  it("refuses an unusable salt destination before writing anything", async () => {
    const { root } = await completedAssessment()
    const parent = await temporary("goppi-reviewed-salt-output-")
    const outputRoot = join(parent, "exchange")
    const occupied = join(parent, "occupied")
    await mkdir(occupied, { mode: 0o700 })
    for (const sourceSaltOutput of [
      "relative-salt",
      `${parent}/sub/../salt`,
      outputRoot,
      join(outputRoot, "salt"),
      occupied,
      join(root, "salt-inside-project"),
      join(root, ".goppi", "salt"),
    ]) {
      await expect(
        exportReviewedAnswerAssessment({
          projectRoot: root,
          assessmentId: SINGLE_CASE_ASSESSMENT_ID,
          outputRoot,
          sourceSaltOutput,
        }),
      ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_EXPORT_SALT_OUTPUT_INVALID" })
      await expect(lstat(outputRoot)).rejects.toMatchObject({ code: "ENOENT" })
    }
    expect(await readdir(occupied)).toEqual([])
    await expect(lstat(join(root, "salt-inside-project"))).rejects.toMatchObject({ code: "ENOENT" })
  }, 30_000)

  it.runIf(process.platform === "darwin")(
    "refuses a firmlink alias of the project for either destination",
    async () => {
      const { root } = await completedAssessment()
      const canonicalRoot = await realpath(root)
      const alias = `/System/Volumes/Data${canonicalRoot}`
      expect((await stat(alias)).ino).toBe((await stat(canonicalRoot)).ino)
      const parent = await temporary("goppi-reviewed-firmlink-")
      const inside = join(alias, ".goppi", "offline-assessments", "aliased-exchange")
      await expect(
        exportReviewedAnswerAssessment({
          projectRoot: root,
          assessmentId: SINGLE_CASE_ASSESSMENT_ID,
          outputRoot: inside,
          sourceSaltOutput: join(parent, "salt"),
        }),
      ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_EXPORT_OUTPUT_INVALID" })
      await expect(
        exportReviewedAnswerAssessment({
          projectRoot: root,
          assessmentId: SINGLE_CASE_ASSESSMENT_ID,
          outputRoot: join(parent, "exchange"),
          sourceSaltOutput: join(alias, "aliased-salt"),
        }),
      ).rejects.toMatchObject({ code: "REVIEWED_ANSWER_EXPORT_SALT_OUTPUT_INVALID" })
      await expect(
        lstat(join(canonicalRoot, ".goppi/offline-assessments/aliased-exchange")),
      ).rejects.toMatchObject({
        code: "ENOENT",
      })
      await expect(lstat(join(canonicalRoot, "aliased-salt"))).rejects.toMatchObject({
        code: "ENOENT",
      })
    },
    30_000,
  )
})

describe("reviewed answer exchange and the evaluation-set split salt", () => {
  it("never reads an approved evaluation set, so its salt stays out of the exchange", async () => {
    const salt = "split-salt-canary-3c8f05a1e6d24b97"
    const { root } = await completedAssessment()
    await approveCanarySaltEvalset(root, salt)
    expect(await canaryLocations(join(root, ".goppi/evalset/approved"), salt)).not.toEqual([])
    const parent = await temporary("goppi-reviewed-salt-canary-")

    const runs = []
    for (const format of ["--json", "--human"]) {
      const { outputRoot, sourceSaltOutput } = destinations(parent, `exchange${format}`)
      runs.push(
        await runCapturedCli(
          [
            "assessment",
            "export",
            "--assessment",
            SINGLE_CASE_ASSESSMENT_ID,
            "--output",
            outputRoot,
            "--source-salt-output",
            sourceSaltOutput,
            format,
          ],
          root,
        ),
      )
    }

    expect(runs.map(({ exit }) => exit)).toEqual([0, 0])
    for (const { stdout, stderr } of runs) expect(`${stdout}${stderr}`).not.toContain(salt)
    expect(await readdir(parent)).toHaveLength(4)
    expect(await canaryLocations(parent, salt)).toEqual([])
  }, 30_000)
})

async function completedAssessment() {
  const fixture = await createSingleCaseAssessmentFixture()
  roots.add(fixture.root)
  await assessReviewedOperatorAnswerSet({
    projectRoot: fixture.root,
    assessmentId: SINGLE_CASE_ASSESSMENT_ID,
  })
  return fixture
}

async function temporary(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.add(root)
  return root
}

function destinations(parent: string, leaf = "exchange") {
  return { outputRoot: join(parent, leaf), sourceSaltOutput: join(parent, `${leaf}-salt`) }
}
