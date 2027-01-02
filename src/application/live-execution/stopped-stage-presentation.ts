import { FINISHED_SESSIONS_GRADED_NOTE, gradingEndNote } from "./early-stop.js"
import type { StoppedStageView } from "./stopped-stage-grades.js"

/**
 * Printed with the counts so that nobody reads them as a result of the comparison. With a sealed
 * per-case arm order the two arms take turns, so some cases can have both sessions graded when the
 * stage stops. They are a part of the planned cases, chosen by where the stop fell, so the counts
 * are still not a comparison. The sentence holds for a stop at a session, which leaves both arms
 * unfinished, and for a stop while grading, which can leave one arm complete.
 */
export const STOPPED_SCHEDULED_STAGE_NOT_A_COMPARISON =
  "Grades from the stopped stage are not a comparison: the stage stopped before every planned session had a grade, and the cases with both sessions graded are only a part of the planned cases, so these counts decide nothing."

/** The lines a person reads about a stage that stopped early. */
export function stoppedStageLines(view: StoppedStageView): string[] {
  const arm = (name: "baseline" | "candidate") => {
    const counts = view.grades?.[name]
    if (counts === undefined) return []
    const scalar =
      counts.observed_scalar === 0 ? "" : `, ${counts.observed_scalar} with a scalar score`
    return [
      `  ${name}: ${counts.observed_true} passed, ${counts.observed_false} failed${scalar}, ${counts.missing} missing of ${counts.planned} planned`,
    ]
  }
  return [
    `Stopped stage: ${view.stage} (${view.reason}); not every planned session ran.`,
    ...(view.explanation === undefined ? [] : [`Why it stopped: ${view.explanation}`]),
    ...(view.next_step === undefined ? [] : [`What you can do: ${view.next_step}`]),
    ...(view.grades === undefined
      ? []
      : [
          STOPPED_SCHEDULED_STAGE_NOT_A_COMPARISON,
          ...arm("baseline"),
          ...arm("candidate"),
          ...(view.grades.grading_ended_by === undefined
            ? []
            : [`Grading ended early: ${gradingEndNote(view.grades.grading_ended_by)}`]),
          FINISHED_SESSIONS_GRADED_NOTE,
        ]),
  ]
}
