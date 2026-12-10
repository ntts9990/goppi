import { z } from "zod"
import type { HarnessComponent } from "./common.js"
import { DigestSchema, HarnessComponentSchema, HarnessManifestSchema } from "./common.js"
import { HarnessPathSchema, isHarnessComponentPath } from "./harness-path.js"

const PatchChangeSchema = z
  .object({
    component: HarnessComponentSchema,
    path: HarnessPathSchema,
    operation: z.enum(["add", "modify", "delete"]),
    before_digest: DigestSchema.optional(),
    after_digest: DigestSchema.optional(),
  })
  .strict()
  .readonly()
  .superRefine((change, context) => {
    if (!isHarnessComponentPath(change.component, change.path)) {
      context.addIssue({
        code: "custom",
        message: "change path must match its declared harness component",
        path: ["path"],
      })
    }
    const hasBefore = change.before_digest !== undefined
    const hasAfter = change.after_digest !== undefined
    if (change.operation === "add" && (!hasAfter || hasBefore)) {
      context.addIssue({ code: "custom", message: "add requires only after_digest" })
    }
    if (change.operation === "modify" && (!hasBefore || !hasAfter)) {
      context.addIssue({ code: "custom", message: "modify requires both file digests" })
    }
    if (change.operation === "delete" && (!hasBefore || hasAfter)) {
      context.addIssue({ code: "custom", message: "delete requires only before_digest" })
    }
  })

const SingleComponentAttributionSchema = z
  .object({
    mode: z.literal("single_component"),
    component: HarnessComponentSchema,
  })
  .strict()
  .readonly()

const LadderAblationAttributionSchema = z
  .object({
    mode: z.literal("ladder_ablation"),
    components: z.array(HarnessComponentSchema).min(2).readonly(),
    plan_digest: DigestSchema,
  })
  .strict()
  .readonly()

const AttributionSchema = z.discriminatedUnion("mode", [
  SingleComponentAttributionSchema,
  LadderAblationAttributionSchema,
])

export const PatchManifestPayloadSchema = z
  .object({
    patch_id: z.string().min(1),
    created_at: z.string().datetime(),
    parent: z
      .object({
        harness_version: DigestSchema,
        manifest: HarnessManifestSchema,
      })
      .strict()
      .readonly(),
    candidate: z
      .object({
        harness_version: DigestSchema,
        manifest: HarnessManifestSchema,
      })
      .strict()
      .readonly(),
    attribution: AttributionSchema,
    evidence_refs: z
      .array(
        z
          .object({
            kind: z.enum(["trace", "evidence", "decision"]),
            digest: DigestSchema,
          })
          .strict()
          .readonly(),
      )
      .min(1)
      .readonly(),
    root_cause: z
      .object({
        component: HarnessComponentSchema,
        hypothesis: z.string().min(1),
        evidence_refs: z.array(DigestSchema).min(1).readonly(),
      })
      .strict()
      .readonly(),
    changes: z.array(PatchChangeSchema).min(1).readonly(),
    prediction: z
      .object({
        benefit: z.string().min(1),
        regressions: z
          .array(
            z
              .object({
                risk: z.string().min(1),
                case_ids: z.array(z.string().min(1)).min(1).readonly(),
              })
              .strict()
              .readonly(),
          )
          .min(1)
          .readonly(),
      })
      .strict()
      .readonly(),
    constraints: z
      .object({
        write_scope: z.literal("harness_only"),
        rollout_budget: z
          .object({
            max_runs: z.number().int().positive(),
            max_cost_usd: z.number().nonnegative(),
          })
          .strict()
          .readonly(),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()

export type PatchManifestPayload = z.infer<typeof PatchManifestPayloadSchema>

export const PatchManifestSchema = PatchManifestPayloadSchema.unwrap()
  .extend({
    schema: z.literal("goppi.patch_manifest.v1"),
    content_digest: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine(validatePatchManifestInvariants)

export type PatchManifest = z.infer<typeof PatchManifestSchema>

export function validatePatchManifestInvariants(
  manifest: PatchManifestPayload,
  context: z.RefinementCtx,
): void {
  const changedComponents = uniqueComponents(manifest.changes.map((change) => change.component))
  const manifestChanges = HarnessComponentSchema.options.filter(
    (component) => manifest.parent.manifest[component] !== manifest.candidate.manifest[component],
  )
  if (!sameComponents(changedComponents, manifestChanges)) {
    context.addIssue({
      code: "custom",
      message: "declared changes must match changed component digests",
      path: ["changes"],
    })
  }
  if (manifest.attribution.mode === "single_component") {
    validateSingleComponent(manifest.attribution.component, changedComponents, context)
    return
  }
  validateLadderAblation(manifest.attribution.components, changedComponents, context)
}

function uniqueComponents(components: readonly HarnessComponent[]): readonly HarnessComponent[] {
  return [...new Set(components)]
}

function sameComponents(
  left: readonly HarnessComponent[],
  right: readonly HarnessComponent[],
): boolean {
  return left.length === right.length && left.every((component) => right.includes(component))
}

function validateSingleComponent(
  component: HarnessComponent,
  changedComponents: readonly HarnessComponent[],
  context: z.RefinementCtx,
): void {
  if (changedComponents.length === 1 && changedComponents[0] === component) {
    return
  }
  context.addIssue({
    code: "custom",
    message: "single_component attribution must edit exactly one matching component",
    path: ["attribution"],
  })
}

function validateLadderAblation(
  components: readonly HarnessComponent[],
  changedComponents: readonly HarnessComponent[],
  context: z.RefinementCtx,
): void {
  const declared = new Set(components)
  if (declared.size !== components.length) {
    context.addIssue({
      code: "custom",
      message: "ladder_ablation components must be unique",
      path: ["attribution", "components"],
    })
  }
  if (!sameComponents(components, changedComponents)) {
    context.addIssue({
      code: "custom",
      message: "ladder_ablation components must match changed components",
      path: ["attribution", "components"],
    })
  }
  for (const component of changedComponents) {
    if (!declared.has(component)) {
      context.addIssue({
        code: "custom",
        message: "ladder_ablation must declare every changed component",
        path: ["attribution", "components"],
      })
    }
  }
}
