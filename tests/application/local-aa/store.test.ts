import { chmod, mkdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  createLocalAaPairPlan,
  type LocalAaPairResultV1,
  sealLocalAaPairCompletion,
  sealLocalAaParsedOutcome,
} from "../../../src/application/local-aa/contracts.js"
import { LocalAaError } from "../../../src/application/local-aa/errors.js"
import { createLocalAaStore } from "../../../src/application/local-aa/store.js"
import {
  ProjectArtifactTooLargeError,
  ProjectReadBudgetExceededError,
} from "../../../src/project/artifacts.js"
import { createCompletedLocalAaFacts, createFrozenLocalAaEnrollment } from "./contract-fixtures.js"
import { createAaServiceFixture } from "./service-fixtures.js"

const KEY = Uint8Array.from({ length: 32 }, (_, index) => index)
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("local A/A authenticated store", () => {
  it("AA-STORE-001/008 stores and authenticates private immutable plan bytes", async () => {
    const { root, plan: authoring, authored } = await fixture()
    const plan = createLocalAaPairPlan({
      forSelfImprovementGate: true,
      authoring,
      approvedDraftDigest: authored.draft.content_digest,
      integrityKey: KEY,
    })
    const alias = "pair-alias-different-from-plan-id"
    expect(alias).not.toBe(plan.plan_id)
    const store = createLocalAaStore({
      projectRoot: root,
      alias,
      key: KEY,
      budget: metadataBudget(),
    })
    const denied = { code: "VERSION_ONLY_FOR_THE_GATE" }
    await expect(store.writePlan(plan)).rejects.toMatchObject(denied)
    await store.writePlan(plan, { forSelfImprovementGate: true })
    await store.writePlan(plan, { forSelfImprovementGate: true })
    await unlink(join(root, store.paths.gate))
    await expect(store.writePlan(plan, { forSelfImprovementGate: true })).rejects.toMatchObject(
      denied,
    )
    await expect(stat(join(root, store.paths.gate))).rejects.toMatchObject({ code: "ENOENT" })

    expect(await store.readPlan()).toEqual(plan)
    expect((await stat(join(root, store.paths.plan))).mode & 0o777).toBe(0o600)
    expect((await stat(join(root, store.paths.root))).mode & 0o777).toBe(0o700)
    await expect(
      createLocalAaStore({
        projectRoot: root,
        alias,
        key: Uint8Array.from(KEY, (byte) => byte ^ 0xff),
        budget: metadataBudget(),
      }).readPlan(),
    ).rejects.toMatchObject({ code: "LOCAL_AA_ARTIFACT_INVALID" })
  })

  it("AA-STORE-009 never replaces an existing non-identical artifact", async () => {
    const { root, plan: authoring, authored } = await fixture()
    const first = createLocalAaPairPlan({
      forSelfImprovementGate: true,
      authoring,
      approvedDraftDigest: authored.draft.content_digest,
      integrityKey: KEY,
    })
    const second = createLocalAaPairPlan({
      forSelfImprovementGate: true,
      authoring: { ...authoring, arm_order: ["candidate", "baseline"] },
      approvedDraftDigest: authored.draft.content_digest,
      integrityKey: KEY,
    })
    const store = createLocalAaStore({
      projectRoot: root,
      alias: authoring.plan_id,
      key: KEY,
      budget: metadataBudget(),
    })
    await store.writePlan(first, { forSelfImprovementGate: true })
    await expect(store.writePlan(second, { forSelfImprovementGate: true })).rejects.toMatchObject({
      code: "LOCAL_AA_IDENTITY_CONFLICT",
    })
    expect(await store.readPlan()).toEqual(first)
  })

  it("AA-CON-011 enforces per-file and shared metadata read ceilings", async () => {
    const { root, plan: authoring, authored } = await fixture()
    const plan = createLocalAaPairPlan({
      forSelfImprovementGate: true,
      authoring,
      approvedDraftDigest: authored.draft.content_digest,
      integrityKey: KEY,
    })
    const writer = createLocalAaStore({
      projectRoot: root,
      alias: authoring.plan_id,
      key: KEY,
      budget: metadataBudget(),
    })
    await writer.writePlan(plan, { forSelfImprovementGate: true })
    const bytes = Buffer.byteLength(await readFile(join(root, writer.paths.plan), "utf8"), "utf8")
    const bounded = createLocalAaStore({
      projectRoot: root,
      alias: authoring.plan_id,
      key: KEY,
      budget: { remainingBytes: bytes - 1 },
    })
    await expect(bounded.readPlan()).rejects.toBeInstanceOf(ProjectReadBudgetExceededError)

    const oversized = `${" ".repeat(1024 * 1024)}\n`
    await writeFile(join(root, writer.paths.plan), oversized, { mode: 0o600 })
    await chmod(join(root, writer.paths.plan), 0o600)
    await expect(writer.readPlan()).rejects.toBeInstanceOf(ProjectArtifactTooLargeError)
  })

  it("AA-FIN-005 rejects a completion authenticated under the wrong key", async () => {
    const { root, plan: authoring } = await fixture()
    const digest = `sha256:${"a".repeat(64)}`
    const completion = sealLocalAaPairCompletion(
      {
        schema: "goppi.local_aa_pair_completion.v1",
        alias: authoring.plan_id,
        aa_run_id: digest,
        plan_digest: digest,
        enrollment_digest: digest,
        result_digest: digest,
        state: "committed",
      },
      KEY,
    )
    const store = createLocalAaStore({
      projectRoot: root,
      alias: authoring.plan_id,
      key: KEY,
      budget: metadataBudget(),
    })
    await store.writeCompletion(completion)
    const path = join(root, store.paths.completion)
    const raw = JSON.parse(await readFile(path, "utf8"))
    raw.authentication_tag = `sha256:${"f".repeat(64)}`
    await writeFile(path, `${JSON.stringify(raw)}\n`, { mode: 0o600 })
    await chmod(path, 0o600)
    await expect(store.readCompletion()).rejects.toBeInstanceOf(LocalAaError)
  })

  it("AA-STORE-005/006/010 loads only exact authenticated facts in enrollment order", async () => {
    const { root } = await fixture()
    const { plan, enrollment } = createFrozenLocalAaEnrollment()
    const generated = createCompletedLocalAaFacts(
      enrollment,
      {
        baseline: enrollment.ordered_case_ids.map(() => true),
        candidate: enrollment.ordered_case_ids.map(() => true),
      },
      { exactExpectedIdentity: true },
    )
    const store = createLocalAaStore({
      projectRoot: root,
      alias: plan.plan_id,
      key: KEY,
      budget: metadataBudget(),
    })
    await store.writePlan(plan, { forSelfImprovementGate: true })
    await store.writeEnrollment(enrollment)
    for (const outcome of [...generated.parsedOutcomes].reverse())
      await store.writeParsedOutcome(outcome)
    for (const observation of [...generated.processObservations].reverse())
      await store.writeProcessObservation(observation)

    const facts = await store.loadFacts(plan, enrollment)
    expect(facts.processObservations).toEqual(generated.processObservations)
    expect(facts.parsedOutcomes).toEqual(generated.parsedOutcomes)

    const result = {
      alias: plan.plan_id,
      aa_run_id: enrollment.aa_run_id,
      plan_digest: plan.content_digest,
      enrollment_digest: enrollment.content_digest,
      process_observation_references: generated.processObservations.map((observation) => ({
        attempt_id: observation.receipt.attempt_id,
        observation_digest: observation.content_digest,
      })),
      parsed_outcome_references: generated.parsedOutcomes.map((outcome) => ({
        verifier_attempt_id: outcome.verifier_attempt_id,
        outcome_digest: outcome.content_digest,
      })),
    } as unknown as LocalAaPairResultV1
    expect(() => store.validateResultReferences(result, facts)).not.toThrow()

    const removed = generated.processObservations.at(-1)
    if (removed === undefined) throw new TypeError("fixture observation unavailable")
    await unlink(join(root, store.paths.root, "observations", `${removed.receipt.attempt_id}.json`))
    const removedOutcome = generated.parsedOutcomes.find(
      (outcome) => outcome.verifier_attempt_id === removed.receipt.attempt_id,
    )
    if (removedOutcome !== undefined)
      await unlink(
        join(root, store.paths.root, "outcomes", `${removedOutcome.verifier_attempt_id}.json`),
      )
    const shrunken = await store.loadFacts(plan, enrollment)
    expect(() => store.validateResultReferences(result, shrunken)).toThrow(
      "LOCAL_AA_HISTORY_INVALID",
    )
  })

  it("AA-STORE-007 rejects unexpected members without reading them as facts", async () => {
    const { root } = await fixture()
    const { plan, enrollment } = createFrozenLocalAaEnrollment()
    const store = createLocalAaStore({
      projectRoot: root,
      alias: plan.plan_id,
      key: KEY,
      budget: metadataBudget(),
    })
    const observations = join(root, store.paths.root, "observations")
    await mkdir(observations, { recursive: true, mode: 0o700 })
    await chmod(join(root, ".goppi/aa-pairs"), 0o700)
    await chmod(join(root, store.paths.root), 0o700)
    await writeFile(join(observations, "attacker-controlled.json"), "not json\n", { mode: 0o600 })
    await expect(store.loadFacts(plan, enrollment)).rejects.toMatchObject({
      code: "LOCAL_AA_HISTORY_INVALID",
    })
  })

  it("AA-STORE-007 treats absent observation directories as empty history", async () => {
    const { root } = await fixture()
    const { plan, enrollment } = createFrozenLocalAaEnrollment()
    const store = createLocalAaStore({
      projectRoot: root,
      alias: plan.plan_id,
      key: KEY,
      budget: metadataBudget(),
    })
    await expect(store.loadFacts(plan, enrollment)).resolves.toMatchObject({
      processObservations: [],
      parsedOutcomes: [],
    })
  })

  it("AA-STORE-004A rejects a re-signed parsed outcome with substituted public identity", async () => {
    const { root } = await fixture()
    const { plan, enrollment } = createFrozenLocalAaEnrollment()
    const generated = createCompletedLocalAaFacts(
      enrollment,
      {
        baseline: enrollment.ordered_case_ids.map(() => true),
        candidate: enrollment.ordered_case_ids.map(() => true),
      },
      { exactExpectedIdentity: true },
    )
    const verifier = generated.processObservations.find(
      (observation) => observation.operation === "verifier",
    )
    const outcome = generated.parsedOutcomes[0]
    if (verifier === undefined || outcome === undefined)
      throw new TypeError("fixture verifier evidence unavailable")
    const { content_digest: _digest, authentication_tag: _tag, ...payload } = outcome
    const substituted = sealLocalAaParsedOutcome(
      {
        ...payload,
        outcome: {
          ...payload.outcome,
          config_hash: `sha256:${"f".repeat(64)}`,
        },
      },
      KEY,
    )
    const store = createLocalAaStore({
      projectRoot: root,
      alias: plan.plan_id,
      key: KEY,
      budget: metadataBudget(),
    })
    await store.writeProcessObservation(verifier)
    await store.writeParsedOutcome(substituted)
    await expect(store.loadFacts(plan, enrollment)).rejects.toMatchObject({
      code: "LOCAL_AA_HISTORY_INVALID",
    })
  })
})

async function fixture() {
  const value = await createAaServiceFixture()
  roots.push(value.root)
  return value
}

function metadataBudget() {
  return { remainingBytes: 64 * 1024 * 1024 }
}
