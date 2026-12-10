import { createHash } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { calculateSplitPolicyDigest } from "../../src/evalset/digests.js"
import { authorLocalEvalset } from "../../src/evalset/local-authoring.js"
import { assignSplit } from "../../src/evalset/split.js"
import {
  CASE_IDS as CLI_CASE_IDS,
  syntheticSpec,
} from "../application/live-execution/split-salt-cli-fixture.js"

// A concurrent drafter is simulated where the record is linked into place: the hook writes the
// competing record first, so this draft's no-replace publication finds a winner already there.
// The publication links with the synchronous linkSync (no cancellation between its gate and the
// link), so the hook runs there and writes synchronously too.
const linkHook = vi.hoisted(() => ({
  before: undefined as ((target: string) => void) | undefined,
}))

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>()
  return {
    ...actual,
    linkSync: ((...args: Parameters<typeof actual.linkSync>) => {
      const hook = linkHook.before
      if (hook !== undefined && String(args[1]).includes("/split-salts/")) {
        linkHook.before = undefined
        hook(String(args[1]))
      }
      return actual.linkSync(...args)
    }) as typeof actual.linkSync,
  }
})

const EVALSET_ID = "split-salt-race-v1"
const CASE_IDS = Array.from({ length: 6 }, (_, index) => `split-salt-race-${index + 1}`)
const roots: string[] = []

