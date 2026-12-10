import { z } from "zod"

import { DigestSchema } from "../../contracts/common.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import {
  atomicWriteCanonicalJson,
  ensurePrivateProjectDirectory,
  projectFileExists,
  type ReadProjectFileOptions,
  readProjectFile,
  resolveProjectArtifactPath,
} from "../../project/artifacts.js"
import { isMissing } from "../../project/private-filesystem.js"

const ReferenceKindSchema = z.enum(["draft", "proposal", "plan"])
type ReferenceKind = z.infer<typeof ReferenceKindSchema>
const ReferenceSchema = z
  .object({
    schema: z.literal("goppi.local_reference.v1"),
    backend: z.literal("native").optional(),
    kind: ReferenceKindSchema,
    alias: LocalAliasSchema,
    digest: DigestSchema,
  })
  .strict()
  .readonly()

/** A convenience pointer only: the caller must load and validate its immutable target. */
export async function storeLocalReference(
  root: string,
  kind: ReferenceKind,
  alias: string,
  digest: string,
  options: Readonly<{ backend?: "native" }> = {},
): Promise<void> {
  const value = ReferenceSchema.parse({
    schema: "goppi.local_reference.v1",
    kind,
    alias,
    digest,
    ...(options.backend === undefined ? {} : { backend: options.backend }),
  })
  const directory = `.goppi/local-references/${kind}`
  await ensurePrivateProjectDirectory(root, directory)
  const target = await resolveProjectArtifactPath(root, `${directory}/${value.alias}.json`)
  await atomicWriteCanonicalJson({ target, value })
}

/**
 * Whether a reference of this kind is stored under this alias, read or not. A name outside the
 * alias grammar can name none.
 */
export async function localReferenceExists(
  root: string,
  kind: ReferenceKind,
  alias: string,
): Promise<boolean> {
  if (!LocalAliasSchema.safeParse(alias).success) return false
  return projectFileExists(
    root,
    `.goppi/local-references/${ReferenceKindSchema.parse(kind)}/${alias}.json`,
  )
}

export async function resolveLocalReference(
  root: string,
  kind: ReferenceKind,
  reference: string,
  options: ReadProjectFileOptions = {},
): Promise<string> {
  if (DigestSchema.safeParse(reference).success) return reference
  const alias = LocalAliasSchema.parse(reference)
  const value = ReferenceSchema.parse(
    JSON.parse(
      await readProjectFile(
        root,
        `.goppi/local-references/${ReferenceKindSchema.parse(kind)}/${alias}.json`,
        options,
      ),
    ),
  )
  if (value.kind !== kind || value.alias !== alias) throw new TypeError("LOCAL_REFERENCE_MISMATCH")
  return value.digest
}

export async function resolveLocalPlanReference(
  root: string,
  reference: string,
  options: ReadProjectFileOptions = {},
): Promise<Readonly<{ digest: string; backend: "native" | "docker" }>> {
  if (!DigestSchema.safeParse(reference).success) {
    const alias = LocalAliasSchema.parse(reference)
    const value = ReferenceSchema.parse(
      JSON.parse(
        await readProjectFile(root, `.goppi/local-references/plan/${alias}.json`, options),
      ),
    )
    if (value.kind !== "plan" || value.alias !== alias)
      throw new TypeError("LOCAL_REFERENCE_MISMATCH")
    return { digest: value.digest, backend: value.backend ?? "docker" }
  }
  const digest = DigestSchema.parse(reference)
  try {
    await readProjectFile(root, `.goppi/native-plans/${digest.slice(7)}.json`, options)
    return { digest, backend: "native" }
  } catch (cause) {
    if (!isMissing(cause)) throw cause
    return { digest, backend: "docker" }
  }
}
