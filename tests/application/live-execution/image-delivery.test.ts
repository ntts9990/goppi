import { describe, expect, it } from "vitest"

import {
  countImageDelivery,
  countPairedImageDelivery,
  ImageDeliveryCountsSchema,
  type ImagePlanFacts,
  imageCountsCanBeWrong,
  imageDeliveryLines,
  recordedImageDelivery,
} from "../../../src/application/live-execution/image-delivery.js"
import {
  EXAMPLE_MODEL,
  EXAMPLE_SECOND_MODEL,
  exampleDeclaredModel,
} from "../../support/provider-selection.js"

const record = (images: number, not_sent = images, resized = 0) => ({
  image_delivery: { images, not_sent, resized },
})

const TEXT_PLAN = {
  profile: "pi_1_8_0",
  provider: "openai_compatible",
  model: EXAMPLE_MODEL,
  declared_model: exampleDeclaredModel(),
} as const
const IMAGE_PLAN = { ...TEXT_PLAN, declared_model: exampleDeclaredModel({ images: true }) }
const FIRST = { provider: TEXT_PLAN.provider, model: EXAMPLE_MODEL }

describe("the record of one attempt", () => {
  it("counts every image as not sent when Goppi declares a text model", () => {
    expect(recordedImageDelivery({ count: 3, unsupported: 1, resized: 1 }, TEXT_PLAN)).toEqual({
      images: 3,
      not_sent: 3,
      resized: 1,
    })
    expect(
      recordedImageDelivery(
        { count: 3, unsupported: 1, resized: 0 },
        { profile: "pi_1_8_0", provider: "openrouter" },
      ),
    ).toEqual({ images: 3, not_sent: 1, resized: 0 })
  })

  it("counts only the marked images when an extension changed the model", () => {
    expect(
      recordedImageDelivery(
        { count: 3, unsupported: 1, resized: 0, modelChanged: true },
        TEXT_PLAN,
      ),
    ).toEqual({ images: 3, not_sent: 1, resized: 0 })
  })

  it("counts only the marked images when the plan declares image input", () => {
    for (const images of [{}, { firstModel: FIRST }, { modelChanged: true }] as const)
      expect(
        recordedImageDelivery({ count: 3, unsupported: 1, resized: 0, ...images }, IMAGE_PLAN),
      ).toEqual({ images: 3, not_sent: 1, resized: 0 })
  })

  it("compares the model of the first response with the plan", () => {
    const notSent = (firstModel?: Readonly<{ provider: string; model: string }>) =>
      recordedImageDelivery(
        { count: 2, unsupported: 0, resized: 0, ...(firstModel && { firstModel }) },
        TEXT_PLAN,
      )?.not_sent
    expect(notSent(FIRST)).toBe(2)
    expect(notSent({ ...FIRST, model: EXAMPLE_SECOND_MODEL })).toBe(0)
    expect(notSent({ ...FIRST, provider: "other" })).toBe(0)
    // A message without a name says nothing about the model.
    expect(notSent()).toBe(2)
  })

  it("records nothing for an attempt without an image", () => {
    expect(recordedImageDelivery(undefined, TEXT_PLAN)).toBeUndefined()
  })
})

