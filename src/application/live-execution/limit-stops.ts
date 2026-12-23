import { z } from "zod"

const CountSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)

/** What a limit in `resources` of the plan is called on the screen. Docker has one for both streams. */
const LIMITS = {
  stdout_bytes: { name: "stdout", unit: "bytes" },
  stderr_bytes: { name: "stderr", unit: "bytes" },
  output_bytes: { name: "output size", unit: "bytes" },
  workload_timeout_ms: { name: "time", unit: "ms" },
} as const
type Setting = keyof typeof LIMITS
const stop = {
  setting: z.enum(["stdout_bytes", "stderr_bytes", "output_bytes", "workload_timeout_ms"]),
  /** The value in the plan. A case can have a shorter time limit of its own. */
  limit: CountSchema.positive(),
}

export const LimitStopsSchema = z
  .array(
    z
      .object({ ...stop, attempts: CountSchema.positive() })
      .strict()
      .readonly(),
  )
  .min(1)
  .readonly()
export type LimitStops = z.infer<typeof LimitStopsSchema>

export const PairedLimitStopsSchema = z
  .array(
    z
      .object({ ...stop, baseline: CountSchema, candidate: CountSchema })
      .strict()
      .readonly(),
  )
  .min(1)
  .readonly()
export type PairedLimitStops = z.infer<typeof PairedLimitStopsSchema>

type Resources = Readonly<
  { workload_timeout_ms: number } & (
    | { stdout_bytes: number; stderr_bytes: number }
    | { output_bytes: number }
  )
>
type Receipt = Readonly<{ termination_reason: string }>

/**
 * The runner attempts that Goppi stopped at the output size limit or at the time limit and scored as
 * failed, or undefined when there are none. The step limit and the cost limit have other receipts.
 * It is counted from the receipts at each reading, so that the result of an older Goppi shows it too.
 */
export function countLimitStops(
  receipts: readonly Receipt[],
  resources: Resources,
): LimitStops | undefined {
  const count = countBySetting(receipts, resources)
  const stops = planLimits(resources).flatMap(({ setting, limit }) => {
    const attempts = count(setting)
    return attempts === 0 ? [] : [{ setting, limit, attempts }]
  })
  return stops.length === 0 ? undefined : stops
}

export function countPairedLimitStops(
  receipts: Readonly<Record<"baseline" | "candidate", readonly Receipt[]>>,
  resources: Resources,
): PairedLimitStops | undefined {
  const count = {
    baseline: countBySetting(receipts.baseline, resources),
    candidate: countBySetting(receipts.candidate, resources),
  }
  const stops = planLimits(resources).flatMap(({ setting, limit }) => {
    const baseline = count.baseline(setting)
    const candidate = count.candidate(setting)
    return baseline + candidate === 0 ? [] : [{ setting, limit, baseline, candidate }]
  })
  return stops.length === 0 ? undefined : stops
}

/** The lines about these attempts, or none. They state facts only: the user guide tells what to do. */
export function limitStopLines(
  stops: LimitStops | PairedLimitStops | undefined,
  { compared = true }: Readonly<{ compared?: boolean }> = {},
): readonly string[] {
  if (stops === undefined) return []
  return [
    ...stops.map((item) => {
      const attempts =
        "baseline" in item
          ? `baseline ${attemptsText(item.baseline)}, candidate ${attemptsText(item.candidate)}`
          : attemptsText(item.attempts)
      const { name, unit } = LIMITS[item.setting]
      const inPlan = `resources.${item.setting} in the plan (${item.limit} ${unit})`
      return `Stopped by the ${name} limit: ${attempts}. The limit is ${
        item.setting === "workload_timeout_ms"
          ? `the lower value of ${inPlan} and timeout_ms in the case`
          : inPlan
      }.`
    }),
    `Goppi stopped these attempts before the end and counts them as failed, so a case that the agent can solve can count as a failure.${
      compared && stops.some((item) => "baseline" in item)
        ? " They can change the comparison result."
        : ""
    }`,
  ]
}

function planLimits(
  resources: Resources,
): readonly Readonly<{ setting: Setting; limit: number }>[] {
  return [
    ...("output_bytes" in resources
      ? [{ setting: "output_bytes" as const, limit: resources.output_bytes }]
      : [
          { setting: "stdout_bytes" as const, limit: resources.stdout_bytes },
          { setting: "stderr_bytes" as const, limit: resources.stderr_bytes },
        ]),
    { setting: "workload_timeout_ms", limit: resources.workload_timeout_ms },
  ]
}

function countBySetting(receipts: readonly Receipt[], resources: Resources) {
  const settings = receipts.map((receipt): Setting | undefined => {
    if (receipt.termination_reason === "timeout") return "workload_timeout_ms"
    if (receipt.termination_reason !== "output_limit") return undefined
    return "output_bytes" in resources ? "output_bytes" : fullStream(receipt)
  })
  return (setting: Setting) => settings.filter((value) => value === setting).length
}

/** A native receipt marks the stream that Goppi cut, and a stop has only one. */
function fullStream(receipt: Receipt): "stdout_bytes" | "stderr_bytes" {
  const { stderr } = receipt as Readonly<{ stderr?: unknown }>
  return z.object({ truncated: z.literal(true) }).safeParse(stderr).success
    ? "stderr_bytes"
    : "stdout_bytes"
}

function attemptsText(count: number): string {
  return `${count} attempt${count === 1 ? "" : "s"}`
}
