import { createHmac, randomUUID } from "node:crypto"
import { mkdirSync, renameSync, writeFileSync } from "node:fs"
import {
  chmod,
  link,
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

import { afterEach, describe, expect, it, vi } from "vitest"

import {
  admitHoldoutExposure,
  calculateHoldoutCaseFingerprint,
  HoldoutExposureError,
  holdoutExposureReceiptExists,
  readHoldoutExposureReceipt,
  sealHoldoutExposureReceipt,
  verifyHoldoutExposureBinding,
} from "../../../src/application/live-execution/holdout-exposure.js"
import {
  HOLDOUT_EXPOSURE_LIMITS,
  HOLDOUT_EXPOSURE_VIEW_READ_BYTES,
} from "../../../src/application/live-execution/holdout-exposure-contracts.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import { createCompareVerifierProgram } from "../../../src/verifier/compare-verifier-scripts.js"
import { UNALLOCATABLE_PID } from "../../runtime/unallocatable-pid.js"
import {
  exposureCases,
  exposureIdentity,
  RECEIPT_KEY,
  receiptDirectory,
  receiptFile,
  receiptMaterial,
  runDigest,
  storageInventory,
} from "./holdout-exposure-fixtures.js"

const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

async function projectRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-holdout-exposure-"))
  roots.add(root)
  return root
}

function admit(
  root: string,
  runSeed: string,
  cases = exposureCases(2),
  options: Omit<
    Parameters<typeof admitHoldoutExposure>[0],
    "projectRoot" | "key" | "identity" | "cases"
  > & {
    readonly key?: Uint8Array
    readonly identity?: ReturnType<typeof exposureIdentity>
  } = {},
) {
  const { key, identity, ...rest } = options
  return admitHoldoutExposure({
    projectRoot: root,
    key: key ?? RECEIPT_KEY,
    identity: identity ?? exposureIdentity(runSeed),
    cases,
    ...rest,
  })
}

describe("held-out case fingerprints", () => {
  it("keeps a v1 held-out exposure identity when only private v2 blinding changes", () => {
    const candidate_call = {
      schema: "goppi.candidate_json_call.v1" as const,
      module_path: "src/answer.js",
      export_name: "answer",
      arguments: [] as const,
      commitment_nonce: "c".repeat(64),
    }
    const original = {
      instruction: "return the synthetic value",
      verifier_body: createCompareVerifierProgram({ kind: "json", expected: "true" }).body,
      outcome: "binary" as const,
      candidate_call,
    }
    const blinded = {
      ...original,
      verifier_body: createCompareVerifierProgram({
        kind: "json",
        expected: "true",
        commitment_nonce: "a".repeat(64),
      }).body,
    }
    expect(calculateHoldoutCaseFingerprint(RECEIPT_KEY, blinded)).toBe(
      calculateHoldoutCaseFingerprint(RECEIPT_KEY, original),
    )
    expect(
      calculateHoldoutCaseFingerprint(RECEIPT_KEY, {
        ...blinded,
        verifier_body: createCompareVerifierProgram({
          kind: "json",
          expected: "false",
          commitment_nonce: "b".repeat(64),
        }).body,
      }),
    ).not.toBe(calculateHoldoutCaseFingerprint(RECEIPT_KEY, original))
  })

  it("binds a released candidate call without changing the old no-call vector", () => {
    const base = { instruction: "solve", verifier_body: "expected", outcome: "binary" as const }
    const call = {
      schema: "goppi.candidate_json_call.v1" as const,
      module_path: "src/calc.js",
      export_name: "calc",
      arguments: [] as const,
      commitment_nonce: "c".repeat(64),
    }

    expect(
      calculateHoldoutCaseFingerprint(RECEIPT_KEY, { ...base, candidate_call: call }),
    ).not.toBe(calculateHoldoutCaseFingerprint(RECEIPT_KEY, base))
    expect(
      calculateHoldoutCaseFingerprint(RECEIPT_KEY, {
        ...base,
        candidate_call: { ...call, module_path: "src/other.js" },
      }),
    ).not.toBe(calculateHoldoutCaseFingerprint(RECEIPT_KEY, { ...base, candidate_call: call }))
  })

  it("matches an independent keyed, length-prefixed reconstruction", () => {
    const material = {
      instruction: "solve ✓",
      verifier_body: "assert()",
      outcome: "binary" as const,
    }
    const expected = createHmac("sha256", RECEIPT_KEY)
      .update("goppi:holdout-case-fingerprint:v1\0")
      .update(`${Buffer.byteLength("solve ✓")}:solve ✓`)
      .update(`${Buffer.byteLength("assert()")}:assert()`)
      .update("6:binary")
      .digest("hex")

    expect(calculateHoldoutCaseFingerprint(RECEIPT_KEY, material)).toBe(`sha256:${expected}`)
  })

  it("ignores labels but binds every private material component, boundary, and the key", () => {
    const base = { instruction: "ab", verifier_body: "c", outcome: "binary" as const }
    const fingerprint = calculateHoldoutCaseFingerprint(RECEIPT_KEY, base)

    expect(
      calculateHoldoutCaseFingerprint(RECEIPT_KEY, {
        ...base,
        case_id: "renamed",
        verifier_digest: runDigest("other-label"),
      } as typeof base),
    ).toBe(fingerprint)
    for (const changed of [
      { ...base, instruction: "ab " },
      { ...base, verifier_body: "c;" },
      { ...base, outcome: "scalar" as const },
      { ...base, instruction: "a", verifier_body: "bc" },
    ]) {
      expect(calculateHoldoutCaseFingerprint(RECEIPT_KEY, changed)).not.toBe(fingerprint)
    }
    expect(calculateHoldoutCaseFingerprint(new Uint8Array(32).fill(8), base)).not.toBe(fingerprint)
  })
})

