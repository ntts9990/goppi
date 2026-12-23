import { createHash } from "node:crypto"
import { lstat, readdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { describe, expect, it } from "vitest"
import { draftEvalset } from "../../src/application/evalset.js"
import {
  CANDIDATE_JSON_SCORER_ID,
  calculateCandidateJsonCallDigest,
  parseCanonicalCandidateJsonExpectedBody,
} from "../../src/evalset/candidate-call-contracts.js"
import {
  approveLocalEvalset,
  authorLocalEvalset,
  loadLocalPrivateCases,
  PRIVATE_CONFIRM_INSTRUCTION_PLACEHOLDER,
} from "../../src/evalset/local-authoring.js"
import {
  calculatePrivateExploreArtifactDigest,
  calculatePrivateExploreCaseDigest,
  calculateVerifierLogicDigest,
} from "../../src/evalset/private-explore-contracts.js"
import { createCompareVerifierProgram } from "../../src/verifier/compare-verifier-scripts.js"
import { createSyntheticPrivateConfirmArtifact } from "../fixtures/pilot/private-confirm.js"
import { createSyntheticPilotEvalset } from "../fixtures/pilot/synthetic-evalset.js"
import { temporaryDirectory } from "../support/temporary-directory.js"

const NO_EARLIER_DRAFT = { hasEarlierDraft: async () => false }

const CHECKLIST = {
  no_solution_diffs: true,
  no_hidden_verifier_in_authoring: true,
  split_fixed_before_candidate_results: true,
  private_confirm_separated: true,
} as const

describe("local evalset authoring", () => {
  it("binds a generated private candidate call to approval while withholding its source path", async () => {
    const root = await createRoot()
    const spec = specWithCandidateCalls()
    const authored = await authorLocalEvalset(root, spec, NO_EARLIER_DRAFT)
    const publicBytes = JSON.stringify(authored.draft)

    for (const source of spec.cases) {
      const publicCase = authored.draft.evalset.cases.find(
        (item) => item.case_id === source.case_id,
      )
      expect(publicBytes).not.toContain(source.candidate_call.module_path)
      expect(publicBytes).not.toContain(source.verifier_body)
      expect(publicCase?.verifier.verifier_digest).not.toBe(
        calculateVerifierLogicDigest({
          verifier_id: source.verifier.verifier_id,
          outcome: source.verifier.outcome,
          protocol: "json_stdio_v2",
          verifier_body: source.verifier_body,
        }),
      )
      expect(
        calculateCandidateJsonCallDigest({
          ...source.candidate_call,
          commitment_nonce: "c".repeat(64),
        }),
      ).not.toBe(publicCase?.candidate_call_digest)
    }
    const approved = await approveLocalEvalset(
      root,
      authored.draft.content_digest,
      approvalFor(authored.public_case_ids),
    )
    const released = [
      ...(await loadLocalPrivateCases(root, approved, "held_in")),
      ...(await loadLocalPrivateCases(root, approved, "held_out")),
    ]
    for (const item of released) {
      const source = spec.cases.find((entry) => entry.case_id === item.case_id)
      if (source === undefined || item.candidate_call === undefined)
        throw new Error("missing source case or released call")
      expect(item.candidate_call).toEqual({
        ...source.candidate_call,
        commitment_nonce: expect.stringMatching(/^[a-f0-9]{64}$/u),
      })
      expect(
        authored.draft.evalset.cases.find((entry) => entry.case_id === item.case_id)
          ?.candidate_call_digest,
      ).toBe(calculateCandidateJsonCallDigest(item.candidate_call))
      expect(publicBytes).not.toContain(item.candidate_call.commitment_nonce)
      const privateBody = parseCanonicalCandidateJsonExpectedBody(item.verifier_body)
      const authoredBody = parseCanonicalCandidateJsonExpectedBody(source.verifier_body)
      expect(privateBody).toMatchObject({
        schema: "goppi.compare_expected.v2",
        expected: authoredBody.expected,
        commitment_nonce: expect.stringMatching(/^[a-f0-9]{64}$/u),
      })
      if (privateBody.schema !== "goppi.compare_expected.v2")
        throw new Error("expected private v2 body")
      expect(publicBytes).not.toContain(privateBody.commitment_nonce)
    }

    const changed = await authorLocalEvalset(
      root,
      specWithCandidateCalls("other"),
      NO_EARLIER_DRAFT,
    )
    expect(changed.draft.evalset.content_digest).not.toBe(authored.draft.evalset.content_digest)
  })

  it("refuses a candidate call paired with an unrelated verifier", async () => {
    const spec = specWithCandidateCalls()
    const cases = spec.cases.map((entry, index) =>
      index === 0
        ? {
            ...entry,
            verifier: { verifier_id: "unrelated-verifier-v1", outcome: "binary" as const },
          }
        : entry,
    )

    await expect(
      authorLocalEvalset(await createRoot(), { ...spec, cases }, NO_EARLIER_DRAFT),
    ).rejects.toBeDefined()
  })

  it("refuses the fixed JSON scorer without its call and a call with an invalid scorer body", async () => {
    const spec = specWithCandidateCalls()
    const missingCall = spec.cases.map((entry, index) => {
      if (index !== 0) return entry
      const { candidate_call: _call, ...withoutCall } = entry
      return withoutCall
    })
    await expect(
      authorLocalEvalset(await createRoot(), { ...spec, cases: missingCall }, NO_EARLIER_DRAFT),
    ).rejects.toBeDefined()
    const invalidBody = spec.cases.map((entry, index) =>
      index === 0 ? { ...entry, verifier_body: "private-verifier-body" } : entry,
    )
    await expect(
      authorLocalEvalset(await createRoot(), { ...spec, cases: invalidBody }, NO_EARLIER_DRAFT),
    ).rejects.toBeDefined()
  })

  it("does not mix isolated calls and unrelated verifier cases in one first-profile evalset", async () => {
    const spec = specWithCandidateCalls()
    const cases = spec.cases.map((entry, index) => {
      if (index !== 0) return entry
      const { candidate_call: _call, ...withoutCall } = entry
      return {
        ...withoutCall,
        verifier: { verifier_id: "local-conformance-verifier-v1", outcome: "binary" as const },
      }
    })

    await expect(
      authorLocalEvalset(await createRoot(), { ...spec, cases }, NO_EARLIER_DRAFT),
    ).rejects.toBeDefined()
  })

  it("rejects an ambiguous candidate-call case ID before creating a draft", async () => {
    const spec = specWithCandidateCalls()
    const cases = spec.cases.map((entry, index) =>
      index === 0 ? { ...entry, case_id: "\ud800" } : entry,
    )

    await expect(
      authorLocalEvalset(await createRoot(), { ...spec, cases }, NO_EARLIER_DRAFT),
    ).rejects.toBeDefined()
  })

  it("rejects an ill-formed candidate-call instruction before writing anything", async () => {
    const root = await createRoot()
    const spec = specWithCandidateCalls()
    const cases = spec.cases.map((entry, index) =>
      index === 0 ? { ...entry, instruction: "Return the value \ud800" } : entry,
    )

    await expect(
      authorLocalEvalset(root, { ...spec, cases }, NO_EARLIER_DRAFT),
    ).rejects.toMatchObject({
      issues: [expect.objectContaining({ path: ["cases", 0, "instruction"] })],
    })
    await expect(readdir(join(root, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("keeps stored calls with a person-chosen nonce approvable and releasable", async () => {
    const root = await createRoot()
    const spec = specWithCandidateCalls()
    await authorLocalEvalset(root, spec, NO_EARLIER_DRAFT)
    // Stands in for material stored with a person-written nonce: a same-user 0600 record is kept.
    const personChosen = "0".repeat(64)
    const records = join(root, ".goppi/authoring/private/candidate-call-commitments")
    for (const name of await readdir(records)) {
      const path = join(records, name)
      const record = JSON.parse(await readFile(path, "utf8")) as {
        candidate_call: { commitment_nonce: string }
      }
      record.candidate_call.commitment_nonce = personChosen
      await writeFile(path, JSON.stringify(record), "utf8")
    }
    const authored = await authorLocalEvalset(root, spec, NO_EARLIER_DRAFT)
    const approved = await approveLocalEvalset(
      root,
      authored.draft.content_digest,
      approvalFor(authored.public_case_ids),
    )
    const released = [
      ...(await loadLocalPrivateCases(root, approved, "held_in")),
      ...(await loadLocalPrivateCases(root, approved, "held_out")),
    ]

    expect(released).toHaveLength(authored.public_case_ids.length)
    expect(released.every((item) => item.candidate_call?.commitment_nonce === personChosen)).toBe(
      true,
    )
  })

  it("rejects a rehashed private call that no longer matches the approved public commitment", async () => {
    const root = await createRoot()
    const authored = await authorLocalEvalset(root, specWithCandidateCalls(), NO_EARLIER_DRAFT)
    const path = privatePath(root, authored.draft.evalset.content_digest, "explore.json")
    const artifact = JSON.parse(await readFile(path, "utf8")) as {
      schema: "goppi.private_explore_artifact.v1"
      evalset_digest: string
      explore_cases: Array<{
        case_id: string
        verifier_body: string
        candidate_call: {
          schema: "goppi.candidate_json_call.v1"
          module_path: string
          export_name: string
          arguments: []
          commitment_nonce: string
        }
        content_digest: string
      }>
      content_digest: string
    }
    const first = requiredAt(artifact.explore_cases, 0)
    first.candidate_call.module_path = "src/substituted.js"
    first.content_digest = calculatePrivateExploreCaseDigest(first)
    artifact.content_digest = calculatePrivateExploreArtifactDigest(artifact)
    await writeFile(path, JSON.stringify(artifact), "utf8")

    await expect(
      approveLocalEvalset(
        root,
        authored.draft.content_digest,
        approvalFor(authored.public_case_ids),
      ),
    ).rejects.toMatchObject({ code: "PRIVATE_MATERIAL_MISMATCH" })
  })

  it("derives and stores a complete approved evalset while loading only stage-private material", async () => {
    const root = await createRoot()
    const spec = createSpec()

    const authored = await authorLocalEvalset(root, spec, NO_EARLIER_DRAFT)
    expect({
      evalset: authored.draft.evalset.content_digest,
      draft: authored.draft.content_digest,
      explore: authored.private_explore_digest,
      confirm: authored.private_confirm_digest,
      first_case: authored.draft.evalset.cases[0]?.content_digest,
    }).toEqual({
      evalset: "sha256:caa157cf4fff67d5ace25458ac3970a54813d4595aa0e1a1098b86228ae894f7",
      draft: "sha256:c50c968bdef073b9657de25807f6318b4e29e8780eb405ce45b12312c76a147e",
      explore: "sha256:24ed30f7b6aa6c4d2e8d39166ffd4d781123d850832daeae1b87b0b4a107a6d3",
      confirm: "sha256:95225fe518fa009a79b7d61c3fb62e049452fe8c31d96fa52bbbf8adbd68a37d",
      first_case: "sha256:7553f062824b786929ca3208a3fae00071d9b2dfcb06551283b544c0d5e1e678",
    })
    const publicBytes = JSON.stringify({
      draft: authored.draft,
      partition: authored.partition,
      ids: authored.public_case_ids,
      verifier_digests: authored.verifier_digests,
    })
    for (const evalCase of spec.cases) {
      expect(publicBytes).not.toContain(evalCase.verifier_body)
      if (authored.partition.confirm_case_ids.includes(evalCase.case_id)) {
        expect(publicBytes).not.toContain(evalCase.instruction)
      }
    }
    for (const caseId of authored.partition.confirm_case_ids) {
      expect(
        authored.draft.evalset.cases.find((evalCase) => evalCase.case_id === caseId)?.instruction,
      ).toBe(PRIVATE_CONFIRM_INSTRUCTION_PLACEHOLDER)
    }

    const approved = await approveLocalEvalset(root, authored.draft.content_digest, {
      schema: "goppi.evalset_approval_spec.v1",
      decision: "approved",
      reviewer_id: "reviewer-local-1",
      decided_at: "2026-09-10T01:00:00Z",
      leakage_checklist: CHECKLIST,
      case_ids: authored.public_case_ids,
    })
    const heldIn = await loadLocalPrivateCases(root, approved, "held_in")
    const heldOut = await loadLocalPrivateCases(root, authored.draft.content_digest, "held_out")

    expect(heldIn.map(({ case_id: caseId }) => caseId)).toEqual(authored.partition.explore_case_ids)
    expect(heldOut.map(({ case_id: caseId }) => caseId)).toEqual(
      authored.partition.confirm_case_ids,
    )
    for (const loaded of [...heldIn, ...heldOut]) {
      const source = spec.cases.find((evalCase) => evalCase.case_id === loaded.case_id)
      expect(loaded.instruction).toBe(source?.instruction)
      expect(loaded.verifier_body).toBe(source?.verifier_body)
      expect(loaded.verifier_digest).toBe(
        calculateVerifierLogicDigest({
          verifier_id: source?.verifier.verifier_id ?? "missing-verifier-v1",
          outcome: source?.verifier.outcome ?? "binary",
          protocol: "json_stdio_v2",
          verifier_body: source?.verifier_body ?? "missing",
        }),
      )
    }

    const privateRoot = join(
      root,
      ".goppi/evalset/private",
      authored.draft.evalset.content_digest.slice("sha256:".length),
    )
    expect((await lstat(join(privateRoot, "explore.json"))).mode & 0o077).toBe(0)
    expect((await lstat(join(privateRoot, "confirm.json"))).mode & 0o077).toBe(0)
    // Independent byte vectors from the pre-call authoring checkout (9b5c67b).
    expect(
      await Promise.all(
        ["explore.json", "confirm.json"].map(async (name) =>
          createHash("sha256")
            .update(await readFile(join(privateRoot, name)))
            .digest("hex"),
        ),
      ),
    ).toEqual([
      "f64de3ca8f5628564d80d2f21f27c4f618cab6a0cca7e5e44203979a4cefbd7e",
      "5252a8cd81f7a9490fe8ac5d6f34187e56b796738bc55141ccf153c82e7be535",
    ])
  })

  it.each([
    [
      "body",
      (artifact: PrivateExploreJson) => {
        requiredAt(artifact.explore_cases, 0).verifier_body = "tampered"
      },
    ],
    [
      "case ID",
      (artifact: PrivateExploreJson) => {
        requiredAt(artifact.explore_cases, 0).case_id = "wrong-case"
      },
    ],
    [
      "case digest",
      (artifact: PrivateExploreJson) => {
        requiredAt(artifact.explore_cases, 0).content_digest = `sha256:${"f".repeat(64)}`
      },
    ],
    [
      "artifact digest",
      (artifact: PrivateExploreJson) => {
        artifact.content_digest = `sha256:${"e".repeat(64)}`
      },
    ],
  ])("rejects tampered private explore %s before approval", async (_name, mutate) => {
    const root = await createRoot()
    const authored = await authorLocalEvalset(root, createSpec(), NO_EARLIER_DRAFT)
    const explorePath = privatePath(root, authored.draft.evalset.content_digest, "explore.json")
    const artifact = JSON.parse(await readFile(explorePath, "utf8")) as PrivateExploreJson
    mutate(artifact)
    await writeFile(explorePath, JSON.stringify(artifact), "utf8")

    await expect(
      approveLocalEvalset(
        root,
        authored.draft.content_digest,
        approvalFor(authored.public_case_ids),
      ),
    ).rejects.toBeDefined()
  })

  it("rejects private confirm substitution after approval", async () => {
    const root = await createRoot()
    const authored = await authorLocalEvalset(root, createSpec(), NO_EARLIER_DRAFT)
    await approveLocalEvalset(
      root,
      authored.draft.content_digest,
      approvalFor(authored.public_case_ids),
    )
    const confirmPath = privatePath(root, authored.draft.evalset.content_digest, "confirm.json")
    const artifact = JSON.parse(await readFile(confirmPath, "utf8")) as {
      confirm_cases: { instruction: string }[]
    }
    requiredAt(artifact.confirm_cases, 0).instruction = "substituted hidden instruction"
    await writeFile(confirmPath, JSON.stringify(artifact), "utf8")

    await expect(
      loadLocalPrivateCases(root, authored.draft.content_digest, "held_out"),
    ).rejects.toBeDefined()
  })

  it("opens private material only for the requested development-stage split", async () => {
    const exploreRoot = await createRoot()
    const exploreAuthored = await authorLocalEvalset(exploreRoot, createSpec(), NO_EARLIER_DRAFT)
    await approveLocalEvalset(
      exploreRoot,
      exploreAuthored.draft.content_digest,
      approvalFor(exploreAuthored.public_case_ids),
    )
    const confirmPath = privatePath(
      exploreRoot,
      exploreAuthored.draft.evalset.content_digest,
      "confirm.json",
    )
    await rename(confirmPath, `${confirmPath}.unavailable`)
    await expect(
      loadLocalPrivateCases(exploreRoot, exploreAuthored.draft.content_digest, "held_in"),
    ).resolves.toHaveLength(exploreAuthored.partition.explore_case_ids.length)

    const confirmRoot = await createRoot()
    const confirmAuthored = await authorLocalEvalset(confirmRoot, createSpec(), NO_EARLIER_DRAFT)
    await approveLocalEvalset(
      confirmRoot,
      confirmAuthored.draft.content_digest,
      approvalFor(confirmAuthored.public_case_ids),
    )
    const explorePath = privatePath(
      confirmRoot,
      confirmAuthored.draft.evalset.content_digest,
      "explore.json",
    )
    await rename(explorePath, `${explorePath}.unavailable`)
    await expect(
      loadLocalPrivateCases(confirmRoot, confirmAuthored.draft.content_digest, "held_out"),
    ).resolves.toHaveLength(confirmAuthored.partition.confirm_case_ids.length)
  })

  it("requires an explicit complete approval with no placeholder metadata", async () => {
    const root = await createRoot()
    const authored = await authorLocalEvalset(root, createSpec(), NO_EARLIER_DRAFT)
    const valid = approvalFor(authored.public_case_ids)

    await expect(
      approveLocalEvalset(root, authored.draft.content_digest, {
        ...valid,
        reviewer_id: "   ",
      }),
    ).rejects.toBeDefined()
    await expect(
      approveLocalEvalset(root, authored.draft.content_digest, {
        ...valid,
        case_ids: authored.public_case_ids.slice(1),
      }),
    ).rejects.toMatchObject({ code: "CASE_LIST_MISMATCH" })
    await expect(
      approveLocalEvalset(root, authored.draft.content_digest, {
        ...valid,
        leakage_checklist: { ...CHECKLIST, private_confirm_separated: false },
      }),
    ).rejects.toBeDefined()
  })

  it("rejects NUL instructions before private material or approval is stored", async () => {
    const root = await createRoot()
    const spec = createSpec()
    requiredAt(spec.cases, 0).instruction = "unrepresentable\0instruction"

    await expect(authorLocalEvalset(root, spec, NO_EARLIER_DRAFT)).rejects.toThrow(
      "pinned Pi prompt transport cannot represent it",
    )
  })

  it("propagates private-body changes through the correct independent digest chain", async () => {
    const baseline = await authorLocalEvalset(await createRoot(), createSpec(), NO_EARLIER_DRAFT)
    const changedExploreSpec = createSpec()
    requiredAt(changedExploreSpec.cases, 1).verifier_body = "changed explore verifier body"
    const changedExplore = await authorLocalEvalset(
      await createRoot(),
      changedExploreSpec,
      NO_EARLIER_DRAFT,
    )
    const changedConfirmSpec = createSpec()
    requiredAt(changedConfirmSpec.cases, 0).verifier_body = "changed confirm verifier body"
    const changedConfirm = await authorLocalEvalset(
      await createRoot(),
      changedConfirmSpec,
      NO_EARLIER_DRAFT,
    )

    expect(requiredAt(changedExplore.draft.evalset.cases, 1).source.content_digest).toBe(
      requiredAt(baseline.draft.evalset.cases, 1).source.content_digest,
    )
    expect(requiredAt(changedExplore.draft.evalset.cases, 1).verifier.verifier_digest).not.toBe(
      requiredAt(baseline.draft.evalset.cases, 1).verifier.verifier_digest,
    )
    expect(changedExplore.draft.evalset.content_digest).not.toBe(
      baseline.draft.evalset.content_digest,
    )
    expect(changedExplore.draft.content_digest).not.toBe(baseline.draft.content_digest)
    expect(changedExplore.private_explore_digest).not.toBe(baseline.private_explore_digest)
    expect(changedExplore.private_confirm_digest).not.toBe(baseline.private_confirm_digest)
    expect(changedConfirm.private_confirm_digest).not.toBe(baseline.private_confirm_digest)
    expect(changedConfirm.private_explore_digest).not.toBe(baseline.private_explore_digest)
  })

  it("generates and keeps a private salt for a synthetic fixture spec that writes none", async () => {
    const root = await createRoot()
    const { salt: _salt, ...splitPolicy } = createSpec().split_policy
    const spec = { ...createSpec(), split_policy: splitPolicy }

    const authored = await authorLocalEvalset(root, spec, NO_EARLIER_DRAFT)
    const again = await authorLocalEvalset(root, spec, NO_EARLIER_DRAFT)

    expect(authored.split_salt_record).toBe("created")
    expect(authored.draft.evalset.split_policy.salt).toMatch(/^[A-Za-z0-9+/]{43}=$/u)
    expect(authored.draft.split_salt_origin).toBe("csprng_generated")
    expect(again.split_salt_record).toBe("reused")
    expect(again.draft.content_digest).toBe(authored.draft.content_digest)
  })

  it("keeps a synthetic fixture's own salt and pins that assignment", async () => {
    const root = await createRoot()

    const authored = await authorLocalEvalset(root, createSpec(), NO_EARLIER_DRAFT)

    expect(authored.split_salt_record).toBe("created")
    expect(authored.draft.evalset.split_policy.salt).toBe("local-authoring-v1")
    expect(authored.draft).not.toHaveProperty("split_salt_origin")
    const recordDirectory = join(root, ".goppi/authoring/private/split-salts")
    const recordName = (await readdir(recordDirectory))[0]
    if (recordName === undefined) throw new Error("missing split salt record")
    expect(recordName).toMatch(/^[0-9a-f]{64}\.json$/u)
    expect(JSON.parse(await readFile(join(recordDirectory, recordName), "utf8"))).toMatchObject({
      evalset_id: "local-authoring-v1",
      salt: "local-authoring-v1",
      origin: "synthetic_fixture_fixed",
      schema: "goppi.private_split_salt.v1",
    })
  })

  it("keeps the v1 draft path compatible without a private explore artifact", async () => {
    const root = await createRoot()
    const evalset = createSyntheticPilotEvalset()

    await expect(
      draftEvalset({
        projectFile: join(root, "goppi.project.json"),
        evalset,
        privateConfirm: createSyntheticPrivateConfirmArtifact(),
      }),
    ).resolves.toMatchObject({ evalset: { content_digest: evalset.content_digest } })
  })
})

function createSpec() {
  return {
    schema: "goppi.evalset_authoring_spec.v1" as const,
    evalset_id: "local-authoring-v1",
    created_at: "2026-09-10T00:00:00Z",
    classification: "synthetic_fixture" as const,
    split_policy: {
      schema: "goppi.split_policy.v1" as const,
      algorithm: "sha256_threshold_v1" as const,
      salt: "local-authoring-v1",
      confirm_fraction: 0.5,
    },
    cases: Array.from({ length: 8 }, (_, index) => {
      const caseId = `local-${String(index + 1).padStart(3, "0")}`
      return {
        case_id: caseId,
        family: "local-synthetic-conformance",
        instruction: `private-or-public-instruction:${caseId}`,
        verifier: { verifier_id: "local-conformance-verifier-v1", outcome: "binary" as const },
        budget: {
          max_steps: 2,
          max_tokens: 256,
          max_cost_usd: 0,
          timeout_ms: 5_000,
        },
        source: { kind: "synthetic" as const, reference: `local/${caseId}` },
        verifier_body: `private-verifier-body:${caseId}`,
      }
    }),
  }
}

function specWithCandidateCalls(prefix = "calc") {
  const base = createSpec()
  return {
    ...base,
    cases: base.cases.map((entry) => ({
      ...entry,
      verifier: { verifier_id: CANDIDATE_JSON_SCORER_ID, outcome: "binary" as const },
      verifier_body: createCompareVerifierProgram({
        kind: "json",
        expected: JSON.stringify({ case_id: entry.case_id }),
      }).body,
      candidate_call: {
        schema: "goppi.candidate_json_call.v1" as const,
        module_path: `src/${prefix}-${entry.case_id}.js`,
        export_name: "calc",
        arguments: [] as const,
      },
    })),
  }
}

function approvalFor(caseIds: readonly string[]) {
  return {
    schema: "goppi.evalset_approval_spec.v1" as const,
    decision: "approved" as const,
    reviewer_id: "reviewer-local-1",
    decided_at: "2026-09-10T01:00:00Z",
    leakage_checklist: CHECKLIST,
    case_ids: caseIds,
  }
}

async function createRoot(): Promise<string> {
  return temporaryDirectory("goppi-local-authoring-")
}

function privatePath(root: string, evalsetDigest: string, filename: string): string {
  return join(root, ".goppi/evalset/private", evalsetDigest.slice("sha256:".length), filename)
}

type PrivateExploreJson = {
  explore_cases: { case_id: string; verifier_body: string; content_digest: string }[]
  content_digest: string
}

function requiredAt<T>(values: readonly T[], index: number): T {
  const value = values[index]
  if (value === undefined) throw new Error(`missing fixture value at index ${index}`)
  return value
}
