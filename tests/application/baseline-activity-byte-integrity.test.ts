import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, it } from "vitest"
import {
  BASELINE_ACTIVITY_STATEMENTS,
  sealBaselineActivityAttestation,
} from "../../src/application/baseline-discovery/baseline-activity-contracts.js"
import { createBaselineActivityStore } from "../../src/application/baseline-discovery/baseline-activity-store.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"

const KEY = new Uint8Array(32).fill(17)
const DIGEST = `sha256:${"a".repeat(64)}`
const ROOTS: string[] = []

afterEach(async () => {
  await Promise.all(ROOTS.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "goppi-attestation-bytes-"))
  ROOTS.push(root)
  await chmod(root, 0o700)
  const store = createBaselineActivityStore({
    projectRoot: root,
    alias: "run",
    key: KEY,
    budget: { remainingBytes: 1024 * 1024 },
  })
  const attestation = sealBaselineActivityAttestation(
    {
      schema: "goppi.baseline_activity_attestation.v1",
      attestation_id: "attestation-one",
      run_alias: "run",
      operation: "execute_baseline",
      suite_id: null,
      preparation_digest: DIGEST,
      intent_digest: null,
      admission_reservation_digest: DIGEST,
      admission_generation: 0,
      activity_state_digest: DIGEST,
      reconciliation_target_digest: DIGEST,
      operator_id: "reviewer",
      attested_at: "2026-10-29T00:00:00.000Z",
      decision: "attested_quiescent",
      statement: BASELINE_ACTIVITY_STATEMENTS.execute_baseline,
      attestation_generation: 0,
    },
    KEY,
  )
  const path = join(
    root,
    ".goppi/baseline-discoveries/run/activity-reconciliations/00000000/0000-attestation.json",
  )
  return { root, store, attestation, path }
}

it("refuses an authenticated attestation whose original bytes were normalized on read", async () => {
  const { store, attestation, path } = await fixture()
  await store.writeAttestation(attestation)
  expect(await store.readAttestation(0, 0)).toEqual(attestation)
  const altered = { ...attestation, operator_id: " reviewer " }
  await writeFile(path, `${canonicalJson(altered)}\n`, { mode: 0o600 })
  await expect(store.readAttestation(0, 0)).rejects.toMatchObject({
    code: "BASELINE_DISCOVERY_ARTIFACT_INVALID",
  })
  expect(await readFile(path, "utf8")).toBe(`${canonicalJson(altered)}\n`)
})

it("refuses to publish an attestation whose supplied bytes normalize before authentication", async () => {
  const { store, attestation, path } = await fixture()
  await expect(
    store.writeAttestation({ ...attestation, operator_id: " reviewer " }),
  ).rejects.toMatchObject({
    code: "BASELINE_DISCOVERY_ARTIFACT_INVALID",
  })
  await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" })
})