afterEach(async () => {
  linkHook.before = undefined
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("split salt record contention", () => {
  it("rebuilds once with the winner's salt when another draft published the record first", async () => {
    const root = await createRoot()
    const winner = findSalt((splits) => new Set(splits).size === 2)
    linkHook.before = (target) => writeRecordAt(target, winner)

    const authored = await authorLocalEvalset(root, curatedSpec(), noEarlierDraft)

    expect(authored.split_salt_record).toBe("reused")
    expect(authored.draft.evalset.split_policy.salt).toBe(winner)
    expect(authored.draft.split_salt_origin).toBe("csprng_generated")
    expect(await readFile(join(root, recordPath()), "utf8")).toBe(recordText(winner))
    expect(await readdir(dirname(join(root, recordPath())))).toHaveLength(1)
    // The competing record was written at the link, as the test meant it to be.
    expect(linkHook.before).toBeUndefined()
  })

  it("refuses without drawing again when the winner's salt leaves this case set's split empty", async () => {
    const root = await createRoot()
    const winner = findSalt((splits) => new Set(splits).size === 1)
    linkHook.before = (target) => writeRecordAt(target, winner)

    await expect(authorLocalEvalset(root, curatedSpec(), noEarlierDraft)).rejects.toMatchObject({
      code: "PARTITION_INCOMPLETE",
    })

    expect(await readFile(join(root, recordPath()), "utf8")).toBe(recordText(winner))
    await expect(readdir(join(root, ".goppi/evalset/draft"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    // The competing record was written at the link, as the test meant it to be.
    expect(linkHook.before).toBeUndefined()
  })

  it("reads the record again before refusing, so a concurrent first draft is reused", async () => {
    const root = await createRoot()
    const winner = findSalt((splits) => new Set(splits).size === 2)

    const authored = await authorLocalEvalset(root, curatedSpec(), {
      hasEarlierDraft: async () => {
        writeRecordAt(join(root, recordPath()), winner)
        return true
      },
    })

    expect(authored.split_salt_record).toBe("reused")
    expect(authored.draft.evalset.split_policy.salt).toBe(winner)
  })

  it("lets one concurrent explicit assignment claim the ID and refuses a different salt", async () => {
    const root = await createRoot()
    const acceptsTwoSplits = (splits: readonly string[]) => new Set(splits).size === 2
    const winner = findSalt(acceptsTwoSplits, 0, CLI_CASE_IDS)
    const loser = findSalt(acceptsTwoSplits, 1_000, CLI_CASE_IDS)
    expect(loser).not.toBe(winner)
    linkHook.before = (target) =>
      writeRecordAt(target, winner, "split-salt-synthetic-v1", "synthetic_fixture_fixed")

    const results = await Promise.allSettled([
      authorLocalEvalset(root, syntheticSpec({ salt: loser }), noEarlierDraft),
      authorLocalEvalset(root, syntheticSpec({ salt: winner }), noEarlierDraft),
    ])

    const completed = results.filter(
      (result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof authorLocalEvalset>>> =>
        result.status === "fulfilled",
    )
    const refused = results.filter((result) => result.status === "rejected")
    expect(completed).toHaveLength(1)
    expect(refused).toHaveLength(1)
    expect(refused[0]).toMatchObject({ reason: { code: "SPLIT_ASSIGNMENT_MISMATCH" } })
    const winningResult = completed[0]
    if (winningResult === undefined) throw new Error("missing split salt winner")
    expect(winningResult.value.draft.evalset.split_policy.salt).toBe(winner)
    expect(await readFile(join(root, recordPath("split-salt-synthetic-v1")), "utf8")).toBe(
      recordText(winner, "split-salt-synthetic-v1", "synthetic_fixture_fixed"),
    )
    expect(await readdir(join(root, ".goppi/evalset/draft"))).toHaveLength(1)
    // The competing record was written at the link, as the test meant it to be.
    expect(linkHook.before).toBeUndefined()
  })

  it("lets one concurrent policy fraction claim the ID and refuses a moving split", async () => {
    const root = await createRoot()
    const salt = findSaltWithBothFractions(CLI_CASE_IDS, [0.3, 0.5])
    linkHook.before = (target) =>
      writeRecordAt(target, salt, "split-salt-synthetic-v1", "synthetic_fixture_fixed", 0.3)

    const results = await Promise.allSettled([
      authorLocalEvalset(root, syntheticSpec({ salt, confirmFraction: 0.3 }), noEarlierDraft),
      authorLocalEvalset(root, syntheticSpec({ salt, confirmFraction: 0.5 }), noEarlierDraft),
    ])
    const completed = results.filter(
      (result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof authorLocalEvalset>>> =>
        result.status === "fulfilled",
    )
    const refused = results.filter((result) => result.status === "rejected")

    expect(completed).toHaveLength(1)
    expect(refused).toHaveLength(1)
    expect(refused[0]).toMatchObject({ reason: { code: "SPLIT_ASSIGNMENT_MISMATCH" } })
    const winningResult = completed[0]
    if (winningResult === undefined) throw new Error("missing split policy winner")
    expect(winningResult.value.draft.evalset.split_policy.confirm_fraction).toBe(0.3)
    expect(await readFile(join(root, recordPath("split-salt-synthetic-v1")), "utf8")).toBe(
      recordText(salt, "split-salt-synthetic-v1", "synthetic_fixture_fixed", 0.3),
    )
    expect(await readdir(join(root, ".goppi/evalset/draft"))).toHaveLength(1)
    // The competing record was written at the link, as the test meant it to be.
    expect(linkHook.before).toBeUndefined()
  })
})

const noEarlierDraft = { hasEarlierDraft: async () => false }

async function createRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-split-salt-race-"))
  roots.push(root)
  return root
}

function recordPath(evalsetId = EVALSET_ID): string {
  const digest = calculateLengthPrefixedSha256(["goppi:private-split-salt-key:v1", evalsetId])
  return `.goppi/authoring/private/split-salts/${digest.slice("sha256:".length)}.json`
}

function recordText(
  salt: string,
  evalsetId = EVALSET_ID,
  origin?: "synthetic_fixture_fixed",
  confirmFraction = 0.5,
): string {
  return `${JSON.stringify({
    evalset_id: evalsetId,
    ...(origin === undefined ? {} : { origin }),
    salt,
    schema: "goppi.private_split_salt.v1",
    split_policy_digest: calculateSplitPolicyDigest({
      schema: "goppi.split_policy.v1",
      algorithm: "sha256_threshold_v1",
      salt,
      confirm_fraction: confirmFraction,
    }),
  })}\n`
}

function writeRecordAt(
  target: string,
  salt: string,
  evalsetId = EVALSET_ID,
  origin?: "synthetic_fixture_fixed",
  confirmFraction = 0.5,
): void {
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  writeFileSync(target, recordText(salt, evalsetId, origin, confirmFraction), { mode: 0o600 })
}

function findSalt(
  accept: (splits: readonly string[]) => boolean,
  start = 0,
  caseIds: readonly string[] = CASE_IDS,
): string {
  for (let index = 0; index < 100_000; index += 1) {
    const salt = createHash("sha256")
      .update(`split-salt-race-${index + start}`)
      .digest()
      .toString("base64")
    const splits = caseIds.map((caseId) =>
      assignSplit(caseId, {
        schema: "goppi.split_policy.v1",
        algorithm: "sha256_threshold_v1",
        salt,
        confirm_fraction: 0.5,
      }),
    )
    if (accept(splits)) return salt
  }
  throw new Error("no deterministic salt found")
}

function findSaltWithBothFractions(
  caseIds: readonly string[],
  fractions: readonly number[],
): string {
  for (let index = 0; index < 100_000; index += 1) {
    const salt = createHash("sha256")
      .update(`split-salt-fraction-race-${index}`)
      .digest()
      .toString("base64")
    if (
      fractions.every((confirm_fraction) => {
        const splits = new Set(
          caseIds.map((caseId) =>
            assignSplit(caseId, {
              schema: "goppi.split_policy.v1",
              algorithm: "sha256_threshold_v1",
              salt,
              confirm_fraction,
            }),
          ),
        )
        return splits.size === 2
      })
    )
      return salt
  }
  throw new Error("no salt leaves both splits nonempty at every fraction")
}

function curatedSpec() {
  return {
    schema: "goppi.evalset_authoring_spec.v1",
    evalset_id: EVALSET_ID,
    created_at: "2026-11-24T00:00:00Z",
    classification: "curated_development",
    split_policy: {
      schema: "goppi.split_policy.v1",
      algorithm: "sha256_threshold_v1",
      confirm_fraction: 0.5,
    },
    cases: CASE_IDS.map((caseId, index) => ({
      case_id: caseId,
      family: "split-salt-race",
      instruction: `Return ${index} plus ${index} as JSON with an answer field.`,
      verifier: { verifier_id: "split-salt-verifier-v1", outcome: "binary" },
      budget: { max_steps: 2, max_tokens: 256, max_cost_usd: 0, timeout_ms: 5_000 },
      source: { kind: "manual", reference: `manual:${caseId}` },
      verifier_body: JSON.stringify({ expected_answer: index * 2 }),
    })),
  }
}
