import { createHash } from "node:crypto"
import { lstat, readdir, readFile, readlink } from "node:fs/promises"
import { join } from "node:path"

import {
  calculateHoldoutCaseFingerprint,
  type HoldoutExposureIdentity,
} from "../../../src/application/live-execution/holdout-exposure.js"
import { HOLDOUT_EXPOSURE_LIMITATIONS } from "../../../src/application/live-execution/holdout-exposure-contracts.js"

export const RECEIPT_KEY = new Uint8Array(32).fill(7)

export function runDigest(seed: string): string {
  return `sha256:${createHash("sha256").update(seed).digest("hex")}`
}

export function exposureIdentity(
  runSeed: string,
  overrides: Partial<HoldoutExposureIdentity> = {},
): HoldoutExposureIdentity {
  return {
    run_id: runDigest(runSeed),
    plan_digest: runDigest("plan"),
    execution_identity_digest: runDigest("execution"),
    approved_draft_digest: runDigest("draft"),
    evalset_digest: runDigest("evalset"),
    assignment_digest: runDigest("assignment"),
    baseline_snapshot_digest: runDigest("baseline"),
    candidate_snapshot_digest: runDigest("candidate"),
    planned_repeats: 1,
    ...overrides,
  }
}

export type ExposureCase = Readonly<{
  case_id: string
  instruction: string
  verifier_body: string
  verifier_digest: string
  outcome: "binary" | "scalar"
}>

export function exposureCases(count: number, prefix = "case"): ExposureCase[] {
  return Array.from({ length: count }, (_, index) => ({
    case_id: `${prefix}-${String(index).padStart(5, "0")}`,
    instruction: `PRIVATE_INSTRUCTION_CANARY_${index}`,
    verifier_body: `PRIVATE_VERIFIER_CANARY_${index}`,
    verifier_digest: runDigest(`verifier-${index}`),
    outcome: "binary" as const,
  }))
}

/** Mirrors the fields admission computes before history is observed. */
export function receiptMaterial(
  identity: HoldoutExposureIdentity,
  cases: readonly ExposureCase[],
  key: Uint8Array = RECEIPT_KEY,
) {
  return {
    schema: "goppi.holdout_exposure_receipt.v1" as const,
    ...identity,
    stage: "held_out" as const,
    cases: cases.map((evalCase) => ({
      case_id: evalCase.case_id,
      case_fingerprint: calculateHoldoutCaseFingerprint(key, evalCase),
    })),
    ...HOLDOUT_EXPOSURE_LIMITATIONS,
  }
}

export function receiptFile(root: string, runId: string): string {
  return join(root, ".goppi/holdout-exposures", runId.slice("sha256:".length), "receipt.json")
}

export function receiptDirectory(root: string, runId: string): string {
  return join(root, ".goppi/holdout-exposures", runId.slice("sha256:".length))
}

/** Byte, inode, mode, and link inventory used to prove read paths never mutate storage. */
export async function storageInventory(root: string): Promise<Record<string, string>> {
  const inventory: Record<string, string> = {}
  const visit = async (relative: string): Promise<void> => {
    const absolute = join(root, relative)
    const stats = await lstat(absolute)
    const identity = `${stats.ino}:${(stats.mode & 0o7777).toString(8)}:${stats.nlink}:${stats.mtimeMs}`
    if (stats.isSymbolicLink()) {
      inventory[relative] = `link:${identity}:${await readlink(absolute)}`
    } else if (stats.isDirectory()) {
      inventory[relative] = `dir:${identity}`
      for (const name of (await readdir(absolute)).sort()) await visit(join(relative, name))
    } else {
      const digest = createHash("sha256")
        .update(await readFile(absolute))
        .digest("hex")
      inventory[relative] = `file:${identity}:${stats.size}:${digest}`
    }
  }
  await visit(".")
  return inventory
}
