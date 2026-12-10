import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import { authorReviewedOfflineAssessmentFromComponents } from "../../src/application/offline-assessment/component-authoring.js"
import {
  captureReviewedFinalAnswer,
  prepareReviewedOfflineAssessment,
  reviewPreparedOfflineAssessment,
} from "../../src/application/offline-assessment/reviewed-preparation.js"
import { authorCaseInventory } from "../../src/case-inventory/authoring.js"
import { createCaseInventoryStore } from "../../src/case-inventory/storage.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"

const roots = new Set<string>()
const identityHex = "53ea62ec711b6dfa35d65fa5479e54441ba203a484ee7583e6ed34ac2a106467"
const identity = {
  inventoryId: `authored-${identityHex}`,
  caseId: `case-${identityHex}`,
  verifierId: `authored-verifier-${identityHex}`,
  positiveControlId: `pass-${identityHex}`,
  negativeControlId: `fail-${identityHex}`,
}
const componentText = {
  instruction: "\uFEFFInstruction 한글\r\nline 2\r\n",
  privateMaterial: "PRIVATE-SENTINEL-Ω\r\n",
  verifier: "\uFEFFverifier\r\n",
  positiveControl: "yes\r\n",
  negativeControl: "no\r\n",
  answer: "subject answer\r\n",
}
const resources = {
  workload_timeout_ms: 1_000,
  termination_grace_ms: 1_000,
  stdout_bytes: 64 * 1024,
  stderr_bytes: 64 * 1024,
}
const producerClaim = { id: "operator-result", version: "v1" }

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("assessment component authoring", () => {
  it("pins the fixed-key identity vector and preserves exact decoded BOM, Unicode, and CRLF text", async () => {
    const fixture = await componentProject({ fixedKey: true })

    const result = await author(fixture.root)

    expect(result.caseSpecPath).toBe(`.goppi/authoring/case-inventory-${identity.inventoryId}.json`)
    expect(result.prepared).toMatchObject({
      assessment_id: "assessment-one",
      inventory_id: identity.inventoryId,
      ready_for_assessment: false,
      assessment_started: false,
    })
    const spec = await readSpec(fixture.root, result.caseSpecPath)
    expect(spec).toMatchObject({
      schema: "goppi.case_inventory_authoring_spec.v1",
      inventory_id: identity.inventoryId,
      classification: "curated_development",
      verifier: {
        verifier_id: identity.verifierId,
        outcome: "binary",
        protocol: "json_stdio_assessment_v1",
        verifier_body: componentText.verifier,
      },
      cases: [
        {
          case_id: identity.caseId,
          family: "operator-authored",
          source_group: null,
          source: { kind: "manual", reference: "manual:component-files" },
          instruction: componentText.instruction,
          private_material: componentText.privateMaterial,
          controls: [
            {
              control_id: identity.positiveControlId,
              expected_binary: true,
              assistant_output: componentText.positiveControl,
            },
            {
              control_id: identity.negativeControlId,
              expected_binary: false,
              assistant_output: componentText.negativeControl,
            },
          ],
        },
      ],
    })
    expect(spec.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u)
  })

  it("is idempotent and reuses the first timestamp for the same assessment and components", async () => {
    const fixture = await componentProject()
    const first = await author(fixture.root)
    const firstBytes = await readFile(join(fixture.root, first.caseSpecPath), "utf8")

    const retry = await author(fixture.root)

    expect(retry).toEqual(first)
    await expect(readFile(join(fixture.root, retry.caseSpecPath), "utf8")).resolves.toBe(firstBytes)
  })

  it("reuses one pending case spec and authenticated inventory for a different answer", async () => {
    const fixture = await componentProject()
    const first = await author(fixture.root)
    await writeComponent(fixture.root, "components/second-answer.txt", "another answer\n")

    const second = await author(fixture.root, {
      assessmentId: "assessment-two",
      finalAnswerPath: "components/second-answer.txt",
    })

    expect(second.caseSpecPath).toBe(first.caseSpecPath)
    expect(second.prepared.inventory_id).toBe(first.prepared.inventory_id)
    expect(second.prepared.assessment_id).toBe("assessment-two")
    expect(second.prepared.worksheet_path).not.toBe(first.prepared.worksheet_path)
    expect((await readSpec(fixture.root, second.caseSpecPath)).created_at).toBe(
      (await readSpec(fixture.root, first.caseSpecPath)).created_at,
    )
  })

  it("reuses one reviewed case spec and authenticated inventory for a different answer", async () => {
    const fixture = await componentProject()
    const first = await author(fixture.root)
    await approve(fixture.root, first)
    await writeComponent(fixture.root, "components/second-answer.txt", "another answer\n")

    const second = await author(fixture.root, {
      assessmentId: "assessment-two",
      finalAnswerPath: "components/second-answer.txt",
    })

    expect(second.caseSpecPath).toBe(first.caseSpecPath)
    expect(second.prepared.inventory_id).toBe(first.prepared.inventory_id)
    expect(second.prepared.assessment_id).toBe("assessment-two")
    expect(second.prepared.worksheet_path).not.toBe(first.prepared.worksheet_path)
    expect((await readSpec(fixture.root, second.caseSpecPath)).created_at).toBe(
      (await readSpec(fixture.root, first.caseSpecPath)).created_at,
    )
  })

  it("refuses to recreate a missing spec after its authenticated worksheet and inventory are bound", async () => {
    const fixture = await componentProject()
    const first = await author(fixture.root)
    await rm(join(fixture.root, first.caseSpecPath))

    await expect(author(fixture.root)).rejects.toBeDefined()

    await expectPathMissing(fixture.root, first.caseSpecPath)
    await expect(
      readFile(join(fixture.root, first.prepared.worksheet_path), "utf8"),
    ).resolves.toContain('"status":"pending_human_review"')
  })

  it("refuses a same-identity authenticated inventory with a different timestamp before worksheet publication", async () => {
    const fixture = await componentProject({ fixedKey: true })
    const key = await loadLocalIntegrityKey(fixture.root, { create: false })
    const conflicting = authorCaseInventory(fixedVectorSpec("2020-01-01T00:00:00.000Z"), key)
    await createCaseInventoryStore({
      projectRoot: fixture.root,
      key,
      budget: readBudget(),
    }).writeInventory(conflicting)
    const specPath = `.goppi/authoring/case-inventory-${identity.inventoryId}.json`
    await mkdir(join(fixture.root, ".goppi/authoring"), { recursive: true, mode: 0o700 })
    await writeFile(
      join(fixture.root, specPath),
      `${canonicalJson(fixedVectorSpec("2021-01-01T00:00:00.000Z"))}\n`,
      { mode: 0o600 },
    )

    await expect(author(fixture.root, { assessmentId: "timestamp-conflict" })).rejects.toBeDefined()

    await expectPathMissing(
      fixture.root,
      ".goppi/authoring/offline-assessment-review-timestamp-conflict.json",
    )
    await expect(readSpec(fixture.root, specPath)).resolves.toMatchObject({
      created_at: "2021-01-01T00:00:00.000Z",
    })
  })

  it("preserves a malformed case-spec occupant and publishes no assessment state", async () => {
    const fixture = await componentProject({ fixedKey: true })
    const occupantPath = `.goppi/authoring/case-inventory-${identity.inventoryId}.json`
    await mkdir(join(fixture.root, ".goppi/authoring"), { recursive: true, mode: 0o700 })
    await writeFile(join(fixture.root, occupantPath), "{malformed\n", { mode: 0o600 })
    const before = await privateTree(fixture.root)

    await expect(author(fixture.root)).rejects.toBeDefined()

    expect(await privateTree(fixture.root)).toEqual(before)
    await expect(readFile(join(fixture.root, occupantPath), "utf8")).resolves.toBe("{malformed\n")
  })

  it.each([
    {
      label: "an invalid blank instruction",
      arrange: async (root: string) => writeComponent(root, "components/instruction.txt", " \r\n"),
    },
    {
      label: "a linked component",
      arrange: async (root: string) => {
        await rm(join(root, "components/verifier.txt"))
        await symlink("instruction.txt", join(root, "components/verifier.txt"))
      },
    },
    {
      label: "an oversized verifier",
      arrange: async (root: string) =>
        writeComponent(root, "components/verifier.txt", "v".repeat(65_537)),
    },
    {
      label: "invalid UTF-8",
      arrange: async (root: string) =>
        writeComponent(root, "components/private.txt", Buffer.from([0xc3, 0x28])),
    },
  ])("rejects $label with no .goppi side effects", async ({ arrange }) => {
    const fixture = await componentProject()
    await arrange(fixture.root)

    await expect(author(fixture.root)).rejects.toBeDefined()

    await expectPathMissing(fixture.root, ".goppi")
  })

  it("rejects a closure-overflowing case before creating a key or immutable spec", async () => {
    const fixture = await componentProject()
    await Promise.all([
      writeComponent(fixture.root, "components/instruction.txt", "i"),
      writeComponent(fixture.root, "components/private.txt", "\0".repeat(1_048_576)),
      writeComponent(fixture.root, "components/verifier.txt", "v"),
      writeComponent(fixture.root, "components/pass.txt", "\0".repeat(349_350)),
      writeComponent(fixture.root, "components/fail.txt", "f"),
    ])

    await expect(author(fixture.root)).rejects.toThrow("CASE_INVENTORY_ARTIFACT_TOO_LARGE")

    await expectPathMissing(fixture.root, ".goppi/local-integrity/key.json")
    await expectPathMissing(fixture.root, ".goppi/authoring")
  })

  it("converges concurrent identical calls on one immutable result", async () => {
    const fixture = await componentProject()

    const results = await Promise.all([author(fixture.root), author(fixture.root)])

    expect(results[1]).toEqual(results[0])
    const inventories = await readdir(join(fixture.root, ".goppi/case-inventory/by-id"))
    expect(inventories).toEqual([results[0].prepared.inventory_id])
  })

  it("shares one writer for concurrent identical operations", async () => {
    const fixture = await componentProject()
    let writerCalls = 0
    const entered = deferred()
    const held = deferred()
    const observed = deferred()
    const beforeAssessmentWriters = async () => {
      writerCalls += 1
      if (writerCalls > 1) throw new Error("SECOND_ASSESSMENT_WRITER_ENTERED")
      entered.resolve()
      await held.promise
    }

    const first = author(fixture.root, { testHooks: { beforeAssessmentWriters } })
    await entered.promise
    const second = author(fixture.root, {
      testHooks: {
        beforeAssessmentWriters,
        afterFlightObserved: (relation) => {
          expect(relation).toBe("same")
          observed.resolve()
        },
      },
    })
    await observed.promise
    held.resolve()
    const results = await Promise.all([first, second])

    expect(results[1]).toBe(results[0])
    expect(writerCalls).toBe(1)
  })

  it("serializes a different answer and preserves the durable immutable conflict", async () => {
    const fixture = await componentProject()
    await writeComponent(fixture.root, "components/second-answer.txt", "another answer\n")
    const entered = deferred()
    const held = deferred()
    const observed = deferred()
    const first = author(fixture.root, {
      testHooks: {
        beforeAssessmentWriters: async () => {
          entered.resolve()
          await held.promise
        },
      },
    })
    await entered.promise
    const second = author(fixture.root, {
      finalAnswerPath: "components/second-answer.txt",
      testHooks: {
        afterFlightObserved: (relation) => {
          expect(relation).toBe("different")
          observed.resolve()
        },
      },
    })
    await observed.promise
    held.resolve()

    await expect(first).resolves.toBeDefined()
    await expect(second).rejects.toMatchObject({
      code: "REVIEWED_PREPARATION_IMMUTABLE_CONFLICT",
    })
  })

  it("removes a failed flight and permits a different operation to retry", async () => {
    const fixture = await componentProject()
    await writeComponent(fixture.root, "components/second-answer.txt", "another answer\n")
    const entered = deferred()
    const held = deferred()
    const observed = deferred()
    const failed = author(fixture.root, {
      testHooks: {
        beforeAssessmentWriters: async () => {
          entered.resolve()
          await held.promise
          throw new Error("INJECTED_WRITER_FAILURE")
        },
      },
    })
    await entered.promise
    const retry = author(fixture.root, {
      finalAnswerPath: "components/second-answer.txt",
      testHooks: {
        afterFlightObserved: (relation) => {
          expect(relation).toBe("different")
          observed.resolve()
        },
      },
    })
    await observed.promise
    held.resolve()

    await expect(failed).rejects.toThrow("INJECTED_WRITER_FAILURE")
    await expect(retry).resolves.toMatchObject({
      prepared: { assessment_id: "assessment-one" },
    })
  })

  it("publishes the answer captured for the flight identity if the source changes before writing", async () => {
    const fixture = await componentProject()

    const result = await author(fixture.root, {
      testHooks: {
        beforeAssessmentWriters: () =>
          writeComponent(fixture.root, "components/answer.txt", "changed after capture\n"),
      },
    })

    const stored = JSON.parse(
      await readFile(
        join(
          fixture.root,
          `.goppi/offline-assessments/${result.prepared.assessment_id}/private-capture.json`,
        ),
        "utf8",
      ),
    ) as { raw_bytes_base64: string }
    expect(Buffer.from(stored.raw_bytes_base64, "base64").toString("utf8")).toBe(
      componentText.answer,
    )
    await expect(readFile(join(fixture.root, "components/answer.txt"), "utf8")).resolves.toBe(
      "changed after capture\n",
    )
  })

  it("rejects a copied pre-capture wrapper even if its private symbol is spread", async () => {
    const fixture = await componentProject({ fixedKey: true })
    const valid = await captureReviewedFinalAnswer({
      projectRoot: fixture.root,
      finalAnswerPath: "components/answer.txt",
    })
    const forged = { ...valid }

    await expect(
      prepareReviewedOfflineAssessment({
        projectRoot: fixture.root,
        assessmentId: "assessment-one",
        caseSpec: fixedVectorSpec("2026-11-16T00:00:00.000Z"),
        finalAnswerPath: "components/answer.txt",
        preCapturedFinalAnswer: forged,
        resources,
        producerClaim,
      }),
    ).rejects.toMatchObject({ code: "REVIEWED_PREPARATION_SOURCE_DRIFT" })
  })

  it("rejects a symbolic-link project root before joining an authoring flight", async () => {
    const fixture = await componentProject()
    const linkedRoot = `${fixture.root}-link`
    roots.add(linkedRoot)
    await symlink(fixture.root, linkedRoot)

    await expect(author(linkedRoot)).rejects.toMatchObject({ code: "PATH_SYMLINK_REJECTED" })
  })

  it("adopts a matching spec published after an absent observation", async () => {
    const fixture = await componentProject()
    let entered: () => void = () => undefined
    let release: () => void = () => undefined
    const observedAbsent = new Promise<void>((resolve) => {
      entered = resolve
    })
    const continueAfterWinner = new Promise<void>((resolve) => {
      release = resolve
    })
    const delayed = author(fixture.root, {
      assessmentId: "assessment-two",
      testHooks: {
        afterCaseSpecAbsenceObserved: async () => {
          entered()
          await continueAfterWinner
        },
      },
    })
    await observedAbsent
    let winner: Awaited<ReturnType<typeof author>>
    try {
      winner = await author(fixture.root)
    } finally {
      release()
    }

    const adopted = await delayed
    expect(adopted.caseSpecPath).toBe(winner.caseSpecPath)
    expect(adopted.prepared.inventory_id).toBe(winner.prepared.inventory_id)
    expect(adopted.prepared.assessment_id).toBe("assessment-two")
  })

  it("allows only one concurrent component identity to claim the same assessment", async () => {
    const fixture = await componentProject()
    await writeComponent(
      fixture.root,
      "components/other-instruction.txt",
      "Different instruction.\n",
    )

    const settled = await Promise.allSettled([
      author(fixture.root),
      author(fixture.root, { instructionPath: "components/other-instruction.txt" }),
    ])

    const winner = settled.find(
      (result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof author>>> =>
        result.status === "fulfilled",
    )
    expect(winner).toBeDefined()
    expect(settled.filter(({ status }) => status === "fulfilled")).toHaveLength(1)
    expect(settled.filter(({ status }) => status === "rejected")).toHaveLength(1)
    const inventories = await readdir(join(fixture.root, ".goppi/case-inventory/by-id"))
    expect(inventories).toEqual([winner?.value.prepared.inventory_id])
  })

  it("does not expose private component text in the returned result, worksheet, template, or refusal", async () => {
    const fixture = await componentProject()
    const first = await author(fixture.root)
    const publicValues = [
      JSON.stringify(first),
      await readFile(join(fixture.root, first.prepared.worksheet_path), "utf8"),
      await readFile(join(fixture.root, first.prepared.declaration_template_path), "utf8"),
    ]
    expect(publicValues.every((value) => !value.includes(componentText.privateMaterial))).toBe(true)

    await writeComponent(fixture.root, "components/other-private.txt", "REFUSAL-PRIVATE-SENTINEL\n")
    const refusal = await author(fixture.root, {
      privateMaterialPath: "components/other-private.txt",
    }).catch((error: unknown) => error)
    expect(String(refusal)).not.toContain("REFUSAL-PRIVATE-SENTINEL")
    expect(JSON.stringify(refusal)).not.toContain("REFUSAL-PRIVATE-SENTINEL")
  })
})

type AuthorOverrides = Partial<{
  assessmentId: string
  instructionPath: string
  privateMaterialPath: string
  verifierPath: string
  positiveControlPath: string
  negativeControlPath: string
  finalAnswerPath: string
  testHooks: {
    afterCaseSpecAbsenceObserved?: () => void | Promise<void>
    beforeAssessmentWriters?: () => void | Promise<void>
    afterFlightObserved?: (relation: "same" | "different") => void | Promise<void>
  }
}>

function author(root: string, overrides: AuthorOverrides = {}) {
  return authorReviewedOfflineAssessmentFromComponents({
    projectRoot: root,
    assessmentId: overrides.assessmentId ?? "assessment-one",
    instructionPath: overrides.instructionPath ?? "components/instruction.txt",
    privateMaterialPath: overrides.privateMaterialPath ?? "components/private.txt",
    verifierPath: overrides.verifierPath ?? "components/verifier.txt",
    positiveControlPath: overrides.positiveControlPath ?? "components/pass.txt",
    negativeControlPath: overrides.negativeControlPath ?? "components/fail.txt",
    finalAnswerPath: overrides.finalAnswerPath ?? "components/answer.txt",
    ...(overrides.testHooks === undefined ? {} : { testHooks: overrides.testHooks }),
    resources,
    producerClaim,
  })
}

async function approve(root: string, authored: Awaited<ReturnType<typeof author>>) {
  const template = JSON.parse(
    await readFile(join(root, authored.prepared.declaration_template_path), "utf8"),
  ) as Record<string, unknown>
  await reviewPreparedOfflineAssessment({
    projectRoot: root,
    assessmentId: authored.prepared.assessment_id,
    declaration: {
      ...template,
      reviewer_id: "reviewer-one",
      reviewed_at: "2026-11-04T00:00:00.000Z",
      approved: true,
      instructions_and_private_material_reviewed: true,
      controls_reviewed: true,
      verifier_source_reviewed: true,
      source_claims_reviewed: true,
      source_and_mapping_reviewed: true,
      resources_reviewed: true,
      producer_claim_reviewed: true,
      verifier_reference_reviewed: true,
      control_references_reviewed: true,
      trusted_local_verifier_filesystem_and_network_access_acknowledged: true,
      subject_answer_seen_before_decision: true,
      external_exposure: "unknown",
    },
  })
}

async function componentProject(options: { fixedKey?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "goppi-component-authoring-"))
  roots.add(root)
  await Promise.all([
    writeComponent(root, "components/instruction.txt", componentText.instruction),
    writeComponent(root, "components/private.txt", componentText.privateMaterial),
    writeComponent(root, "components/verifier.txt", componentText.verifier),
    writeComponent(root, "components/pass.txt", componentText.positiveControl),
    writeComponent(root, "components/fail.txt", componentText.negativeControl),
    writeComponent(root, "components/answer.txt", componentText.answer),
  ])
  if (options.fixedKey) await installFixedKey(root)
  return { root }
}