describe("held-out exposure receipt admission", () => {
  it("publishes an authenticated receipt that carries only public ids, fingerprints, and limitations", async () => {
    const root = await projectRoot()
    const cases = exposureCases(3)
    const receipt = await admit(root, "first", cases)

    const bytes = await readFile(receiptFile(root, receipt.run_id), "utf8")
    expect(bytes).toBe(`${canonicalJson(receipt)}\n`)
    expect(receipt).toMatchObject({
      schema: "goppi.holdout_exposure_receipt.v1",
      stage: "held_out",
      history_observation: { status: "scan_complete", reason_codes: [], receipts: [] },
      scope: "best_effort_project_local_receipts",
      coverage_limitation: "concurrent_or_untracked_admissions_may_be_absent",
      prior_history: "unknown_outside_observed_receipts",
      actual_workload_reads: "not_measured",
    })
    const { content_digest, authentication_tag, ...payload } = receipt
    expect(content_digest).toBe(
      calculateLengthPrefixedSha256(["goppi:holdout-exposure-receipt:v1", canonicalJson(payload)]),
    )
    expect(authentication_tag).toBe(
      `sha256:${createHmac("sha256", RECEIPT_KEY)
        .update("goppi:holdout-exposure-receipt-auth:v1\0")
        .update(canonicalJson({ ...payload, content_digest }))
        .digest("hex")}`,
    )
    expect(receipt.cases).toEqual(receiptMaterial(exposureIdentity("first"), cases).cases)
    expect(bytes).not.toMatch(/PRIVATE_(INSTRUCTION|VERIFIER)_CANARY/)
  })

  it("reuses the current receipt on retry with zero history reads and zero writes", async () => {
    const root = await projectRoot()
    const first = await admit(root, "retry")
    await mkdir(join(root, ".goppi/holdout-exposures/not-a-run"), { mode: 0o700 })
    const before = await storageInventory(root)
    const now = vi.fn(() => 0)

    const again = await admit(root, "retry", exposureCases(2), { now })

    expect(again).toEqual(first)
    expect(now).not.toHaveBeenCalled()
    expect(await storageInventory(root)).toEqual(before)
  })

  it("adopts a concurrent same-run winner whose only difference is its observed history", async () => {
    const root = await projectRoot()
    await admit(root, "prior")
    const identity = exposureIdentity("raced")
    const cases = exposureCases(2)
    const winner = sealHoldoutExposureReceipt(
      {
        ...receiptMaterial(identity, cases),
        history_observation: {
          status: "scan_incomplete",
          reason_codes: ["time_limit"],
          receipts: [],
        },
      },
      RECEIPT_KEY,
    )
    let published = false
    const now = () => {
      if (!published) {
        // Linearize a competing publisher after this admission's self check.
        mkdirSync(receiptDirectory(root, identity.run_id), { recursive: true, mode: 0o700 })
        writeFileSync(receiptFile(root, identity.run_id), `${canonicalJson(winner)}\n`, {
          mode: 0o600,
          flag: "wx",
        })
        published = true
      }
      return 0
    }

    const adopted = await admit(root, "raced", cases, { identity, now })

    expect(published).toBe(true)
    expect(adopted).toEqual(winner)
    expect(await readFile(receiptFile(root, identity.run_id), "utf8")).toBe(
      `${canonicalJson(winner)}\n`,
    )
  })

  it("refuses a concurrent same-run winner with different material before release", async () => {
    const root = await projectRoot()
    const identity = exposureIdentity("raced-material")
    const winner = sealHoldoutExposureReceipt(
      {
        ...receiptMaterial(identity, exposureCases(2, "other")),
        history_observation: { status: "scan_complete", reason_codes: [], receipts: [] },
      },
      RECEIPT_KEY,
    )
    let published = false
    const now = () => {
      if (!published) {
        mkdirSync(receiptDirectory(root, identity.run_id), { recursive: true, mode: 0o700 })
        writeFileSync(receiptFile(root, identity.run_id), `${canonicalJson(winner)}\n`, {
          mode: 0o600,
          flag: "wx",
        })
        published = true
      }
      return 0
    }

    await expect(
      admit(root, "raced-material", exposureCases(2), { identity, now }),
    ).rejects.toMatchObject({
      code: "HOLDOUT_EXPOSURE_RECEIPT_CONFLICT",
    })
  })

  it("keeps one immutable receipt when same-run publishers race with different histories", async () => {
    const root = await projectRoot()
    await admit(root, "prior-a")
    await admit(root, "prior-b")

    const results = await Promise.all([
      admit(root, "burst"),
      admit(root, "burst", exposureCases(2), { limits: { maxPriorReceipts: 0 } }),
      admit(root, "burst", exposureCases(2), { limits: { maxPriorReceipts: 1 } }),
      admit(root, "burst", exposureCases(2), { limits: { maxDiscoveryEntries: 1 } }),
    ])

    const stored = JSON.parse(await readFile(receiptFile(root, runDigest("burst")), "utf8"))
    for (const result of results) expect(result).toEqual(stored)
    expect(Object.keys(await storageInventory(receiptDirectory(root, runDigest("burst"))))).toEqual(
      [".", "receipt.json"],
    )
  })

  const conflicts: ReadonlyArray<
    readonly [
      string,
      Readonly<{
        cases?: ReturnType<typeof exposureCases>
        identity?: ReturnType<typeof exposureIdentity>
      }>,
    ]
  > = [
    [
      "changed instruction",
      {
        cases: exposureCases(2).map((c, i) => (i ? c : { ...c, instruction: `${c.instruction}!` })),
      },
    ],
    [
      "renamed case",
      { cases: exposureCases(2).map((c, i) => (i ? c : { ...c, case_id: "renamed" })) },
    ],
    [
      "different plan",
      { identity: exposureIdentity("identity", { plan_digest: runDigest("other-plan") }) },
    ],
    ["different repeats", { identity: exposureIdentity("identity", { planned_repeats: 2 }) }],
  ]
  it.each(conflicts)(
    "refuses an existing receipt with a %s and never rewrites it",
    async (_label, change) => {
      const root = await projectRoot()
      await admit(root, "identity")
      const before = await storageInventory(root)

      await expect(
        admit(root, "identity", change.cases ?? exposureCases(2), {
          ...(change.identity === undefined ? {} : { identity: change.identity }),
        }),
      ).rejects.toMatchObject({ code: "HOLDOUT_EXPOSURE_RECEIPT_CONFLICT" })
      expect(await storageInventory(root)).toEqual(before)
    },
  )

  it("never leaks private material through conflict errors", async () => {
    const root = await projectRoot()
    await admit(root, "leak")
    const failure = await admit(
      root,
      "leak",
      exposureCases(2).map((c) => ({ ...c, instruction: "PRIVATE_CONFLICT_CANARY" })),
    ).catch((cause: unknown) => cause)

    expect(failure).toBeInstanceOf(HoldoutExposureError)
    expect(JSON.stringify(failure, Object.getOwnPropertyNames(failure))).not.toContain(
      "PRIVATE_CONFLICT_CANARY",
    )
  })
})

