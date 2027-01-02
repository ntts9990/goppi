import { z } from "zod"

/**
 * The one producer whose build goppi records: itself, as `goppi`. Its npm package name
 * (`@ntts9990/goppi`) only locates the installed package; records keep this name.
 */
export const PRODUCER_PACKAGE_NAME = "goppi" as const

/** Semantic Versioning 2.0.0, as the regular expression semver.org suggests for it. */
const SemVerSchema = z
  .string()
  .regex(
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/u,
  )

/**
 * An in-toto DigestSet with exactly one algorithm, `dirHash`: the lowercase hex dirHash of the
 * installed package directory tree, not of the package's `.tgz` file.
 */
export const BuildDigestSchema = z
  .object({ dirHash: z.string().regex(/^[0-9a-f]{64}$/u) })
  .strict()
  .readonly()

/**
 * Why a build has no digest. `source_checkout`: goppi ran from TypeScript source, or from a
 * directory beside `src`, `pnpm-lock.yaml` or `tsconfig.json`, built or not. `package_unverifiable`:
 * the installed package could not be measured to the end without a change, symbolic link or special
 * file, or it is not the running goppi's name and version; another hard link to a file is no
 * change. `package_changed_during_run`: the package measured again at sealing differs from the one
 * the process first measured.
 */
export const BuildDigestUnavailableReasonSchema = z.enum([
  "source_checkout",
  "package_unverifiable",
  "package_changed_during_run",
])
export type BuildDigestUnavailableReason = z.infer<typeof BuildDigestUnavailableReasonSchema>

/** The fields of a build record, which records that add their own fields extend. */
export const ProducerBuildObjectSchema = z
  .object({
    package_name: z.literal(PRODUCER_PACKAGE_NAME),
    package_version: SemVerSchema,
    build_digest: BuildDigestSchema.nullable(),
    build_digest_unavailable_reason: BuildDigestUnavailableReasonSchema.nullable(),
  })
  .strict()

/**
 * The goppi build that produced a record, as the producer reports it: its package version and
 * either the digest of its installed package tree or why it has none. It is a self-report; a
 * local key that authenticates it proves only who wrote it.
 */
export const ProducerBuildSchema =
  ProducerBuildObjectSchema.readonly().superRefine(requireOneBuildValue)
export type ProducerBuild = z.infer<typeof ProducerBuildSchema>

/** A build has a digest or a reason, never both and never neither. */
export function requireOneBuildValue(
  build: Readonly<{ build_digest: unknown; build_digest_unavailable_reason: unknown }>,
  context: z.RefinementCtx,
): void {
  if ((build.build_digest === null) === (build.build_digest_unavailable_reason === null))
    context.addIssue({
      code: "custom",
      message: "producer build has exactly one of build_digest and build_digest_unavailable_reason",
    })
}