async function writeComponent(root: string, path: string, value: string | Uint8Array) {
  await mkdir(join(root, "components"), { recursive: true, mode: 0o700 })
  await chmod(join(root, "components"), 0o700)
  await writeFile(join(root, path), value, { mode: 0o600 })
  await chmod(join(root, path), 0o600)
}

function deferred() {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

async function installFixedKey(root: string) {
  const keyHex = Buffer.from(Uint8Array.from({ length: 32 }, (_, index) => index)).toString("hex")
  await mkdir(join(root, ".goppi/local-integrity"), { recursive: true, mode: 0o700 })
  await writeFile(
    join(root, ".goppi/local-integrity/key.json"),
    `${JSON.stringify({ schema: "goppi.local_integrity_key.v1", key_hex: keyHex })}\n`,
    { mode: 0o600 },
  )
  const loaded = await loadLocalIntegrityKey(root, { create: true })
  expect(Buffer.from(loaded).toString("hex")).toBe(keyHex)
}

function fixedVectorSpec(createdAt: string) {
  return {
    schema: "goppi.case_inventory_authoring_spec.v1",
    inventory_id: identity.inventoryId,
    created_at: createdAt,
    classification: "curated_development",
    verifier: {
      verifier_id: identity.verifierId,
      outcome: "binary",
      protocol: "json_stdio_assessment_v1",
      verifier_body: componentText.verifier,
    },
    cases: [
      {
        case_id: identity.caseId,
        family: "operator-authored",
        source_group: null,
        source: { kind: "manual", reference: "manual:component-files" },
        instruction: componentText.instruction,
        private_material: componentText.privateMaterial,
        controls: [
          {
            control_id: identity.positiveControlId,
            expected_binary: true,
            assistant_output: componentText.positiveControl,
          },
          {
            control_id: identity.negativeControlId,
            expected_binary: false,
            assistant_output: componentText.negativeControl,
          },
        ],
      },
    ],
  }
}

async function readSpec(root: string, path: string) {
  return JSON.parse(await readFile(join(root, path), "utf8")) as ReturnType<typeof fixedVectorSpec>
}

async function privateTree(root: string) {
  const base = join(root, ".goppi")
  const values: Record<string, string> = {}
  const visit = async (path: string, relativePath: string): Promise<void> => {
    const entries = await readdir(path, { withFileTypes: true })
    for (const entry of entries) {
      const child = join(path, entry.name)
      const childRelative = relativePath === "" ? entry.name : `${relativePath}/${entry.name}`
      if (entry.isDirectory()) await visit(child, childRelative)
      else values[childRelative] = (await readFile(child)).toString("base64")
    }
  }
  await visit(base, "")
  return values
}

function readBudget() {
  return { remainingBytes: 64 * 1024 * 1024 }
}

async function expectPathMissing(root: string, path: string) {
  await expect(access(join(root, path))).rejects.toMatchObject({ code: "ENOENT" })
}