describe("bounded prior-receipt discovery", () => {
  it("captures valid prior receipts and records precise codes for unrelated damage without repairing it", async () => {
    const root = await projectRoot()
    const valid = await admit(root, "valid-prior")
    const exposures = join(root, ".goppi/holdout-exposures")
    const damaged = async (seed: string) => {
      const directory = receiptDirectory(root, runDigest(seed))
      await mkdir(directory, { mode: 0o700 })
      return join(directory, "receipt.json")
    }
    await damaged("missing-receipt")
    await writeFile(await damaged("malformed"), "{", { mode: 0o600 })
    const foreign = await admit(root, "wrong-key", exposureCases(1), {
      key: new Uint8Array(32).fill(9),
    })
    await symlink(receiptFile(root, valid.run_id), await damaged("symlinked"))
    const wrongMode = await damaged("wrong-mode")
    await writeFile(wrongMode, await readFile(receiptFile(root, foreign.run_id)), { mode: 0o600 })
    await chmod(wrongMode, 0o644)
    const residue = receiptDirectory(root, runDigest("residue"))
    await mkdir(residue, { mode: 0o700 })
    await writeFile(join(residue, `.receipt.json.999999.${randomUUID()}.tmp`), "{}", {
      mode: 0o600,
    })
    await writeFile(
      await damaged("oversized"),
      " ".repeat(HOLDOUT_EXPOSURE_LIMITS.maxReceiptBytes + 1),
      {
        mode: 0o600,
      },
    )
    await writeFile(await damaged("substituted"), await readFile(receiptFile(root, valid.run_id)), {
      mode: 0o600,
    })
    await mkdir(join(exposures, "not-a-run"), { mode: 0o700 })
    const before = await storageInventory(root)

    const receipt = await admit(root, "observer")

    expect(receipt.history_observation).toEqual({
      status: "scan_incomplete",
      reason_codes: ["invalid_entry", "invalid_receipt", "unavailable_receipt"],
      receipts: [{ run_id: valid.run_id, receipt_digest: valid.content_digest }],
    })
    expect(receipt.coverage_limitation).toBe("concurrent_or_untracked_admissions_may_be_absent")
    const after = await storageInventory(root)
    for (const [path, entry] of Object.entries(before)) {
      if (path !== "." && !path.endsWith("holdout-exposures")) expect(after[path]).toBe(entry)
    }
  })

  const isolatedDamage: ReadonlyArray<
    readonly [
      string,
      "invalid_entry" | "invalid_receipt" | "unavailable_receipt",
      (root: string) => Promise<void>,
    ]
  > = [
    [
      "a run directory without a receipt",
      "unavailable_receipt",
      async (root) => {
        await mkdir(receiptDirectory(root, runDigest("empty")), { recursive: true, mode: 0o700 })
      },
    ],
    [
      "malformed receipt bytes",
      "invalid_receipt",
      async (root) => {
        await mkdir(receiptDirectory(root, runDigest("malformed")), {
          recursive: true,
          mode: 0o700,
        })
        await writeFile(receiptFile(root, runDigest("malformed")), "{", { mode: 0o600 })
      },
    ],
    [
      "an oversized receipt",
      "invalid_receipt",
      async (root) => {
        await mkdir(receiptDirectory(root, runDigest("oversized")), {
          recursive: true,
          mode: 0o700,
        })
        await writeFile(
          receiptFile(root, runDigest("oversized")),
          " ".repeat(HOLDOUT_EXPOSURE_LIMITS.maxReceiptBytes + 1),
          { mode: 0o600 },
        )
      },
    ],
    [
      "a receipt authenticated by another key",
      "invalid_receipt",
      async (root) => {
        await admit(root, "foreign", exposureCases(1), { key: new Uint8Array(32).fill(9) })
      },
    ],
    [
      "a receipt copied from another run",
      "invalid_receipt",
      async (root) => {
        const donor = await admit(root, "donor")
        await mkdir(receiptDirectory(root, runDigest("copied")), { recursive: true, mode: 0o700 })
        await writeFile(
          receiptFile(root, runDigest("copied")),
          await readFile(receiptFile(root, donor.run_id)),
          {
            mode: 0o600,
          },
        )
        await rm(receiptDirectory(root, donor.run_id), { recursive: true })
      },
    ],
    [
      "a symbolic-link receipt",
      "unavailable_receipt",
      async (root) => {
        const target = join(root, "outside.json")
        await writeFile(target, "{}", { mode: 0o600 })
        await mkdir(receiptDirectory(root, runDigest("linked")), { recursive: true, mode: 0o700 })
        await symlink(target, receiptFile(root, runDigest("linked")))
      },
    ],
    [
      "a non-private receipt mode",
      "unavailable_receipt",
      async (root) => {
        await mkdir(receiptDirectory(root, runDigest("mode")), { recursive: true, mode: 0o700 })
        await writeFile(receiptFile(root, runDigest("mode")), "{}", { mode: 0o600 })
        await chmod(receiptFile(root, runDigest("mode")), 0o644)
      },
    ],
    [
      "abandoned publication residue",
      "unavailable_receipt",
      async (root) => {
        await mkdir(receiptDirectory(root, runDigest("residue")), { recursive: true, mode: 0o700 })
        await writeFile(
          join(
            receiptDirectory(root, runDigest("residue")),
            `.receipt.json.999999.${randomUUID()}.tmp`,
          ),
          "{}",
          { mode: 0o600 },
        )
      },
    ],
    [
      "a regular file with a run-shaped name",
      "unavailable_receipt",
      async (root) => {
        await mkdir(join(root, ".goppi/holdout-exposures"), { recursive: true, mode: 0o700 })
        await writeFile(receiptDirectory(root, runDigest("plain-file")), "{}", { mode: 0o600 })
      },
    ],
    [
      "a symbolic-link run directory",
      "unavailable_receipt",
      async (root) => {
        const outside = join(root, "outside-run")
        await mkdir(outside, { mode: 0o700 })
        await writeFile(join(outside, "receipt.json"), "{}", { mode: 0o600 })
        await mkdir(join(root, ".goppi/holdout-exposures"), { recursive: true, mode: 0o700 })
        await symlink(outside, receiptDirectory(root, runDigest("linked-directory")))
      },
    ],
    [
      "a name that is not a run identifier",
      "invalid_entry",
      async (root) => {
        await mkdir(join(root, ".goppi/holdout-exposures/not-a-run"), {
          recursive: true,
          mode: 0o700,
        })
      },
    ],
  ]
  it.each(isolatedDamage)("maps %s alone to exactly %s", async (_label, code, damage) => {
    const root = await projectRoot()
    await damage(root)

    const receipt = await admit(root, "isolated-observer")

    expect(receipt.history_observation).toEqual({
      status: "scan_incomplete",
      reason_codes: [code],
      receipts: [],
    })
  })

  it("ignores hidden operating-system metadata in the receipts root", async () => {
    const root = await projectRoot()
    const prior = await admit(root, "visible-prior")
    await writeFile(join(root, ".goppi/holdout-exposures/.DS_Store"), "metadata", { mode: 0o600 })
    await mkdir(join(root, ".goppi/holdout-exposures/.Spotlight-V100"), { mode: 0o700 })

    const receipt = await admit(root, "hidden-observer")

    expect(receipt.history_observation).toEqual({
      status: "scan_complete",
      reason_codes: [],
      receipts: [{ run_id: prior.run_id, receipt_digest: prior.content_digest }],
    })
  })

  it("does not call a replaced history directory a complete scan", async () => {
    const root = await projectRoot()
    const directory = join(root, ".goppi/holdout-exposures")
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await writeFile(join(directory, ".DS_Store"), "metadata", { mode: 0o600 })
    let calls = 0
    const receipt = await admit(root, "replaced-history", exposureCases(2), {
      now: () => {
        calls += 1
        if (calls === 2) {
          renameSync(directory, `${directory}-old`)
          mkdirSync(directory, { mode: 0o700 })
        }
        return 0
      },
    })

    expect(calls).toBeGreaterThanOrEqual(2)
    expect(receipt.history_observation).toEqual({
      status: "scan_incomplete",
      reason_codes: ["unavailable_receipt"],
      receipts: [],
    })
  })

  it("captures a deterministic sorted subset when the reference bound is reached", async () => {
    const root = await projectRoot()
    const priors = []
    for (const seed of ["p-3", "p-1", "p-2"]) priors.push(await admit(root, seed))
    const smallest = [...priors].sort((left, right) => (left.run_id < right.run_id ? -1 : 1))[0]

    const receipt = await admit(root, "bounded", exposureCases(2), {
      limits: { maxPriorReceipts: 1 },
    })

    expect(receipt.history_observation).toEqual({
      status: "scan_incomplete",
      reason_codes: ["receipt_limit"],
      receipts: [{ run_id: smallest?.run_id, receipt_digest: smallest?.content_digest }],
    })
  })

  it.each([
    ["entry_limit", { limits: { maxDiscoveryEntries: 1 } }],
    ["read_budget", { limits: { discoveryReadBytes: 16 } }],
  ] as const)("reports %s instead of silently truncating", async (code, options) => {
    const root = await projectRoot()
    await admit(root, "q-1")
    await admit(root, "q-2")

    const receipt = await admit(root, "limited", exposureCases(2), options)

    expect(receipt.history_observation.status).toBe("scan_incomplete")
    expect(receipt.history_observation.reason_codes).toEqual([code])
  })

  it("reports time_limit when the traversal deadline passes", async () => {
    const root = await projectRoot()
    await admit(root, "t-1")
    let tick = 0
    const now = () => (tick++ === 0 ? 0 : HOLDOUT_EXPOSURE_LIMITS.discoveryTimeMs + 1)

    const receipt = await admit(root, "slow", exposureCases(2), { now })

    expect(receipt.history_observation).toEqual({
      status: "scan_incomplete",
      reason_codes: ["time_limit"],
      receipts: [],
    })
  })

  it("keeps every captured reference re-readable within one view budget", () => {
    expect(
      HOLDOUT_EXPOSURE_LIMITS.discoveryReadBytes + HOLDOUT_EXPOSURE_LIMITS.maxReceiptBytes,
    ).toBe(HOLDOUT_EXPOSURE_VIEW_READ_BYTES)
  })

  it("pins the operational bounds", () => {
    expect(HOLDOUT_EXPOSURE_LIMITS).toEqual({
      maxCases: 10_000,
      maxReceiptBytes: 8 * 1024 * 1024,
      maxDiscoveryEntries: 5_000,
      discoveryTimeMs: 5_000,
      maxPriorReceipts: 500,
      // Leaves room for the run's own receipt inside one 64 MiB view budget.
      discoveryReadBytes: 56 * 1024 * 1024,
    })
  })
})

