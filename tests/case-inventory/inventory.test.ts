import { chmod, lstat, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  assertSingleCaseBinaryInventoryCapability,
  authorCaseInventory,
  createCaseInventoryReview,
} from "../../src/case-inventory/authoring.js"
import {
  CASE_INVENTORY_LIMITS,
  CaseInventoryPrivateClosureSchema,
  CaseInventoryReviewInputSchema,
  CaseInventorySchema,
} from "../../src/case-inventory/contracts.js"
import { createCaseInventoryStore } from "../../src/case-inventory/storage.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { ProjectReadBudgetExceededError } from "../../src/project/artifacts.js"
import { ProjectError } from "../../src/project/errors.js"

const KEY = Uint8Array.from({ length: 32 }, (_, index) => index)
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("reviewed case inventory", () => {
  it("authors one private closure, derives a secret-free projection, and reloads its review", async () => {
    const root = await createRoot()
    const secretReference = "https://signed.example/private/case?token=TOP_SECRET"
    const authored = authorCaseInventory(
      spec({
        cases: [{ ...caseInput(1), source: { kind: "manual", reference: secretReference } }],
        classification: "curated_development",
      }),
      KEY,
    )
    const publicBytes = canonicalJson(authored.inventory)

    expect(authored.private_closure.cases[0]?.instruction).toBe("instruction\0allowed-here")
    expect(authored.private_closure.cases[0]?.source.reference).toBe(secretReference)
    expect(authored.inventory.cases[0]).toEqual({
      case_id: "case-1",
      family: "inventory-synthetic",
      source_group: "source-group-one",
    })
    expect(
      authored.private_closure.cases[0]?.controls.map((value) => value.assistant_output),
    ).toEqual(["exact known-correct\n", "exact known-wrong\n"])
    expect(publicBytes).not.toContain('"instruction":')
    expect(publicBytes).not.toContain("private expected material")
    expect(publicBytes).not.toContain("exact known-correct")
    expect(publicBytes).not.toContain("verifier source bytes")
    expect(publicBytes).not.toContain(secretReference)
    expect(publicBytes).not.toContain("TOP_SECRET")
    expect(publicBytes).not.toContain(authored.private_closure.content_digest)
    expect(publicBytes).not.toContain(
      authored.private_closure.cases[0]?.instruction_digest ?? "missing",
    )

    const store = createCaseInventoryStore({
      projectRoot: root,
      key: KEY,
      budget: { remainingBytes: 32 * 1024 * 1024 },
    })
    await store.writeInventory(authored)
    const loaded = await store.readInventory(authored.inventory.inventory_id)
    expect(loaded).toEqual(authored)

    const review = createCaseInventoryReview(authored, reviewInput(authored), KEY)
    const reviewBytes = canonicalJson(review)
    expect(reviewBytes).not.toContain("private expected material")
    expect(reviewBytes).not.toContain("exact known-correct")
    expect(reviewBytes).not.toContain("verifier source bytes")
    expect(reviewBytes).not.toContain(authored.private_closure.content_digest)
    await store.writeReview(review)
    await store.writeReview(review)
    const reviewed = await store.readReviewedInventory(authored.inventory.inventory_id)
    expect(reviewed).toEqual({ ...authored, review })
    expect(reviewed.review.decision).toBe("approved")

    const inventoryRoot = join(root, ".goppi/case-inventory/by-id/inventory-one")
    expect((await lstat(join(inventoryRoot, "private.json"))).mode & 0o077).toBe(0)
    expect((await lstat(join(inventoryRoot, "review.json"))).mode & 0o077).toBe(0)
    await expect(lstat(join(inventoryRoot, "inventory.json"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("stores up to forty ordered cases without pretending the assessment supports them", async () => {
    const authored = authorCaseInventory(
      spec({ cases: Array.from({ length: 40 }, (_, index) => caseInput(index + 1)) }),
      KEY,
    )
    expect(authored.inventory.cases.map(({ case_id: caseId }) => caseId)).toEqual(
      Array.from({ length: 40 }, (_, index) => `case-${index + 1}`),
    )
    expect(() => assertSingleCaseBinaryInventoryCapability(authored)).toThrowError(
      expect.objectContaining({ code: "ASSESSMENT_CASE_COUNT_UNSUPPORTED" }),
    )
    expect(() =>
      authorCaseInventory(
        spec({ cases: Array.from({ length: 41 }, (_, index) => caseInput(index + 1)) }),
        KEY,
      ),
    ).toThrow()
  })

  it("persists two cases and binds review references to their exact order", async () => {
    const root = await createRoot()
    const authored = authorCaseInventory(spec({ cases: [caseInput(1), caseInput(2)] }), KEY)
    const input = reviewInput(authored)
    expect(() =>
      createCaseInventoryReview(
        authored,
        { ...input, case_ids: [...input.case_ids].reverse() },
        KEY,
      ),
    ).toThrowError(expect.objectContaining({ code: "REVIEW_BINDING_MISMATCH" }))

    const review = createCaseInventoryReview(authored, input, KEY)
    expect(review.case_ids).toEqual(["case-1", "case-2"])
    expect(review.control_references).toEqual([
      {
        case_id: "case-1",
        control_ids: authored.private_closure.cases[0]?.controls.map(
          ({ control_id: controlId }) => controlId,
        ),
      },
      {
        case_id: "case-2",
        control_ids: authored.private_closure.cases[1]?.controls.map(
          ({ control_id: controlId }) => controlId,
        ),
      },
    ])

    const store = createCaseInventoryStore({
      projectRoot: root,
      key: KEY,
      budget: { remainingBytes: 32 * 1024 * 1024 },
    })
    await store.writeInventory(authored)
    await store.writeReview(review)
    await expect(store.readReviewedInventory("inventory-one")).resolves.toEqual({
      ...authored,
      review,
    })
  })

  it("rejects duplicate identities, invalid controls, oversized fields, and scalar execution", () => {
    expect(() => authorCaseInventory(spec({ cases: [caseInput(1), caseInput(1)] }), KEY)).toThrow()
    expect(() =>
      authorCaseInventory(
        spec({
          cases: [
            {
              ...caseInput(1),
              controls: [
                { ...caseInput(1).controls[0], expected_binary: true },
                { ...caseInput(1).controls[1], expected_binary: true },
              ],
            },
          ],
        }),
        KEY,
      ),
    ).toThrow()
    expect(() =>
      authorCaseInventory(
        spec({
          cases: [
            {
              ...caseInput(1),
              private_material: "x".repeat(CASE_INVENTORY_LIMITS.maxPrivateMaterialBytes + 1),
            },
          ],
        }),
        KEY,
      ),
    ).toThrow()

    const scalar = authorCaseInventory(
      spec({ verifier: { ...spec().verifier, outcome: "scalar" as const } }),
      KEY,
    )
    expect(() => assertSingleCaseBinaryInventoryCapability(scalar)).toThrowError(
      expect.objectContaining({ code: "ASSESSMENT_OUTCOME_UNSUPPORTED" }),
    )
  })

  it("enforces token limits as well-formed UTF-8 bytes in authoring and review", () => {
    const overByteLimit = "가".repeat(43)
    const malformed = "broken\ud800token"
    expect(Buffer.byteLength(overByteLimit, "utf8")).toBeGreaterThan(
      CASE_INVENTORY_LIMITS.maxTokenBytes,
    )
    expect(overByteLimit.length).toBeLessThan(CASE_INVENTORY_LIMITS.maxTokenBytes)

    for (const invalidCaseId of [overByteLimit, malformed]) {
      expect(() =>
        authorCaseInventory(spec({ cases: [{ ...caseInput(1), case_id: invalidCaseId }] }), KEY),
      ).toThrow()
    }
    for (const invalidFamily of [overByteLimit, malformed]) {
      expect(() =>
        authorCaseInventory(spec({ cases: [{ ...caseInput(1), family: invalidFamily }] }), KEY),
      ).toThrow()
    }

    const authored = authorCaseInventory(spec(), KEY)
    const privateResult = CaseInventoryPrivateClosureSchema.safeParse({
      ...authored.private_closure,
      cases: [{ ...authored.private_closure.cases[0], case_id: overByteLimit }],
    })
    expect(zodIssuePaths(privateResult)).toContain("cases.0.case_id")
    const projectionResult = CaseInventorySchema.safeParse({
      ...authored.inventory,
      cases: [{ ...authored.inventory.cases[0], family: malformed }],
    })
    expect(zodIssuePaths(projectionResult)).toContain("cases.0.family")
    for (const invalidCaseId of [overByteLimit, malformed]) {
      expect(() =>
        CaseInventoryReviewInputSchema.parse({
          ...reviewInput(authored),
          case_ids: [invalidCaseId],
        }),
      ).toThrow()
    }
  })

  it("requires explicit current review bindings and never treats pending as approval", () => {
    const authored = authorCaseInventory(spec(), KEY)
    const input = reviewInput(authored)
    expect(() => CaseInventoryReviewInputSchema.parse({ ...input, decision: "pending" })).toThrow()
    expect(() =>
      createCaseInventoryReview(authored, { ...input, case_ids: ["stale-case"] }, KEY),
    ).toThrowError(expect.objectContaining({ code: "REVIEW_BINDING_MISMATCH" }))
    expect(() =>
      createCaseInventoryReview(
        authored,
        { ...input, private_closure_tag: `sha256:${"0".repeat(64)}` },
        KEY,
      ),
    ).toThrowError(expect.objectContaining({ code: "REVIEW_BINDING_MISMATCH" }))
  })

  it.each(["private", "review"] as const)(
    "rejects tampered %s bytes during strict reload",
    async (target) => {
      const root = await createRoot()
      const authored = authorCaseInventory(spec(), KEY)
      const review = createCaseInventoryReview(authored, reviewInput(authored), KEY)
      const store = createCaseInventoryStore({
        projectRoot: root,
        key: KEY,
        budget: { remainingBytes: 32 * 1024 * 1024 },
      })
      await store.writeInventory(authored)
      await store.writeReview(review)
      const path = join(
        root,
        ".goppi/case-inventory/by-id/inventory-one",
        target === "private" ? "private.json" : "review.json",
      )
      const value = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown> & {
        inventory_id?: unknown
      }
      value.inventory_id = "tampered"
      await writeFile(path, `${canonicalJson(value)}\n`, { mode: 0o600 })

      await expect(store.readReviewedInventory("inventory-one")).rejects.toMatchObject({
        code: "AUTHENTICATED_ARTIFACT_INVALID",
      })
    },
  )

  it.each([
    [
      "private material",
      (value: PrivateClosureJson) => {
        requiredAt(value.cases, 0).private_material = "changed private material"
      },
    ],
    [
      "control output",
      (value: PrivateClosureJson) => {
        requiredAt(requiredAt(value.cases, 0).controls, 0).assistant_output = "changed control"
      },
    ],
    [
      "verifier source",
      (value: PrivateClosureJson) => {
        value.verifier.verifier_body = "changed verifier source"
      },
    ],
  ] as const)("rejects changed %s bytes in the private closure", async (_name, mutate) => {
    const root = await createRoot()
    const authored = authorCaseInventory(spec(), KEY)
    const store = createCaseInventoryStore({
      projectRoot: root,
      key: KEY,
      budget: { remainingBytes: 32 * 1024 * 1024 },
    })
    await store.writeInventory(authored)
    const privatePath = join(root, ".goppi/case-inventory/by-id/inventory-one/private.json")
    const value = JSON.parse(await readFile(privatePath, "utf8")) as PrivateClosureJson
    mutate(value)
    await writeFile(privatePath, `${canonicalJson(value)}\n`, { mode: 0o600 })

    await expect(store.readInventory("inventory-one")).rejects.toMatchObject({
      code: "AUTHENTICATED_ARTIFACT_INVALID",
    })
  })

  it("fails closed for missing and symlinked closure material", async () => {
    const root = await createRoot()
    const authored = authorCaseInventory(spec(), KEY)
    const store = createCaseInventoryStore({
      projectRoot: root,
      key: KEY,
      budget: { remainingBytes: 32 * 1024 * 1024 },
    })
    await store.writeInventory(authored)
    const privatePath = join(root, ".goppi/case-inventory/by-id/inventory-one/private.json")
    const backup = `${privatePath}.backup`
    await writeFile(backup, await readFile(privatePath), { mode: 0o600 })
    await rm(privatePath)
    await expect(store.readInventory("inventory-one")).rejects.toMatchObject({
      code: "CASE_INVENTORY_INCOMPLETE",
    })
    await symlink(backup, privatePath)
    await expect(store.readInventory("inventory-one")).rejects.toMatchObject({
      code: "PATH_SYMLINK_REJECTED",
    })
  })

  it("never replaces an occupied inventory and charges strict reloads to the read budget", async () => {
    const root = await createRoot()
    const authored = authorCaseInventory(spec(), KEY)
    const ample = createCaseInventoryStore({
      projectRoot: root,
      key: KEY,
      budget: { remainingBytes: 32 * 1024 * 1024 },
    })
    await ample.writeInventory(authored)
    await ample.writeInventory(authored)
    const conflicting = authorCaseInventory(
      spec({ cases: [{ ...caseInput(1), instruction: "different" }] }),
      KEY,
    )
    await expect(ample.writeInventory(conflicting)).rejects.toBeInstanceOf(ProjectError)
    await expect(ample.writeInventory(conflicting)).rejects.toMatchObject({
      code: "IMMUTABLE_CONFLICT",
    })

    const exhausted = createCaseInventoryStore({
      projectRoot: root,
      key: KEY,
      budget: { remainingBytes: 0 },
    })
    await expect(exhausted.readInventory("inventory-one")).rejects.toBeInstanceOf(
      ProjectReadBudgetExceededError,
    )
  })

  it("uses a keyed closure tag instead of exposing dictionary-testable private digests", () => {
    const otherKey = Uint8Array.from({ length: 32 }, (_, index) => 255 - index)
    const first = authorCaseInventory(spec(), KEY)
    const second = authorCaseInventory(spec(), otherKey)

    expect(first.private_closure.content_digest).toBe(second.private_closure.content_digest)
    expect(first.inventory.private_closure_tag).not.toBe(second.inventory.private_closure_tag)
    expect(first.inventory.content_digest).not.toBe(second.inventory.content_digest)

    for (const [authored, key] of [
      [first, KEY],
      [second, otherKey],
    ] as const) {
      const review = createCaseInventoryReview(authored, reviewInput(authored), key)
      const exposed = `${canonicalJson(authored.inventory)}\n${canonicalJson(review)}`
      for (const privateText of [
        "instruction\0allowed-here",
        "private expected material\n",
        "exact known-correct\n",
      ])
        expect(exposed).not.toContain(canonicalJson(privateText).slice(1, -1))
      for (const privateDigest of privateContentDigests(authored.private_closure))
        expect(exposed).not.toContain(privateDigest)
    }
  })

  it("requires the original injected integrity key and an explicit stored review", async () => {
    const root = await createRoot()
    const authored = authorCaseInventory(spec(), KEY)
    const writer = createCaseInventoryStore({
      projectRoot: root,
      key: KEY,
      budget: { remainingBytes: 32 * 1024 * 1024 },
    })
    await writer.writeInventory(authored)
    await expect(writer.readReviewedInventory("inventory-one")).rejects.toMatchObject({
      code: "CASE_INVENTORY_REVIEW_MISSING",
    })

    const wrongKeyReader = createCaseInventoryStore({
      projectRoot: root,
      key: new Uint8Array(32).fill(255),
      budget: { remainingBytes: 32 * 1024 * 1024 },
    })
    await expect(wrongKeyReader.readInventory("inventory-one")).rejects.toMatchObject({
      code: "AUTHENTICATED_ARTIFACT_INVALID",
    })
  })
})

function spec(overrides: Record<string, unknown> = {}) {
  return {
    schema: "goppi.case_inventory_authoring_spec.v1" as const,
    inventory_id: "inventory-one",
    created_at: "2026-11-03T00:00:00.000Z",
    classification: "synthetic_fixture" as const,
    verifier: {
      verifier_id: "inventory-binary-verifier-v1",
      outcome: "binary" as const,
      protocol: "json_stdio_assessment_v1" as const,
      verifier_body: "verifier source bytes\n",
    },
    cases: [caseInput(1)],
    ...overrides,
  }
}

function caseInput(index: number) {
  return {
    case_id: `case-${index}`,
    family: "inventory-synthetic",
    source_group: index % 2 === 0 ? null : "source-group-one",
    source: { kind: "synthetic" as const, reference: `fixture/case-${index}` },
    instruction: "instruction\0allowed-here",
    private_material: "private expected material\n",
    controls: [
      {
        control_id: `case-${index}-known-correct`,
        assistant_output: "exact known-correct\n",
        expected_binary: true,
      },
      {
        control_id: `case-${index}-known-wrong`,
        assistant_output: "exact known-wrong\n",
        expected_binary: false,
      },
    ] as const,
  }
}

function reviewInput(authored: ReturnType<typeof authorCaseInventory>) {
  return {
    schema: "goppi.case_inventory_review_input.v1" as const,
    inventory_id: authored.inventory.inventory_id,
    inventory_digest: authored.inventory.content_digest,
    private_closure_tag: authored.inventory.private_closure_tag,
    case_ids: authored.inventory.cases.map(({ case_id: caseId }) => caseId),
    reviewer_id: "human-reviewer-1",
    decided_at: "2026-11-03T00:30:00.000Z",
    decision: "approved" as const,
    review_scope: {
      instructions_and_private_material_reviewed: true,
      controls_reviewed: true,
      verifier_source_reviewed: true,
      source_claims_reviewed: true,
    },
    exposure: {
      subject_answer_seen_before_decision: false,
      external_exposure: "unknown" as const,
    },
  }
}

async function createRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-case-inventory-"))
  roots.push(root)
  await chmod(root, 0o700)
  return root
}

function requiredAt<T>(values: readonly T[], index: number): T {
  const value = values[index]
  if (value === undefined) throw new Error(`missing fixture value at index ${index}`)
  return value
}

type PrivateClosureJson = {
  verifier: { verifier_body: string }
  cases: {
    private_material: string
    controls: { assistant_output: string }[]
  }[]
}

function zodIssuePaths(result: {
  success: boolean
  error?: { issues: { path: PropertyKey[] }[] }
}) {
  return result.error?.issues.map(({ path }) => path.join(".")) ?? []
}

function privateContentDigests(
  closure: ReturnType<typeof authorCaseInventory>["private_closure"],
): readonly string[] {
  return [
    closure.content_digest,
    closure.verifier.source_digest,
    closure.verifier.profile_identity_digest,
    ...closure.cases.flatMap((privateCase) => [
      privateCase.content_digest,
      privateCase.source.claim_digest,
      privateCase.instruction_digest,
      privateCase.private_material_digest,
      privateCase.verifier_identity_digest,
      ...privateCase.controls.map(({ output_digest: outputDigest }) => outputDigest),
    ]),
  ]
}
