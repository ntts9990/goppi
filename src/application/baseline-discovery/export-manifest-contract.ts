import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"

export const BASELINE_CASE_EXCHANGE_V1_FORMAT_SCOPE = "single_product_baseline_run" as const
export const BASELINE_CASE_EXCHANGE_V2_FORMAT_SCOPE =
  "single_product_baseline_run_with_approved_scope" as const
export const BASELINE_CASE_EXCHANGE_V1_MANIFEST_SCHEMA =
  "goppi.baseline_case_exchange.manifest.v1" as const
export const BASELINE_CASE_EXCHANGE_V2_MANIFEST_SCHEMA =
  "goppi.baseline_case_exchange.manifest.v2" as const
export const BASELINE_CASE_EXCHANGE_V1_MANIFEST_FILES = [
  "export.json",
  "rows.jsonl",
  "schema.json",
] as const
export const BASELINE_CASE_EXCHANGE_V2_MANIFEST_FILES = [
  "export.json",
  "rows.jsonl",
  "schema.json",
  "scope.json",
] as const
export const BASELINE_CASE_EXCHANGE_V1_MANIFEST_DOMAIN = "goppi:baseline-case-exchange-manifest:v1"
export const BASELINE_CASE_EXCHANGE_V2_MANIFEST_DOMAIN = "goppi:baseline-case-exchange-manifest:v2"

const FileSchema = z
  .object({ path: z.string().min(1), sha256: DigestSchema, bytes: z.number().int().nonnegative() })
  .strict()
  .readonly()

export const BaselineCaseExchangeManifestSchema = z
  .object({
    schema: z.literal(BASELINE_CASE_EXCHANGE_V1_MANIFEST_SCHEMA),
    format_scope: z.literal(BASELINE_CASE_EXCHANGE_V1_FORMAT_SCOPE),
    status: z.literal("complete"),
    manifest_written_last: z.literal(true),
    immutable_fresh_output: z.literal(true),
    source_result_digest: DigestSchema,
    files: z.array(FileSchema).length(3).readonly(),
    content_digest: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((manifest, context) => {
    const { content_digest: _digest, ...payload } = manifest
    if (
      manifest.content_digest !==
      calculateLengthPrefixedSha256([
        BASELINE_CASE_EXCHANGE_V1_MANIFEST_DOMAIN,
        canonicalJson(payload),
      ])
    ) {
      context.addIssue({ code: "custom", message: "manifest digest mismatch" })
    }
    if (
      manifest.files.some(
        (entry, index) => entry.path !== BASELINE_CASE_EXCHANGE_V1_MANIFEST_FILES[index],
      ) ||
      new Set(manifest.files.map((entry) => entry.path)).size !==
        BASELINE_CASE_EXCHANGE_V1_MANIFEST_FILES.length
    ) {
      context.addIssue({ code: "custom", message: "manifest file set mismatch" })
    }
  })

export type BaselineCaseExchangeManifest = z.infer<typeof BaselineCaseExchangeManifestSchema>

export const BaselineCaseExchangeManifestV2Schema = z
  .object({
    schema: z.literal(BASELINE_CASE_EXCHANGE_V2_MANIFEST_SCHEMA),
    format_scope: z.literal(BASELINE_CASE_EXCHANGE_V2_FORMAT_SCOPE),
    status: z.literal("complete"),
    manifest_written_last: z.literal(true),
    immutable_fresh_output: z.literal(true),
    source_result_digest: DigestSchema,
    scope_content_digest: DigestSchema,
    files: z.array(FileSchema).length(4).readonly(),
    content_digest: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((manifest, context) => {
    const { content_digest: _contentDigest, ...payload } = manifest
    if (
      manifest.content_digest !==
      calculateLengthPrefixedSha256([
        BASELINE_CASE_EXCHANGE_V2_MANIFEST_DOMAIN,
        canonicalJson(payload),
      ])
    ) {
      context.addIssue({ code: "custom", message: "manifest digest mismatch" })
    }
    if (
      manifest.files.some(
        (entry, index) => entry.path !== BASELINE_CASE_EXCHANGE_V2_MANIFEST_FILES[index],
      )
    ) {
      context.addIssue({ code: "custom", message: "manifest file set mismatch" })
    }
  })

export type BaselineCaseExchangeManifestV2 = z.infer<typeof BaselineCaseExchangeManifestV2Schema>
