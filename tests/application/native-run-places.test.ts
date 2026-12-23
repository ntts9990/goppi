import { access, mkdir, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { executeBaselineDiscovery } from "../../src/application/baseline-discovery/service.js"
import { checkPreparedBaselineVerifierControls } from "../../src/application/baseline-discovery/verifier-control-service.js"
import { assessReviewedOperatorAnswerSet } from "../../src/application/offline-assessment/service.js"
import { createLocalNativeExecutor } from "../../src/runtime/native-executor.js"
import { prepareDeterministicBaseline } from "./baseline-discovery-fixture.js"
import {
  createSingleCaseAssessmentFixture,
  SINGLE_CASE_ASSESSMENT_ID,
} from "./offline-assessment/single-case-fixture.js"

const place = vi.hoisted(() => ({ usable: true }))
vi.mock("../../src/runtime/native-run-directory.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/runtime/native-run-directory.js")>()
  return {
    ...actual,
    locateNativeRunRoot: async (projectRoot: string) => {
      if (!place.usable) throw new actual.NativeRunDirectoryError()
      return actual.locateNativeRunRoot(projectRoot)
    },
  }
})

const roots: string[] = []
afterEach(async () => {
  place.usable = true
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const REFUSED = { code: "RUN_DIRECTORY_UNAVAILABLE" }

describe("a command that uses something up before its first native process", () => {
  it("keeps the one-use grant of a baseline when no directory can hold a run", async () => {
    // Given
    const { fixture, execution } = await prepareDeterministicBaseline("places")
    roots.push(fixture.root)
    place.usable = false
    // When
    await expect(executeBaselineDiscovery(execution)).rejects.toMatchObject(REFUSED)
    // Then: the same command runs after a place was made
    await expect(
      access(join(fixture.root, ".goppi/baseline-discoveries/places/grant-consumption.json")),
    ).rejects.toMatchObject({ code: "ENOENT" })
    place.usable = true
    expect(await executeBaselineDiscovery(execution)).toMatchObject({ status: "complete" })
  }, 60_000)

  it("stores a partial baseline when the place goes away after the grant was used", async () => {
    // Given
    const { fixture, execution } = await prepareDeterministicBaseline("gone")
    roots.push(fixture.root)
    // When
    const result = await executeBaselineDiscovery({
      ...execution,
      createExecutor: (input) => {
        const executor = createLocalNativeExecutor(input)
        place.usable = false
        return executor
      },
    })
    // Then
    expect(result).toMatchObject({ status: "partial", terminal_reason: "partial" })
  }, 60_000)

  it("keeps a verifier check free when no directory can hold a run", async () => {
    // Given
    const { fixture, preparation } = await prepareDeterministicBaseline("controls")
    roots.push(fixture.root)
    const caseId = preparation.approved.explore_case_ids[0]
    const specPath = ".goppi/authoring/places-controls.json"
    await mkdir(dirname(join(fixture.root, specPath)), { recursive: true, mode: 0o700 })
    await writeFile(
      join(fixture.root, specPath),
      JSON.stringify({
        schema: "goppi.baseline_verifier_control_suite.v1",
        suite_id: "places",
        controls: [true, false].map((value) => ({
          control_id: `known-${value}`,
          case_id: caseId,
          assistant_output: `${value}-answer`,
          expected_outcome: { kind: "binary", value },
        })),
      }),
      { mode: 0o600 },
    )
    const check = () =>
      checkPreparedBaselineVerifierControls({
        projectRoot: fixture.root,
        alias: "controls",
        specPath,
      })
    place.usable = false
    // When
    await expect(check()).rejects.toMatchObject(REFUSED)
    // Then
    const suite = ".goppi/baseline-discoveries/controls/verifier-controls/places"
    await expect(access(join(fixture.root, suite, "intent.json"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    place.usable = true
    expect(await check()).toMatchObject({ execution_status: "completed" })
  }, 60_000)

  it("keeps an answer assessment free when no directory can hold a run", async () => {
    // Given
    const { root } = await createSingleCaseAssessmentFixture()
    roots.push(root)
    const assess = () =>
      assessReviewedOperatorAnswerSet({
        projectRoot: root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
      })
    place.usable = false
    // When
    await expect(assess()).rejects.toMatchObject(REFUSED)
    // Then
    place.usable = true
    expect(await assess()).toMatchObject({ assessment: { terminal_status: "complete" } })
  }, 60_000)
})
