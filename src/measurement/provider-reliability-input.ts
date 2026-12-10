import { type RunObservation, resolveObservationDisposition } from "./contracts.js"

export type ReliabilityObservation = Readonly<{
  case_id: string
  repeat_index: number
  variant: "baseline" | "candidate"
  condition_digest: string
  outcome: boolean
}>

export function toReliabilityObservations(
  observations: readonly RunObservation[],
): readonly ReliabilityObservation[] {
  return observations.flatMap((observation) => {
    const disposition = resolveObservationDisposition(observation)
    switch (disposition.kind) {
      case "observed":
        return disposition.outcome.kind === "binary"
          ? [
              {
                case_id: observation.case_id,
                repeat_index: observation.repeat_index,
                variant: observation.variant,
                condition_digest: observation.condition_digest,
                outcome: disposition.outcome.value,
              },
            ]
          : []
      case "endpoint_failure":
        return [
          {
            case_id: observation.case_id,
            repeat_index: observation.repeat_index,
            variant: observation.variant,
            condition_digest: observation.condition_digest,
            outcome: false,
          },
        ]
      case "missing":
        return []
      default:
        return assertNever(disposition)
    }
  })
}

function assertNever(value: never): never {
  throw new TypeError(`unexpected observation disposition: ${String(value)}`)
}