describe("admission size bounds", () => {
  it("accepts 10,000 held-out cases within the 8 MiB receipt bound", async () => {
    const root = await projectRoot()
    const receipt = await admit(root, "wide", exposureCases(10_000))

    expect(receipt.cases).toHaveLength(10_000)
    const bytes = await readFile(receiptFile(root, receipt.run_id))
    expect(bytes.length).toBeLessThanOrEqual(HOLDOUT_EXPOSURE_LIMITS.maxReceiptBytes)
  })

  it.each([
    ["10,001 cases", exposureCases(10_001), "HOLDOUT_EXPOSURE_CASE_LIMIT"],
    ["no cases", [], "HOLDOUT_EXPOSURE_CASE_LIMIT"],
    [
      "an oversized canonical receipt",
      exposureCases(10_000).map((c) => ({ ...c, case_id: `${c.case_id}-${"x".repeat(900)}` })),
      "HOLDOUT_EXPOSURE_RECEIPT_TOO_LARGE",
    ],
  ])(
    "refuses %s before any receipt write with an operational-size code",
    async (_label, cases, code) => {
      const root = await projectRoot()
      const failure = await admit(root, "refused", cases).catch((cause: unknown) => cause)

      expect(failure).toMatchObject({ code })
      expect(String(failure)).not.toMatch(/contamin|reuse|fresh|independ/i)
      expect(await holdoutExposureReceiptExists(root, runDigest("refused"))).toBe(false)
      expect(Object.keys(await storageInventory(root))).toEqual(["."])
    },
  )
})

