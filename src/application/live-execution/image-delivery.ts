import { z } from "zod"
import type { PiInputTypes, PiRequestApi } from "../../contracts/pi-declared-model.js"
import { OPENAI_COMPATIBLE_PROVIDER } from "../../contracts/pi-provider.js"
import type { AgentRunnerImages } from "../../runner/agent-runner.js"
import type { LimitStops, PairedLimitStops } from "./limit-stops.js"
import { declaredInputTypes, type PiModelRunner } from "./pi-declared-model.js"

const CountSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)

/** One image that a model opens two times counts as two. The counts name no file and no content. */
const COUNTS = {
  images: CountSchema.min(1),
  /** Images that Pi left out of each request. An image that the model can have got does not count. */
  not_sent: CountSchema,
  /** Images that Pi made smaller or compressed again. Pi does this also to an image it leaves out. */
  resized: CountSchema,
} as const

function withinImages(
  value: Readonly<{ images: number; not_sent: number; resized: number }>,
): boolean {
  return value.not_sent <= value.images && value.resized <= value.images
}

/**
 * The images in the messages of one runner attempt. Only an attempt with an image has this record.
 * Goppi 0.0.6 and earlier did not count, so a missing record never means that there was no image.
 */
export const ImageDeliverySchema = z
  .object(COUNTS)
  .strict()
  .readonly()
  .refine(withinImages, "an image count cannot exceed the images")
export type ImageDelivery = z.infer<typeof ImageDeliverySchema>

/**
 * Goppi declares a model of an OpenAI-compatible endpoint as `input: ["text"]` when the plan states no
 * `input_types`, so Pi sends it no image from any source. This is not true when an extension changed the
 * model or selected another one from the start. Then, for a plan with `input_types` and for another
 * provider, only the mark of the read tool shows a left-out image.
 */
export function recordedImageDelivery(
  images: AgentRunnerImages | undefined,
  runner: PiModelRunner & Readonly<{ model?: string | undefined }>,
): ImageDelivery | undefined {
  if (images === undefined) return undefined
  const { firstModel } = images
  const otherModel =
    images.modelChanged === true ||
    (firstModel !== undefined &&
      (firstModel.provider !== runner.provider || firstModel.model !== runner.model))
  const textOnly =
    runner.provider === OPENAI_COMPATIBLE_PROVIDER && declaredInputTypes(runner) === undefined
  return {
    images: images.count,
    not_sent: textOnly && !otherModel ? images.count : images.unsupported,
    resized: images.resized,
  }
}

/** The images of one arm, over all its runner attempts. */
export const ImageDeliveryCountsSchema = z
  .object({
    attempts_with_images: CountSchema.min(1),
    /** The attempts of `not_sent`. The model can have got all the images of another attempt. */
    attempts_with_not_sent: CountSchema,
    ...COUNTS,
  })
  .strict()
  .readonly()
  .refine(withinImages, "an image count cannot exceed the images")
  .refine(
    (counts) => counts.attempts_with_images <= counts.images,
    "each counted attempt has an image",
  )
  .refine(
    (counts) =>
      counts.attempts_with_not_sent <= Math.min(counts.attempts_with_images, counts.not_sent) &&
      counts.attempts_with_not_sent > 0 === counts.not_sent > 0,
    "each attempt of the images that were not sent has such an image",
  )
  .refine(
    (counts) =>
      counts.images - counts.not_sent >=
      counts.attempts_with_images - counts.attempts_with_not_sent,
    "each other attempt has an image that the model can have got",
  )
export type ImageDeliveryCounts = z.infer<typeof ImageDeliveryCountsSchema>

/** An arm without a record is left out: no record does not say that the arm had no image. */
export const PairedImageDeliveryCountsSchema = z
  .object({
    baseline: ImageDeliveryCountsSchema.optional(),
    candidate: ImageDeliveryCountsSchema.optional(),
  })
  .strict()
  .readonly()
export type PairedImageDeliveryCounts = z.infer<typeof PairedImageDeliveryCountsSchema>

/**
 * The tests that failed after the model opened an image, when the plan does not declare that the model
 * accepts images. The self-improvement gate reads this value and rejects a run with one.
 */
export const UnplannedImageFailuresSchema = z.discriminatedUnion("status", [
  z
    .object({ status: z.literal("counted"), baseline: CountSchema, candidate: CountSchema })
    .strict()
    .readonly(),
  /** The plan declares images, or Goppi counts no images for the runner. */
  z
    .object({ status: z.literal("not_applicable") })
    .strict()
    .readonly(),
  z
    .object({ status: z.literal("not_known") })
    .strict()
    .readonly(),
])
export type UnplannedImageFailures = z.infer<typeof UnplannedImageFailuresSchema>

export function countImageDelivery(
  attempts: readonly Readonly<{ image_delivery?: ImageDelivery | undefined }>[],
): ImageDeliveryCounts | undefined {
  const records = attempts.flatMap(({ image_delivery: record }) => record ?? [])
  if (records.length === 0) return undefined
  const sum = (field: keyof ImageDelivery) =>
    records.reduce((total, record) => total + record[field], 0)
  return {
    attempts_with_images: records.length,
    attempts_with_not_sent: records.filter((record) => record.not_sent > 0).length,
    images: sum("images"),
    not_sent: sum("not_sent"),
    resized: sum("resized"),
  }
}

