import type { DevelopmentStage } from "../contracts/stage.js"
import type { PartitionReceipt, SplitName } from "./types.js"

const partitionByDevelopmentStage = {
  same_batch: "explore",
  held_in: "explore",
  held_out: "confirm",
} as const satisfies Readonly<Record<DevelopmentStage, SplitName>>

/** Maps a development gate to the immutable evalset partition it may consume. */
export function partitionForDevelopmentStage(stage: DevelopmentStage): SplitName {
  return partitionByDevelopmentStage[stage]
}

/** The case IDs of every development stage, each in its execution order. */
export function developmentStageCaseIds(
  receipt: Pick<PartitionReceipt, "assignments">,
): Readonly<Record<DevelopmentStage, readonly string[]>> {
  return {
    same_batch: orderedDevelopmentStageCaseIds(receipt, "same_batch"),
    held_in: orderedDevelopmentStageCaseIds(receipt, "held_in"),
    held_out: orderedDevelopmentStageCaseIds(receipt, "held_out"),
  }
}

/** The approved partition receipt owns execution order for every development stage. */
export function orderedDevelopmentStageCaseIds(
  receipt: Pick<PartitionReceipt, "assignments">,
  stage: DevelopmentStage,
): readonly string[] {
  const split = partitionForDevelopmentStage(stage)
  return receipt.assignments
    .filter((assignment) => assignment.split === split)
    .map((assignment) => assignment.case_id)
}
