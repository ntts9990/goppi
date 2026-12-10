/**
 * The one error type this export raises. Every refusal carries a sentence a presenter can
 * read out loud, because the alternative to refusing is a page that looks like evidence.
 */
export class SameConditionError extends Error {
  readonly name = "SameConditionError"
}