export function countPairedImageDelivery(
  attempts: readonly Readonly<{
    variant: "baseline" | "candidate"
    image_delivery?: ImageDelivery | undefined
  }>[],
): PairedImageDeliveryCounts | undefined {
  const arm = (name: "baseline" | "candidate") =>
    countImageDelivery(attempts.filter(({ variant }) => variant === name))
  const baseline = arm("baseline")
  const candidate = arm("candidate")
  if (baseline === undefined && candidate === undefined) return undefined
  return {
    ...(baseline === undefined ? {} : { baseline }),
    ...(candidate === undefined ? {} : { candidate }),
  }
}

/** What the plan of a run says about its images. A stored result does not have these facts itself. */
export type ImagePlanFacts = Readonly<{
  /** Absent for a runner whose plan cannot state input types. */
  request_api?: PiRequestApi | undefined
  input_types?: PiInputTypes | undefined
  /** The plan has an extension of the harness, which can change the model with no sign of it. */
  image_counts_can_be_wrong?: true | undefined
}>

/** Only a run with recorded images has this fact, so other results stay the same. */
export function imageCountsCanBeWrong(
  counts: ImageDeliveryCounts | PairedImageDeliveryCounts | undefined,
  runner: object,
): Pick<ImagePlanFacts, "image_counts_can_be_wrong"> {
  const resources = Reflect.get(runner, "pi_resources") as unknown
  const entrypoints =
    typeof resources === "object" && resources !== null
      ? (Reflect.get(resources, "extension_entrypoints") as unknown)
      : undefined
  return counts !== undefined && Array.isArray(entrypoints) && entrypoints.length > 0
    ? { image_counts_can_be_wrong: true }
    : {}
}

function correctionLines(plan: ImagePlanFacts): readonly string[] {
  if (plan.input_types !== undefined)
    return [
      "The plan declares that the model accepts images, so an extension of the harness can have changed the model. To correct this, examine the extensions.",
    ]
  return plan.request_api === undefined
    ? [
        "To correct this, use cases that the model can solve from text. For example, write the content of the image as text in the case.",
      ]
    : [
        "If the provider documents that this model accepts images, make a new plan with --input-types text,image (input_types in the plan) and use a new run alias.",
        "If the model accepts only text, write the content of the image as text in the case.",
      ]
}

/**
 * The lines about images. Without a recorded image there is no line, and no line says that 0 images
 * were not sent. Goppi can miss the last images of an attempt that it stopped at an output size limit,
 * so the counts of these versions are lower limits.
 */
export function imageDeliveryLines(
  counts: ImageDeliveryCounts | PairedImageDeliveryCounts | undefined,
  {
    compared = true,
    limitStops = [],
    plan = {},
  }: Readonly<{
    compared?: boolean
    limitStops?: LimitStops | PairedLimitStops | undefined
    plan?: ImagePlanFacts
  }> = {},
): readonly string[] {
  if (counts === undefined) return []
  const cut = (attempts: "attempts" | "baseline" | "candidate") =>
    limitStops.some(
      (stop) =>
        (stop.setting === "stdout_bytes" || stop.setting === "output_bytes") &&
        (Reflect.get(stop, attempts) ?? 0) > 0,
    )
  const paired = !("images" in counts)
  const arms = paired
    ? [
        { name: "baseline ", counts: counts.baseline, cut: cut("baseline") },
        { name: "candidate ", counts: counts.candidate, cut: cut("candidate") },
      ]
    : [{ name: "", counts, cut: cut("attempts") }]
  const line = (
    label: string,
    field: "not_sent" | "resized",
    text: (arm: ImageDeliveryCounts) => string,
  ) =>
    `${label}: ${arms
      .map(({ name, counts: arm, cut: atLeast }) =>
        arm === undefined || arm[field] === 0
          ? `${name}none recorded`
          : `${name}${atLeast ? "at least " : ""}${text(arm)}`,
      )
      .join(", ")}.`
  const any = (field: "not_sent" | "resized") => arms.some((arm) => (arm.counts?.[field] ?? 0) > 0)
  return [
    ...(any("not_sent")
      ? [
          line(
            "Images not sent to the model",
            "not_sent",
            (arm) => `${arm.not_sent} in ${attemptsText(arm.attempts_with_not_sent)}`,
          ),
          `The model worked without these images. A case can fail for this reason.${
            paired && compared ? " This can change the comparison result." : ""
          }`,
          ...correctionLines(plan),
        ]
      : []),
    ...(any("resized")
      ? [
          line("Images that Pi made smaller or compressed again", "resized", (arm) =>
            String(arm.resized),
          ),
        ]
      : []),
    ...(plan.image_counts_can_be_wrong === true
      ? [
          any("not_sent")
            ? "The plan has an extension of the harness. If an extension changed the model, the number of images that were not sent can be wrong."
            : "The run has images, and the plan has an extension of the harness. If an extension changed the model, images can be missing from the requests and Goppi cannot see it.",
        ]
      : []),
  ]
}

/** Only a run with such a test has this line, so the text of each other run stays the same. */
export function unplannedImageFailureLines(
  failures: UnplannedImageFailures | undefined,
): readonly string[] {
  if (failures?.status !== "counted" || failures.baseline + failures.candidate === 0) return []
  return [
    `Tests that failed after the model opened an image: baseline ${failures.baseline}, candidate ${failures.candidate}. The plan does not declare that the model accepts images, so the self-improvement gate rejects this run.`,
  ]
}

function attemptsText(count: number): string {
  return `${count} runner ${count === 1 ? "attempt" : "attempts"}`
}
