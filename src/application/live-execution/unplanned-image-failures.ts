import { plannedDisposition } from "../../measurement/planned-disposition.js"
import type { UnplannedImageFailures } from "./image-delivery.js"
import type { LocalCyclePlan } from "./local-plan.js"
import { slotKey, unplannedImageSlots } from "./paired-run-projection.js"
import { declaredInputTypes } from "./pi-declared-model.js"
import { isExecutablePiRunnerProfile, isPiRunnerProfile } from "./pi-profile-descriptor.js"
import type { AuthenticatedPairedStageEvidence } from "./repeat-replay.js"
import type { LocalRunResult } from "./run-store.js"

/**
 * Counts each failed test after an image one time for its stage, repeat, case and arm. A wrong answer is
 * found with the rule that makes it a missing value in the comparison of measurement policy v3. That
 * comparison keeps a refusal, an empty answer, a timeout and a stop at a limit as failures of the arm. A
 * model without its image can also fail in these ways, so the gate counts them too.
 */
export function countUnplannedImageFailures(
  plan: LocalCyclePlan,
  result: Pick<LocalRunResult, "observations" | "profile" | "reservation" | "cycle">,
  stages: readonly AuthenticatedPairedStageEvidence[],
): UnplannedImageFailures {
  const { runner } = plan
  // Only the plan of a Pi runner names a provider, so a result of another runner does not belong to it.
  const plansPi = "provider" in runner && runner.provider !== undefined
  if (!isPiRunnerProfile(result.profile))
    return { status: plansPi ? "not_known" : "not_applicable" }
  if (!isExecutablePiRunnerProfile(result.profile) || !plansPi) return { status: "not_known" }
  if (declaredInputTypes(runner) !== undefined) return { status: "not_applicable" }
  // Each Goppi that writes this statement in a reservation also records images. Without the statement, a
  // missing image record does not say that there was no image.
  const { reservation } = result
  const recordsImages =
    "for_self_improvement_gate" in reservation && reservation.for_self_improvement_gate === true
  const evaluated = result.cycle.stage_artifacts.filter(({ status }) => status === "evaluated")
  if (!recordsImages || stages.length !== evaluated.length) return { status: "not_known" }
  const images = unplannedImageSlots({ plan, result })
  const count = (arm: "baseline" | "candidate") =>
    stages
      .flatMap(({ stage, repeats }) =>
        repeats.flatMap((repeat) =>
          repeat[arm].outcomes
            .filter((item) => images.has(slotKey(stage, repeat.repeatIndex, item.case_id, arm)))
            .map((item) => plannedDisposition(item.outcome, repeat[arm].content_digest, true)),
        ),
      )
      .filter(
        (value) =>
          value.kind === "endpoint_failure" ||
          (value.kind === "missing" && value.reason === "unplanned_image"),
      ).length
  return { status: "counted", baseline: count("baseline"), candidate: count("candidate") }
}