describe("history-independent size refusal", () => {
  it("decides size refusals from held-out material alone, with room reserved for history", async () => {
    const cases = exposureCases(3)
    const materialBytes = Buffer.byteLength(
      canonicalJson(receiptMaterial(exposureIdentity("sized"), cases)),
    )
    const refusedRoot = await projectRoot()

    // Fits without history, but not once the 128 KiB history reserve is honored.
    await expect(
      admit(refusedRoot, "sized", cases, { limits: { maxReceiptBytes: materialBytes + 1_024 } }),
    ).rejects.toMatchObject({ code: "HOLDOUT_EXPOSURE_RECEIPT_TOO_LARGE" })
    expect(Object.keys(await storageInventory(refusedRoot))).toEqual(["."])

    const acceptedRoot = await projectRoot()
    for (const seed of ["h-1", "h-2", "h-3"]) await admit(acceptedRoot, seed)
    const accepted = await admit(acceptedRoot, "sized", cases, {
      limits: { maxReceiptBytes: materialBytes + 128 * 1_024 + 1_024 },
    })
    expect(accepted.history_observation.receipts).toHaveLength(3)
  })
})

describe("current receipt path failures", () => {
  it.each([
    ["malformed bytes", "invalid", async (file: string) => writeFile(file, "{", { mode: 0o600 })],
    [
      "an unauthenticated receipt",
      "invalid",
      async (file: string, root: string) => {
        const other = await admit(root, "current", exposureCases(2), {
          key: new Uint8Array(32).fill(9),
          identity: exposureIdentity("elsewhere"),
        })
        const bytes = (await readFile(receiptFile(root, other.run_id), "utf8")).replaceAll(
          other.run_id,
          runDigest("current"),
        )
        await writeFile(file, bytes, { mode: 0o600 })
      },
    ],
    [
      "a receipt substituted from another run",
      "invalid",
      async (file: string, root: string) => {
        const other = await admit(root, "donor")
        await writeFile(file, await readFile(receiptFile(root, other.run_id)), { mode: 0o600 })
      },
    ],
    [
      "a symbolic link",
      "blocked",
      async (file: string, root: string) => {
        const other = await admit(root, "link-target")
        await symlink(receiptFile(root, other.run_id), file)
      },
    ],
    [
      "a non-private mode",
      "blocked",
      async (file: string) => {
        await writeFile(file, "{}", { mode: 0o600 })
        await chmod(file, 0o644)
      },
    ],
    [
      "abandoned publication residue",
      "blocked",
      async (file: string, root: string) => unresolvableReceiptResidue(join(file, ".."), root),
    ],
  ] as const)(
    "refuses %s at the current run path and leaves it for the operator",
    async (_label, kind, damage) => {
      const root = await projectRoot()
      const directory = receiptDirectory(root, runDigest("current"))
      await mkdir(directory, { recursive: true, mode: 0o700 })
      await damage(join(directory, "receipt.json"), root)
      const before = await storageInventory(root)

      await expect(admit(root, "current")).rejects.toMatchObject({
        code:
          kind === "invalid"
            ? "HOLDOUT_EXPOSURE_RECEIPT_INVALID"
            : "HOLDOUT_EXPOSURE_RECEIPT_BLOCKED",
      })
      expect(await storageInventory(root)).toEqual(before)
    },
  )

  it("admits normally only after the operator resolves blocking residue", async () => {
    const root = await projectRoot()
    const directory = receiptDirectory(root, runDigest("resolved"))
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const residue = await unresolvableReceiptResidue(directory, root)
    await expect(admit(root, "resolved")).rejects.toMatchObject({
      code: "HOLDOUT_EXPOSURE_RECEIPT_BLOCKED",
    })

    await rm(residue)

    await expect(admit(root, "resolved")).resolves.toMatchObject({ run_id: runDigest("resolved") })
  })

  it("admits over a dead writer's temporary that never linked a receipt, removing only it", async () => {
    const root = await projectRoot()
    const directory = receiptDirectory(root, runDigest("pre-link"))
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await writeFile(
      join(directory, `.receipt.json.${UNALLOCATABLE_PID}.${randomUUID()}.tmp`),
      "{}",
      {
        mode: 0o600,
      },
    )

    await expect(admit(root, "pre-link")).resolves.toMatchObject({ run_id: runDigest("pre-link") })
    expect(await readdir(directory)).toEqual(["receipt.json"])
  })
})

