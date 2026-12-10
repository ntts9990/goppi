import { createHmac, timingSafeEqual } from "node:crypto"

import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import { type ReadProjectByteBudget, readProjectFile } from "../../project/artifacts.js"
import { writeImmutableProjectJson } from "../../project/immutable-artifacts.js"
import { isMissing } from "../../project/private-filesystem.js"

const CONTENT_DOMAIN = "goppi:local-execution-scope:v1"
const AUTH_DOMAIN = "goppi:local-execution-scope-auth:v1\0"
const IDENTITY_DOMAIN = "goppi:local-scoped-execution-identity:v1"

const PayloadSchema = z
  .object({
    schema: z.literal("goppi.local_execution_scope.v1"),
    alias: LocalAliasSchema,
    backend: z.literal("native"),
    plan_digest: DigestSchema,
    base_execution_identity_digest: DigestSchema,
    scoped_execution_identity_digest: DigestSchema,
    approved_draft_digest: DigestSchema,
    evalset_digest: DigestSchema,
    assignment_digest: DigestSchema,
    pause_after_stage: z.enum(["same_batch", "held_in"]),
    max_fresh_runner_attempts: z.number().int().positive().max(10_000),
  })
  .strict()
  .readonly()

export const LocalExecutionScopeSchema = PayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const { content_digest, authentication_tag: _tag, ...payload } = value
    if (content_digest !== scopeDigest(payload))
      context.addIssue({ code: "custom", message: "execution scope digest mismatch" })
    if (
      value.scoped_execution_identity_digest !==
      calculateScopedExecutionIdentity({
        baseExecutionIdentityDigest: value.base_execution_identity_digest,
        pauseAfterStage: value.pause_after_stage,
        maxFreshRunnerAttempts: value.max_fresh_runner_attempts,
      })
    )
      context.addIssue({ code: "custom", message: "scoped execution identity mismatch" })
  })

export type LocalExecutionScope = z.infer<typeof LocalExecutionScopeSchema>
export type LocalExecutionPauseStage = LocalExecutionScope["pause_after_stage"]

export function calculateExecutionScopeRunnerCeiling(
  assignments: readonly Readonly<{ split: "explore" | "confirm" }>[],
  repeats: number,
  pauseAfterStage: LocalExecutionPauseStage,
): number {
  const parsedRepeats = z.number().int().min(1).max(100).parse(repeats)
  const exploreCases = assignments.filter((assignment) => assignment.split === "explore").length
  if (exploreCases < 1) throw new LocalExecutionScopeError("LOCAL_EXECUTION_SCOPE_INVALID")
  return (pauseAfterStage === "same_batch" ? 2 : 4) * parsedRepeats * exploreCases
}

export class LocalExecutionScopeError extends Error {
  readonly name = "LocalExecutionScopeError"
  constructor(
    readonly code:
      | "LOCAL_EXECUTION_SCOPE_CONFLICT"
      | "LOCAL_EXECUTION_SCOPE_INVALID"
      | "LOCAL_EXECUTION_SCOPE_REQUIRED",
    options?: ErrorOptions,
  ) {
    super(code, options)
  }
}

export function calculateScopedExecutionIdentity(input: {
  baseExecutionIdentityDigest: string
  pauseAfterStage: LocalExecutionPauseStage
  maxFreshRunnerAttempts: number
}): string {
  return calculateLengthPrefixedSha256([
    IDENTITY_DOMAIN,
    DigestSchema.parse(input.baseExecutionIdentityDigest),
    input.pauseAfterStage,
    String(z.number().int().positive().max(10_000).parse(input.maxFreshRunnerAttempts)),
  ])
}

export function sealLocalExecutionScope(
  input: z.input<typeof PayloadSchema>,
  key: Uint8Array,
): LocalExecutionScope {
  const payload = PayloadSchema.parse(input)
  const value = { ...payload, content_digest: scopeDigest(payload) }
  return LocalExecutionScopeSchema.parse({
    ...value,
    authentication_tag: authenticationTag(value, key),
  })
}

export function verifyLocalExecutionScope(input: unknown, key: Uint8Array): LocalExecutionScope {
  const value = LocalExecutionScopeSchema.parse(input)
  const { authentication_tag, ...payload } = value
  const expected = Buffer.from(authenticationTag(payload, key).slice(7), "hex")
  const actual = Buffer.from(authentication_tag.slice(7), "hex")
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    throw new LocalExecutionScopeError("LOCAL_EXECUTION_SCOPE_INVALID")
  return value
}

export async function loadLocalExecutionScope(
  root: string,
  alias: string,
  key: Uint8Array,
  options: Readonly<{ budget?: ReadProjectByteBudget }> = {},
): Promise<LocalExecutionScope | undefined> {
  try {
    const value = verifyLocalExecutionScope(
      JSON.parse(
        await readProjectFile(root, scopePath(alias), {
          maxBytes: 64 * 1024,
          ...(options.budget === undefined ? {} : { budget: options.budget }),
        }),
      ),
      key,
    )
    if (value.alias !== alias) throw new LocalExecutionScopeError("LOCAL_EXECUTION_SCOPE_INVALID")
    return value
  } catch (cause) {
    if (isMissing(cause)) return undefined
    if (cause instanceof LocalExecutionScopeError) throw cause
    throw new LocalExecutionScopeError("LOCAL_EXECUTION_SCOPE_INVALID", { cause })
  }
}

export async function storeLocalExecutionScope(
  root: string,
  scope: LocalExecutionScope,
  key: Uint8Array,
): Promise<void> {
  try {
    const verified = verifyLocalExecutionScope(scope, key)
    await writeImmutableProjectJson(root, scopePath(verified.alias), verified)
  } catch (cause) {
    throw new LocalExecutionScopeError("LOCAL_EXECUTION_SCOPE_CONFLICT", { cause })
  }
}

function scopePath(alias: string): string {
  return `.goppi/execution-scopes/${LocalAliasSchema.parse(alias)}.json`
}

function scopeDigest(payload: unknown): string {
  return calculateLengthPrefixedSha256([CONTENT_DOMAIN, canonicalJson(payload)])
}

function authenticationTag(payload: unknown, key: Uint8Array): string {
  if (key.byteLength !== 32) throw new LocalExecutionScopeError("LOCAL_EXECUTION_SCOPE_INVALID")
  return `sha256:${createHmac("sha256", key).update(AUTH_DOMAIN).update(canonicalJson(payload)).digest("hex")}`
}
