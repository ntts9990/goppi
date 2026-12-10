/**
 * The one error type this export raises. Every refusal carries a sentence a presenter can
 * read out loud, because the alternative to refusing is a table that looks whole.
 */
export class RunSummaryError extends Error {
  readonly name = "RunSummaryError"
}
