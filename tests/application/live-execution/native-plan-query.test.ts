import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import { storeLocalReference } from "../../../src/application/live-execution/references.js"
import {
  createLocalRunReservation,
  reserveLocalRun,
} from "../../../src/application/live-execution/run-store.js"
import { executeReadQuery } from "../../../src/application/run-query.js"
import { recordFixtureGate } from "./plan-version-fixtures.js"

const digest = `sha256:${"a".repeat(64)}`
describe("native plan read queries", () => {
  it("reports the missing native target without reading a competing Docker artifact", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "native-query-"))
    try {
      await storeLocalReference(root, "plan", "native-missing", digest, { backend: "native" })
      await mkdir(join(root, ".goppi/docker-plans"), { recursive: true, mode: 0o700 })
      await writeFile(join(root, `.goppi/docker-plans/${digest.slice(7)}.json`), "{}", {
        mode: 0o600,
      })
      // When
      const result = await executeReadQuery(root, {
        action: "validate_plan",
        plan: "native-missing",
      })
      // Then
      expect(result.data).toMatchObject({
        assessment_status: "unavailable",
        reason_codes: ["plan_unavailable"],
        evidence_refs: [`.goppi/native-plans/${digest.slice(7)}.json`],
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("returns the native selector for a reserved run without invoking an executor", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "native-query-reserved-"))
    try {
      const key = await loadLocalIntegrityKey(root, { create: true })
      await recordFixtureGate(root, "native", digest)
      await reserveLocalRun(
        root,
        createLocalRunReservation({
          schema: "goppi.local_run_reservation.v3",
          for_self_improvement_gate: true,
          backend: "native",
          alias: "native-reserved",
          plan_digest: digest,
          execution_identity_digest: digest,
          run_id: digest,
          workspace_namespace: "a".repeat(64),
          baseline_snapshot_digest: digest,
          candidate_snapshot_digest: digest,
          result_contract: {
            schema: "goppi.local_run_result.v4",
            holdout_exposure: "prohibited",
          },
        }),
        key,
        null,
      )
      // When
      const result = await executeReadQuery(root, {
        action: "get_run",
        run_alias: "native-reserved",
      })
      // Then
      expect(result.data).toMatchObject({
        storage_state: "reserved",
        reservation: { backend: "native" },
        next_actions: [
          {
            action: "evaluate",
            arguments: { plan: digest, run_alias: "native-reserved" },
          },
        ],
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("refuses corrupt native bytes instead of trying the Docker namespace", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "native-query-corrupt-"))
    try {
      await storeLocalReference(root, "plan", "native-corrupt", digest, { backend: "native" })
      await mkdir(join(root, ".goppi/native-plans"), { recursive: true, mode: 0o700 })
      await writeFile(join(root, `.goppi/native-plans/${digest.slice(7)}.json`), "{", {
        mode: 0o600,
      })
      // When
      const result = await executeReadQuery(root, {
        action: "validate_plan",
        plan: "native-corrupt",
      })
      // Then
      expect(result.data).toMatchObject({
        assessment_status: "rejected",
        reason_codes: ["plan_invalid"],
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