describe("completed-result binding", () => {
  const binding = (receipt: Awaited<ReturnType<typeof admit>>) => ({
    run_id: receipt.run_id,
    plan_digest: receipt.plan_digest,
    execution_identity_digest: receipt.execution_identity_digest,
    baseline_snapshot_digest: receipt.baseline_snapshot_digest,
    candidate_snapshot_digest: receipt.candidate_snapshot_digest,
    planned_repeats: receipt.planned_repeats,
  })

  it("accepts only the run's matching authenticated receipt", async () => {
    const root = await projectRoot()
    const receipt = await admit(root, "bound")
    const recorded = { status: "recorded" as const, receipt_digest: receipt.content_digest }

    await expect(
      verifyHoldoutExposureBinding(root, { ...binding(receipt), binding: recorded }, RECEIPT_KEY),
    ).resolves.toBeUndefined()
    for (const input of [
      { ...binding(receipt), binding: { ...recorded, receipt_digest: runDigest("other") } },
      { ...binding(receipt), binding: recorded, plan_digest: runDigest("other") },
      { ...binding(receipt), binding: recorded, planned_repeats: 2 },
      { ...binding(receipt), binding: { status: "not_reached" as const } },
    ]) {
      await expect(verifyHoldoutExposureBinding(root, input, RECEIPT_KEY)).rejects.toMatchObject({
        code: "LOCAL_HOLDOUT_EXPOSURE_BINDING_INVALID",
      })
    }
    await expect(
      verifyHoldoutExposureBinding(
        root,
        { ...binding(receipt), binding: recorded },
        new Uint8Array(32),
      ),
    ).rejects.toMatchObject({ code: "LOCAL_HOLDOUT_EXPOSURE_BINDING_INVALID" })
  })

  it("accepts not_reached only while no receipt exists for the run", async () => {
    const root = await projectRoot()
    const identity = exposureIdentity("unreached")
    const input = { ...identity, binding: { status: "not_reached" as const } }
    const {
      approved_draft_digest: _a,
      evalset_digest: _e,
      assignment_digest: _s,
      ...notReached
    } = input

    await expect(
      verifyHoldoutExposureBinding(root, notReached, RECEIPT_KEY),
    ).resolves.toBeUndefined()
    await admit(root, "unreached")
    await expect(verifyHoldoutExposureBinding(root, notReached, RECEIPT_KEY)).rejects.toMatchObject(
      {
        code: "LOCAL_HOLDOUT_EXPOSURE_BINDING_INVALID",
      },
    )
  })

  it("classifies a missing recorded receipt as a binding failure", async () => {
    const root = await projectRoot()
    const receipt = await admit(root, "deleted")
    await rm(receiptFile(root, receipt.run_id))

    expect(await readHoldoutExposureReceipt(root, receipt.run_id, RECEIPT_KEY)).toEqual({
      kind: "missing",
    })
    await expect(
      verifyHoldoutExposureBinding(
        root,
        {
          ...binding(receipt),
          binding: { status: "recorded", receipt_digest: receipt.content_digest },
        },
        RECEIPT_KEY,
      ),
    ).rejects.toMatchObject({ code: "LOCAL_HOLDOUT_EXPOSURE_BINDING_INVALID" })
  })
})

/**
 * A dead writer's receipt temporary that is neither crash shape the private file owner resolves:
 * it holds two links and its second name is not the receipt.
 */
async function unresolvableReceiptResidue(directory: string, root: string): Promise<string> {
  const residue = join(directory, `.receipt.json.${UNALLOCATABLE_PID}.${randomUUID()}.tmp`)
  await writeFile(residue, "{}", { mode: 0o600 })
  await link(residue, join(root, `residue-second-name-${randomUUID()}`))
  return residue
}
