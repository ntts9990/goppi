import { describe, expect, it } from "vitest"

import {
  DevelopmentStageSchema,
  SealedReportStageSchema,
  TraceReportStageSchema,
} from "../../src/contracts/stage.js"
import { partitionForDevelopmentStage } from "../../src/evalset/stage-partition.js"

const developmentStagePartitions = [
  ["same_batch", "explore"],
  ["held_in", "explore"],
  ["held_out", "confirm"],
] as const

describe("development stages", () => {
  it.each(developmentStagePartitions)("maps %s to %s", (stage, expectedPartition) => {
    // Given
    const parsedStage = DevelopmentStageSchema.parse(stage)

    // When
    const partition = partitionForDevelopmentStage(parsedStage)

    // Then
    expect(partition).toBe(expectedPartition)
  })

  it("keeps sealed reporting outside the development-stage contract", () => {
    // Given
    const sealedStage = "sealed_test"

    // When
    const developmentResult = DevelopmentStageSchema.safeParse(sealedStage)
    const sealedResult = SealedReportStageSchema.safeParse(sealedStage)
    const reportResult = TraceReportStageSchema.safeParse(sealedStage)

    // Then
    expect(developmentResult.success).toBe(false)
    expect(sealedResult.success).toBe(true)
    expect(reportResult.success).toBe(true)
  })
})
