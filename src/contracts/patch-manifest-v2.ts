import { z } from "zod"

import { DigestSchema } from "./common.js"
import { PatchManifestPayloadSchema, validatePatchManifestInvariants } from "./patch-manifest.js"
import { calculatePatchManifestV2Digest } from "./patch-manifest-digest.js"

export const PatchManifestV2PayloadSchema = PatchManifestPayloadSchema.unwrap()
  .extend({ schema: z.literal("goppi.patch_manifest.v2") })
  .strict()
  .readonly()
  .superRefine(validatePatchManifestInvariants)

export type PatchManifestV2Payload = z.infer<typeof PatchManifestV2PayloadSchema>

export const PatchManifestV2Schema = PatchManifestV2PayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine(validatePatchManifestInvariants)
  .superRefine((manifest, context) => {
    if (manifest.content_digest === calculatePatchManifestV2Digest(manifest)) {
      return
    }
    context.addIssue({
      code: "custom",
      message: "patch manifest content digest does not match contents",
      path: ["content_digest"],
    })
  })

export type PatchManifestV2 = z.infer<typeof PatchManifestV2Schema>

/** Parses a declared payload and attaches its deterministic content-derived identifier. */
export function sealPatchManifestV2(payloadInput: unknown): PatchManifestV2 {
  const payload = PatchManifestV2PayloadSchema.parse(payloadInput)
  return PatchManifestV2Schema.parse({
    ...payload,
    content_digest: calculatePatchManifestV2Digest(payload),
  })
}
