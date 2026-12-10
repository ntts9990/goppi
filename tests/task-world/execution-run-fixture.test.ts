import { afterAll, afterEach, describe, expect, it } from "vitest"

import {
  CALIBRATION_IMAGE,
  cleanupExecutionFixtures,
  disposeExecutionSnapshot,
  snapshotTask,
} from "./execution-run-fixture.js"

// Both refusals come before any fixture exists; the hooks clean up after a refusal that is lost.
afterEach(cleanupExecutionFixtures)
afterAll(disposeExecutionSnapshot)

describe("the calibrated snapshot of the fake-Docker execution fixture", () => {
  it("refuses a fake Docker setting that acts on the calibration's own runs", async () => {
    await expect(snapshotTask({ calibrationVerdictHex: "ff" })).rejects.toThrow(
      "SNAPSHOT_SETTING_REACHES_CALIBRATION: calibrationVerdictHex",
    )
  })

  it("refuses an image fault on the calibration's image", async () => {
    await expect(
      snapshotTask({ missingImageAfter: { reference: CALIBRATION_IMAGE, inspections: 0 } }),
    ).rejects.toThrow("SNAPSHOT_SETTING_REACHES_CALIBRATION: missingImageAfter")
  })
})
