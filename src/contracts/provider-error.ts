import { z } from "zod"

/**
 * The fixed kinds of a provider error, each with the short reason a screen shows. goppi keeps the
 * kind and the HTTP status code and never the text: a provider can quote a part of the API key in
 * it, and the credential leak scan finds only a whole key.
 */
const PROVIDER_ERROR_REASONS = {
  authentication: "the provider refused the API key or its access",
  payment_required: "the provider asked for payment or credit",
  not_found: "the provider did not find the model or the address",
  rate_limited: "the provider refused the request because of a rate or usage limit",
  request_rejected: "the provider rejected the request",
  provider_failure: "the provider had an internal failure",
  timeout: "the provider did not respond in time",
  connection_failed: "the connection to the provider failed",
  incomplete_response: "the provider response was not a complete model answer",
  content_filtered: "the content filter of the provider stopped the answer",
  unknown: "the cause of the provider error is not known",
} as const

export type ProviderErrorKind = keyof typeof PROVIDER_ERROR_REASONS

const PROVIDER_ERROR_KINDS = Object.keys(PROVIDER_ERROR_REASONS) as [
  ProviderErrorKind,
  ...ProviderErrorKind[],
]

/** The kinds an error without a status code can have. The other kinds always come from a code. */
const KINDS_WITHOUT_STATUS: ReadonlySet<ProviderErrorKind> = new Set([
  "timeout",
  "connection_failed",
  "incomplete_response",
  "content_filtered",
  "unknown",
])

const StatusCodeSchema = z.number().int().min(400).max(599)

/** `status_code` is null when no HTTP error status is known. It is never guessed. */
const PROVIDER_ERROR_FIELDS = {
  kind: z.enum(PROVIDER_ERROR_KINDS),
  status_code: StatusCodeSchema.nullable(),
} as const

export const ProviderErrorSchema = z
  .object(PROVIDER_ERROR_FIELDS)
  .strict()
  .readonly()
  .superRefine(requireKindOfStatus)

export type ProviderError = z.infer<typeof ProviderErrorSchema>

/**
 * How many attempts ended with each provider error: one entry per kind and status code, in the
 * order of the table above and then by status code. The unit is an attempt, not a case.
 */
export const ProviderErrorCountsSchema = z
  .array(
    z
      .object({
        ...PROVIDER_ERROR_FIELDS,
        attempts: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      })
      .strict()
      .readonly()
      .superRefine(requireKindOfStatus),
  )
  .min(1)
  .readonly()
  .superRefine((entries, context) => {
    if (entries.some((entry, index) => index > 0 && compareErrors(entries[index - 1], entry) >= 0))
      context.addIssue({ code: "custom", message: "provider errors must be sorted and unique" })
  })

export type ProviderErrorCounts = z.infer<typeof ProviderErrorCountsSchema>

/** The counts of one error per attempt, or undefined when no attempt recorded an error. */
export function countProviderErrors(
  errors: readonly ProviderError[],
): ProviderErrorCounts | undefined {
  const counts = new Map<string, ProviderErrorCounts[number]>()
  for (const { kind, status_code } of errors) {
    const key = `${kind} ${status_code}`
    counts.set(key, { kind, status_code, attempts: (counts.get(key)?.attempts ?? 0) + 1 })
  }
  return counts.size === 0 ? undefined : [...counts.values()].sort(compareErrors)
}

/** The error of an HTTP status, or undefined when the number is not an HTTP error status. */
export function providerErrorOfStatus(status: number): ProviderError | undefined {
  return StatusCodeSchema.safeParse(status).success
    ? { kind: kindOfStatus(status), status_code: status }
    : undefined
}

/** One line for a screen or a report. It holds fixed words and the status code only. */
export function describeProviderError(error: ProviderError): string {
  const status = error.status_code === null ? "no status code" : `status code ${error.status_code}`
  return `${PROVIDER_ERROR_REASONS[error.kind]} (${error.kind}, ${status})`
}

/** A provider can name the refused field only in its text, which Goppi does not keep. */
const REFUSED_REQUEST_HELP =
  "  Status code 400 can have one of these causes. The model does not accept the field of the output limit (see --output-limit-field). The model does not accept the reasoning field (see --reasoning-field). The model accepts tools only with the reasoning off, or only in the Responses API, and Goppi supports neither yet. At OpenAI, this is so for GPT-5.5 and later models. The input is too long for the model. The name of the model is wrong."

/** The lines for counted provider errors, or none when no attempt recorded an error. */
export function providerErrorLines(errors: ProviderErrorCounts | undefined): readonly string[] {
  return errors === undefined
    ? []
    : [
        "Recorded provider errors, counted by runner attempt and not by case:",
        ...errors.map((error) => `  ${error.attempts}: ${describeProviderError(error)}.`),
        ...(errors.some((error) => error.status_code === 400) ? [REFUSED_REQUEST_HELP] : []),
      ]
}

function requireKindOfStatus(error: ProviderError, context: z.RefinementCtx): void {
  const matches =
    error.status_code === null
      ? KINDS_WITHOUT_STATUS.has(error.kind)
      : error.kind === kindOfStatus(error.status_code)
  if (!matches)
    context.addIssue({
      code: "custom",
      message: "the kind of a provider error must match its status code",
      path: ["kind"],
    })
}

function compareErrors(left: ProviderError | undefined, right: ProviderError): number {
  if (left === undefined) return -1
  return (
    PROVIDER_ERROR_KINDS.indexOf(left.kind) - PROVIDER_ERROR_KINDS.indexOf(right.kind) ||
    (left.status_code ?? 0) - (right.status_code ?? 0)
  )
}

function kindOfStatus(status: number): ProviderErrorKind {
  switch (status) {
    case 401:
    case 403:
      return "authentication"
    case 402:
      return "payment_required"
    case 404:
      return "not_found"
    case 408:
      return "timeout"
    case 429:
      return "rate_limited"
    default:
      return status >= 500 ? "provider_failure" : "request_rejected"
  }
}
