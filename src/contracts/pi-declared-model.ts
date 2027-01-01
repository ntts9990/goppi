import { z } from "zod"

export const PI_DECLARED_MODEL_SCHEMA = "goppi.pi_declared_model.v1" as const

/** US dollars for one million tokens. A model that you run yourself and that costs nothing uses 0. */
const TokenPriceSchema = z.number().finite().nonnegative().max(1_000_000)

export const PiOutputLimitFieldSchema = z.enum(["max_tokens", "max_completion_tokens"])

/** The two APIs of an OpenAI-compatible endpoint that Goppi can use. */
export const PiRequestApiSchema = z.enum(["chat_completions", "responses"])
export type PiRequestApi = z.infer<typeof PiRequestApiSchema>

/** The one value that a plan can state. A model without it gets text only, so no value says "text". */
export const PiInputTypesSchema = z.tuple([z.literal("text"), z.literal("image")]).readonly()
export type PiInputTypes = z.infer<typeof PiInputTypesSchema>

const PiTokenPricesSchema = z
  .object({
    input: TokenPriceSchema,
    output: TokenPriceSchema,
    cache_read: TokenPriceSchema,
    cache_write: TokenPriceSchema,
  })
  .strict()
  .readonly()

/**
 * What the user states about a model at an OpenAI-compatible endpoint. Pi has no catalog entry for
 * such a model, so Goppi cannot find these facts itself and never fills one in.
 */
export const PiDeclaredModelSchema = z
  .object({
    schema: z.literal(PI_DECLARED_MODEL_SCHEMA),
    token_prices_usd_per_million: PiTokenPricesSchema.optional(),
    /** The API that the requests use. Absent means `chat_completions`. */
    request_api: PiRequestApiSchema.optional(),
    /**
     * The request field in which this model accepts a reasoning level. Only Chat Completions needs
     * it: the Responses API has one fixed field.
     */
    reasoning_request_field: z.literal("reasoning_effort").optional(),
    /** The request field in which this model accepts the output limit. Absent means `max_tokens`. */
    output_limit_request_field: PiOutputLimitFieldSchema.optional(),
    /** What this model accepts as input. Absent means text only: Goppi never reads it from a name. */
    input_types: PiInputTypesSchema.optional(),
  })
  .strict()
  .readonly()
  .superRefine((model, context) => {
    const facts = [
      "token_prices_usd_per_million",
      "request_api",
      "reasoning_request_field",
      "output_limit_request_field",
      "input_types",
    ] as const
    for (const field of facts) {
      if (field in model && model[field] === undefined)
        context.addIssue({
          code: "custom",
          message: `${field} must be omitted entirely rather than set to undefined`,
          path: [field],
        })
    }
    if (facts.every((field) => model[field] === undefined))
      context.addIssue({
        code: "custom",
        message: "a declared model must state token prices, an API, a request field or input types",
      })
  })

export type PiTokenPrices = z.infer<typeof PiTokenPricesSchema>
export type PiDeclaredModel = z.infer<typeof PiDeclaredModelSchema>

/** Where the cost of an attempt at an OpenAI-compatible endpoint comes from. */
export const PiCostSourceSchema = z.enum(["user_declared_token_prices", "provider_reported"])
export type PiCostSource = z.infer<typeof PiCostSourceSchema>
