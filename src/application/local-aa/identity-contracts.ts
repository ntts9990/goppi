import { z } from "zod"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import {
  DigestSchema,
  type HarnessManifest,
  HarnessManifestSchema,
} from "../../contracts/common.js"
import {
  componentForHarnessPath,
  HARNESS_COMPONENTS,
  HarnessPathSchema,
} from "../../contracts/harness-path.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import { calculateComponentSnapshotDigest } from "../../proposals/digests.js"
import { LocalAaError } from "./errors.js"

export const LOCAL_AA_LIMITS = Object.freeze({
  maxCases: 200,
  maxCaseIdUtf8Bytes: 1_024,
  maxPlanBytes: 1 * 1_024 * 1_024,
  maxEnrollmentBytes: 8 * 1_024 * 1_024,
  maxObservationBytes: 256 * 1_024,
  maxRunnerAttempts: 400,
  maxObservations: 800,
  maxParsedOutcomes: 400,
  maxParsedOutcomeBytes: 256 * 1_024,
  maxResultBytes: 32 * 1_024 * 1_024,
  maxControlArtifactBytes: 64 * 1_024,
  maxOwnerGenerations: 4_096,
  metadataReadBytes: 64 * 1_024 * 1_024,
  snapshotValidationReadBytes: 64 * 1_024 * 1_024,
  privateExploreMaxBytes: 8 * 1_024 * 1_024,
  privateExploreReadBytes: 8 * 1_024 * 1_024,
  maxOwnerScanEntries: 8_192,
})

export const LOCAL_AA_DOMAINS = Object.freeze({
  authoring: "goppi:local-aa-plan-authoring:v1",
  plan: "goppi:local-aa-plan:v1",
  planAuth: "goppi:local-aa-plan-auth:v1",
  workspace: "goppi:local-aa-workspace:v1",
  runId: "goppi:local-aa-run-id:v1",
  enrollment: "goppi:local-aa-enrollment:v1",
  enrollmentAuth: "goppi:local-aa-enrollment-auth:v1",
  attemptId: "goppi:local-aa-docker-attempt-id:v1",
  requestPublicIdentity: "goppi:local-aa-request-public-identity:v1",
  requestArgv: "goppi:local-aa-request-argv:v1",
  requestEnvironment: "goppi:local-aa-request-environment:v1",
  requestStdin: "goppi:local-aa-request-stdin:v1",
  expectedPublicIdentity: "goppi:local-aa-expected-public-identity:v1",
  observation: "goppi:local-aa-process-observation:v1",
  observationAuth: "goppi:local-aa-process-observation-auth:v1",
  outcome: "goppi:local-aa-parsed-outcome:v1",
  outcomeAuth: "goppi:local-aa-parsed-outcome-auth:v1",
  result: "goppi:local-aa-result:v1",
  resultAuth: "goppi:local-aa-result-auth:v1",
  ownerReservation: "goppi:local-aa-owner-reservation:v1",
  ownerReservationAuth: "goppi:local-aa-owner-reservation-auth:v1",
  ownerRelease: "goppi:local-aa-owner-release:v1",
  ownerReleaseAuth: "goppi:local-aa-owner-release-auth:v1",
  completion: "goppi:local-aa-completion:v1",
  completionAuth: "goppi:local-aa-completion-auth:v1",
})

export const LocalAaArmSchema = z.enum(["baseline", "candidate"])
export const LocalAaArmOrderSchema = z
  .union([
    z.tuple([z.literal("baseline"), z.literal("candidate")]),
    z.tuple([z.literal("candidate"), z.literal("baseline")]),
  ])
  .readonly()
export type LocalAaArm = z.infer<typeof LocalAaArmSchema>
export type LocalAaArmOrder = z.infer<typeof LocalAaArmOrderSchema>

export const LocalAaCaseIdSchema = z
  .string()
  .min(1)
  .refine((value) => Buffer.byteLength(value, "utf8") <= LOCAL_AA_LIMITS.maxCaseIdUtf8Bytes, {
    message: "case ID exceeds the UTF-8 byte limit",
  })

export function calculateLocalAaHarnessManifest(
  files: readonly Readonly<{ path: string; digest: string; bytes: number }>[],
): HarnessManifest {
  const parsed = z
    .array(
      z
        .object({
          path: HarnessPathSchema,
          digest: DigestSchema,
          bytes: z.number().int().nonnegative(),
        })
        .strict()
        .readonly(),
    )
    .readonly()
    .parse(files)
  const byComponent = new Map<
    (typeof HARNESS_COMPONENTS)[number],
    { path: string; digest: string }[]
  >(HARNESS_COMPONENTS.map((component) => [component, []]))
  for (const file of parsed) {
    const component = componentForHarnessPath(file.path)
    if (component === null) throw new LocalAaError("LOCAL_AA_ARTIFACT_INVALID")
    byComponent.get(component)?.push({ path: file.path, digest: file.digest })
  }
  return HarnessManifestSchema.parse(
    Object.fromEntries(
      HARNESS_COMPONENTS.map((component) => [
        component,
        calculateComponentSnapshotDigest(byComponent.get(component) ?? []),
      ]),
    ),
  )
}

export function deriveLocalAaWorkspaceNamespace(planDigest: string, alias: string): string {
  return calculateLengthPrefixedSha256([
    LOCAL_AA_DOMAINS.workspace,
    DigestSchema.parse(planDigest),
    LocalAliasSchema.parse(alias),
  ]).slice("sha256:".length)
}

export function deriveLocalAaRunId(
  input: Readonly<{
    alias: string
    planDigest: string
    approvalReceiptDigest: string
    evalsetDigest: string
    assignmentDigest: string
    configDigest: string
    snapshotSourceDigest: string
    orderedCaseIds: readonly string[]
    armOrder: LocalAaArmOrder
  }>,
): string {
  const caseIds = z
    .array(LocalAaCaseIdSchema)
    .min(1)
    .max(LOCAL_AA_LIMITS.maxCases)
    .parse(input.orderedCaseIds)
  return calculateLengthPrefixedSha256([
    LOCAL_AA_DOMAINS.runId,
    LocalAliasSchema.parse(input.alias),
    DigestSchema.parse(input.planDigest),
    DigestSchema.parse(input.approvalReceiptDigest),
    DigestSchema.parse(input.evalsetDigest),
    DigestSchema.parse(input.assignmentDigest),
    DigestSchema.parse(input.configDigest),
    DigestSchema.parse(input.snapshotSourceDigest),
    ...caseIds,
    ...LocalAaArmOrderSchema.parse(input.armOrder),
  ])
}