describe("the counts and the lines", () => {
  it("says nothing when no attempt has a record", () => {
    expect(countImageDelivery([{}, {}])).toBeUndefined()
    expect(countPairedImageDelivery([{ variant: "baseline" }])).toBeUndefined()
    expect(imageDeliveryLines(undefined)).toEqual([])
  })

  it("gives no zero for an arm without a record", () => {
    const counts = countPairedImageDelivery([
      { variant: "baseline", ...record(2) },
      { variant: "baseline", ...record(1) },
      { variant: "baseline" },
      { variant: "candidate" },
    ])
    expect(counts).toEqual({
      baseline: {
        attempts_with_images: 2,
        attempts_with_not_sent: 2,
        images: 3,
        not_sent: 3,
        resized: 0,
      },
    })
    const lines = imageDeliveryLines(counts)
    expect(lines[0]).toBe(
      "Images not sent to the model: baseline 3 in 2 runner attempts, candidate none recorded.",
    )
    expect(lines[1]).toContain("This can change the comparison result.")
    expect(imageDeliveryLines(counts, { compared: false }).join(" ")).not.toContain("comparison")
    expect(lines.join(" ")).not.toMatch(/\b0\b/u)
  })

  it("names the images that Pi changed, also when all images were sent", () => {
    expect(imageDeliveryLines(countImageDelivery([record(2, 0, 1)]))).toEqual([
      "Images that Pi made smaller or compressed again: 1.",
    ])
  })

  it("does not name an attempt or a version whose images were all sent", () => {
    const counts = countPairedImageDelivery([
      { variant: "baseline", ...record(2, 1) },
      { variant: "baseline", ...record(4, 0) },
      { variant: "candidate", ...record(3, 0) },
    ])
    expect(counts?.baseline).toMatchObject({ attempts_with_images: 2, attempts_with_not_sent: 1 })
    expect(imageDeliveryLines(counts)[0]).toBe(
      "Images not sent to the model: baseline 1 in 1 runner attempt, candidate none recorded.",
    )
  })

  it("gives a lower limit when Goppi stopped an attempt at the output size limit", () => {
    const one = countImageDelivery([record(1, 1, 1)])
    const stop = { setting: "stdout_bytes", limit: 1, attempts: 1 } as const
    const [first, , , last] = imageDeliveryLines(one, { limitStops: [stop] })
    expect(first).toBe("Images not sent to the model: at least 1 in 1 runner attempt.")
    expect(last).toBe("Images that Pi made smaller or compressed again: at least 1.")
    // The time limit cuts no output.
    expect(
      imageDeliveryLines(one, { limitStops: [{ ...stop, setting: "workload_timeout_ms" }] })[0],
    ).toBe("Images not sent to the model: 1 in 1 runner attempt.")
    expect(
      imageDeliveryLines(
        countPairedImageDelivery([
          { variant: "baseline", ...record(1) },
          { variant: "candidate", ...record(1) },
        ]),
        { limitStops: [{ setting: "output_bytes", limit: 1, baseline: 0, candidate: 2 }] },
      )[0],
    ).toBe(
      "Images not sent to the model: baseline 1 in 1 runner attempt, candidate at least 1 in 1 runner attempt.",
    )
  })

  it("gives the correction that the plan allows", () => {
    const counts = countImageDelivery([record(1)])
    const correction = (plan: ImagePlanFacts) => imageDeliveryLines(counts, { plan })[2]
    expect(correction({})).toMatch(/^To correct this, use cases/u)
    expect(correction({ request_api: "responses" })).toContain(
      "If the provider documents that this model accepts images, make a new plan with --input-types text,image (input_types in the plan)",
    )
    const declared = correction({ request_api: "responses", input_types: ["text", "image"] })
    expect(declared).toContain("examine the extensions")
    expect(declared).not.toContain("--input-types")
  })

  it("says that the counts can be wrong for each run with images and an extension", () => {
    const plan = imageCountsCanBeWrong(countImageDelivery([record(1)]), {
      pi_resources: { extension_entrypoints: ["a.mjs"] },
    })
    const last = (counts: Parameters<typeof imageDeliveryLines>[0]) =>
      imageDeliveryLines(counts, { plan }).at(-1)
    expect(last(countImageDelivery([record(1)]))).toContain("can be wrong")
    expect(last(countImageDelivery([record(1, 0, 1)]))).toContain("Goppi cannot see it")
    expect(last(countImageDelivery([record(1, 0)]))).toContain("Goppi cannot see it")
    const none = { pi_resources: { extension_entrypoints: [] } }
    expect(imageCountsCanBeWrong(countImageDelivery([record(1)]), none)).toEqual({})
    expect(imageCountsCanBeWrong(countImageDelivery([record(1)]), {})).toEqual({})
    expect(imageCountsCanBeWrong(undefined, { pi_resources: plan })).toEqual({})
  })

  it("refuses counts that cannot be true", () => {
    const counts = {
      attempts_with_images: 1,
      attempts_with_not_sent: 1,
      images: 2,
      not_sent: 2,
      resized: 0,
    }
    expect(ImageDeliveryCountsSchema.safeParse(counts).success).toBe(true)
    for (const wrong of [
      { ...counts, attempts_with_images: 3 },
      { ...counts, attempts_with_images: 0 },
      { ...counts, attempts_with_not_sent: 0 },
      { ...counts, attempts_with_not_sent: 2 },
      { ...counts, not_sent: 0 },
      { ...counts, not_sent: 3 },
      { ...counts, resized: 3 },
      // Two attempts got all their images, so at least two images were sent.
      { attempts_with_images: 3, attempts_with_not_sent: 1, images: 4, not_sent: 3, resized: 0 },
    ])
      expect(ImageDeliveryCountsSchema.safeParse(wrong).success).toBe(false)
  })
})
