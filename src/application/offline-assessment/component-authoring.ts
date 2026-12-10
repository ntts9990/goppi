import { z } from "zod"
import {
  AuthoredCaseFamilySchema,
  AuthoredSourceClaimSchema,
} from "../../case-inventory/authored-case.js"
import { authorCaseInventory } from "../../case-inventory/authoring.js"
import {
  CASE_INVENTORY_LIMITS,
  type CaseInventoryAuthoringSpec,
  CaseInventoryAuthoringSpecSchema,
} from "../../case-inventory/contracts.js"
import { createCaseInventoryStore } from "../../case-inventory/storage.js"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import {
  ensurePrivateProjectJsonTemplate,
  ProjectArtifactTooLargeError,
  projectFileExists,
  readProjectFile,
} from "../../project/artifacts.js"
import { canonicalContentAuthenticationTag } from "../../project/authenticated-content.js"
import { canonicalProjectRoot } from "../../project/private-filesystem.js"
import { captureUtf8FinalMessageSource } from "../../project/source-capture.js"
import { loadLocalIntegrityKey } from "../live-execution/integrity-key.js"
import {
  OFFLINE_ASSESSMENT_LIMITS,
  OfflineAssessmentIdSchema,
  OfflineAssessmentProducerClaimSchema,
  OfflineAssessmentResourcesSchema,
} from "./contracts.js"
import {
  assertReviewedPreparationAuthoringVacant,
  captureReviewedFinalAnswer,
  type PreparedReviewedOfflineAssessment,
  prepareReviewedOfflineAssessment,
} from "./reviewed-preparation.js"

const IDENTITY_DOMAIN = "goppi:assessment-component-identity:v1\0"
const OPERATION_IDENTITY_DOMAIN = "goppi:assessment-component-operation:v1\0"
const DEFAULT_CREATED_AT = "1970-01-01T00:00:00.000Z"
const ComponentSourceKindSchema = z.enum(["manual", "synthetic", "git_pr"])

type AuthoringFlight = Readonly<{
  operationIdentity: string
  promise: Promise<AuthoredReviewedOfflineAssessment>
}>

const authoringFlights = new Map<string, AuthoringFlight>()

export type ReviewedOfflineAssessmentComponentAuthoringInput = Readonly<{
  projectRoot: string
  assessmentId: string
  instructionPath: string
  privateMaterialPath: string
  verifierPath: string
  positiveControlPath: string
  negativeControlPath: string
  finalAnswerPath: string
  family?: string | undefined
  sourceKind?: string | undefined
  sourceReference?: string | undefined
  resources: unknown
  producerClaim: unknown
  testHooks?: Readonly<{
    now?: () => Date
    afterCaseSpecAbsenceObserved?: () => void | Promise<void>
    beforeCaseSpecClaim?: () => void | Promise<void>
    beforeAssessmentWriters?: () => void | Promise<void>
    afterFlightObserved?: (relation: "same" | "different") => void | Promise<void>
  }>
}>

export type AuthoredReviewedOfflineAssessment = Readonly<{
  caseSpecPath: string
  prepared: PreparedReviewedOfflineAssessment
}>

export type ComponentAuthoringErrorCode =
  | "COMPONENT_AUTHORING_SOURCE_REFERENCE_REQUIRED"
  | "COMPONENT_AUTHORING_CASE_SPEC_INVALID"
  | "COMPONENT_AUTHORING_CASE_SPEC_CONFLICT"
  | "COMPONENT_AUTHORING_CLOCK_INVALID"

export class ComponentAuthoringError extends Error {
  readonly name = "ComponentAuthoringError"

  constructor(readonly code: ComponentAuthoringErrorCode) {
    super(code)
  }
}

export async function authorReviewedOfflineAssessmentFromComponents(
  input: ReviewedOfflineAssessmentComponentAuthoringInput,
): Promise<AuthoredReviewedOfflineAssessment> {
  const assessmentId = OfflineAssessmentIdSchema.parse(input.assessmentId)
  const projectRoot = await canonicalProjectRoot(input.projectRoot)
  const family = AuthoredCaseFamilySchema.parse(input.family ?? "operator-authored")
  const sourceKind = ComponentSourceKindSchema.parse(input.sourceKind ?? "manual")
  const sourceReference = sourceReferenceFor(sourceKind, input.sourceReference)
  const source = AuthoredSourceClaimSchema.parse({ kind: sourceKind, reference: sourceReference })
  const resources = OfflineAssessmentResourcesSchema.parse(input.resources)
  const producerClaim = OfflineAssessmentProducerClaimSchema.parse(input.producerClaim)

  const [instruction, privateMaterial, verifier, positiveControl, negativeControl, answer] =
    await Promise.all([
      captureUtf8FinalMessageSource({
        projectRoot,
        sourcePath: input.instructionPath,
        maxBytes: CASE_INVENTORY_LIMITS.maxInstructionBytes,
      }),
      captureUtf8FinalMessageSource({
        projectRoot,
        sourcePath: input.privateMaterialPath,
        maxBytes: CASE_INVENTORY_LIMITS.maxPrivateMaterialBytes,
      }),
      captureUtf8FinalMessageSource({
        projectRoot,
        sourcePath: input.verifierPath,
        maxBytes: CASE_INVENTORY_LIMITS.maxVerifierSourceBytes,
      }),
      captureUtf8FinalMessageSource({
        projectRoot,
        sourcePath: input.positiveControlPath,
        maxBytes: CASE_INVENTORY_LIMITS.maxControlOutputBytes,
      }),
      captureUtf8FinalMessageSource({
        projectRoot,
        sourcePath: input.negativeControlPath,
        maxBytes: CASE_INVENTORY_LIMITS.maxControlOutputBytes,
      }),
      captureReviewedFinalAnswer({
        projectRoot,
        finalAnswerPath: input.finalAnswerPath,
      }),
    ])
  const classification = source.kind === "synthetic" ? "synthetic_fixture" : "curated_development"
  const componentIdentity = Object.freeze({
    schema: "goppi.assessment_component_identity.v1" as const,
    classification,
    family,
    source_group: null,
    source,
    instruction: instruction.text,
    private_material: privateMaterial.text,
    verifier: Object.freeze({
      outcome: "binary" as const,
      protocol: "json_stdio_assessment_v1" as const,
      verifier_body: verifier.text,
    }),
    controls: Object.freeze([
      Object.freeze({
        role: "positive" as const,
        expected_binary: true as const,
        assistant_output: positiveControl.text,
      }),
      Object.freeze({
        role: "negative" as const,
        expected_binary: false as const,
        assistant_output: negativeControl.text,
      }),
    ] as const),
  })

  validatePreKeyComponents(componentIdentity)
  const key = await loadLocalIntegrityKey(projectRoot, { create: true })
  const identityHex = canonicalContentAuthenticationTag(
    IDENTITY_DOMAIN,
    componentIdentity,
    key,
  ).slice("sha256:".length)
  const ids = Object.freeze({
    inventory: `authored-${identityHex}`,
    case: `case-${identityHex}`,
    verifier: `authored-verifier-${identityHex}`,
    positiveControl: `pass-${identityHex}`,
    negativeControl: `fail-${identityHex}`,
  })
  const caseSpecPath = `.goppi/authoring/case-inventory-${ids.inventory}.json`
  const expectedAuthoredFields = authoredFields(componentIdentity, ids)
  const inventoryStore = createCaseInventoryStore({
    projectRoot,
    key,
    budget: { remainingBytes: OFFLINE_ASSESSMENT_LIMITS.maxMetadataBytes },
  })

  const operationIdentity = canonicalContentAuthenticationTag(
    OPERATION_IDENTITY_DOMAIN,
    {
      component_identity: componentIdentity,
      final_answer: {
        source_path: input.finalAnswerPath,
        raw_sha256: answer.capture.raw_sha256,
        decoded_string_identity: answer.capture.decoded_string_identity,
      },
      resources,
      producer_claim: producerClaim,
    },
    key,
  )
  return serializeAuthoringOperation(
    `${projectRoot}\0${assessmentId}`,
    operationIdentity,
    input.testHooks?.afterFlightObserved,
    async () => {
      let caseSpec: CaseInventoryAuthoringSpec
      if (await projectFileExists(projectRoot, caseSpecPath)) {
        caseSpec = await readAndVerifyCaseSpec(projectRoot, caseSpecPath, expectedAuthoredFields)
      } else {
        await input.testHooks?.afterCaseSpecAbsenceObserved?.()
        let newlyPublishedSpec: CaseInventoryAuthoringSpec | undefined
        try {
          await assertReviewedPreparationAuthoringVacant({ projectRoot, assessmentId, key })
          await inventoryStore.assertAuthoringVacant(ids.inventory)
        } catch (cause) {
          if (!(await projectFileExists(projectRoot, caseSpecPath))) throw cause
          newlyPublishedSpec = await readAndVerifyCaseSpec(
            projectRoot,
            caseSpecPath,
            expectedAuthoredFields,
          )
        }
        if (newlyPublishedSpec === undefined) {
          const createdAt = createdAtFrom(input.testHooks?.now)
          const candidate = parseAndSizeCaseSpec({
            ...expectedAuthoredFields,
            created_at: createdAt,
          })
          await input.testHooks?.beforeCaseSpecClaim?.()
          await ensurePrivateProjectJsonTemplate(projectRoot, caseSpecPath, candidate)
          caseSpec = await readAndVerifyCaseSpec(projectRoot, caseSpecPath, expectedAuthoredFields)
        } else {
          caseSpec = newlyPublishedSpec
        }
      }

      const authored = authorCaseInventory(caseSpec, key)
      await inventoryStore.assertCompatibleInventoryOccupant(authored)
      await input.testHooks?.beforeAssessmentWriters?.()
      const prepared = await prepareReviewedOfflineAssessment({
        projectRoot,
        assessmentId,
        caseSpec,
        finalAnswerPath: input.finalAnswerPath,
        preCapturedFinalAnswer: answer,
        resources,
        producerClaim,
      })
      return Object.freeze({ caseSpecPath, prepared })
    },
  )
}

async function serializeAuthoringOperation(
  flightKey: string,
  operationIdentity: string,
  afterFlightObserved: ((relation: "same" | "different") => void | Promise<void>) | undefined,
  operation: () => Promise<AuthoredReviewedOfflineAssessment>,
): Promise<AuthoredReviewedOfflineAssessment> {
  while (true) {
    const current = authoringFlights.get(flightKey)
    if (current !== undefined) {
      const relation = current.operationIdentity === operationIdentity ? "same" : "different"
      await afterFlightObserved?.(relation)
      if (relation === "same") return current.promise
      await current.promise.catch(() => undefined)
      if (authoringFlights.get(flightKey) === current) authoringFlights.delete(flightKey)
      continue
    }

    const flight: AuthoringFlight = Object.freeze({
      operationIdentity,
      promise: Promise.resolve().then(operation),
    })
    authoringFlights.set(flightKey, flight)
    try {
      return await flight.promise
    } finally {
      if (authoringFlights.get(flightKey) === flight) authoringFlights.delete(flightKey)
    }
  }
}

function sourceReferenceFor(
  sourceKind: z.infer<typeof ComponentSourceKindSchema>,
  sourceReference: string | undefined,
): string {
  if (sourceReference !== undefined) return sourceReference
  if (sourceKind === "manual") return "manual:component-files"
  throw new ComponentAuthoringError("COMPONENT_AUTHORING_SOURCE_REFERENCE_REQUIRED")
}

function authoredFields(
  identity: Readonly<{
    classification: "synthetic_fixture" | "curated_development"
    family: string
    source_group: null
    source: Readonly<{ kind: "manual" | "synthetic" | "git_pr"; reference: string }>
    instruction: string
    private_material: string
    verifier: Readonly<{
      outcome: "binary"
      protocol: "json_stdio_assessment_v1"
      verifier_body: string
    }>
    controls: readonly [
      Readonly<{ expected_binary: true; assistant_output: string }>,
      Readonly<{ expected_binary: false; assistant_output: string }>,
    ]
  }>,
  ids: Readonly<{
    inventory: string
    case: string
    verifier: string
    positiveControl: string
    negativeControl: string
  }>,
) {
  return Object.freeze({
    schema: "goppi.case_inventory_authoring_spec.v1" as const,
    inventory_id: ids.inventory,
    classification: identity.classification,
    verifier: Object.freeze({
      verifier_id: ids.verifier,
      outcome: identity.verifier.outcome,
      protocol: identity.verifier.protocol,
      verifier_body: identity.verifier.verifier_body,
    }),
    cases: Object.freeze([
      Object.freeze({
        case_id: ids.case,
        family: identity.family,
        source_group: identity.source_group,
        source: identity.source,
        instruction: identity.instruction,
        private_material: identity.private_material,
        controls: Object.freeze([
          Object.freeze({
            control_id: ids.positiveControl,
            assistant_output: identity.controls[0].assistant_output,
            expected_binary: true,
          }),
          Object.freeze({
            control_id: ids.negativeControl,
            assistant_output: identity.controls[1].assistant_output,
            expected_binary: false,
          }),
        ]),
      }),
    ]),
  })
}

function validatePreKeyComponents(identity: Parameters<typeof authoredFields>[0]): void {
  const placeholder = "0".repeat(64)
  const fields = authoredFields(identity, {
    inventory: `authored-${placeholder}`,
    case: `case-${placeholder}`,
    verifier: `authored-verifier-${placeholder}`,
    positiveControl: `pass-${placeholder}`,
    negativeControl: `fail-${placeholder}`,
  })
  const spec = parseAndSizeCaseSpec({ ...fields, created_at: DEFAULT_CREATED_AT })
  // A throwaway key makes the existing inventory owner compute its exact sealed size.
  // Its fixed-length digests match the eventual key's size; no probe artifact is published.
  authorCaseInventory(spec, new Uint8Array(32))
}

function parseAndSizeCaseSpec(input: unknown): CaseInventoryAuthoringSpec {
  const parsed = CaseInventoryAuthoringSpecSchema.parse(input)
  if (
    Buffer.byteLength(`${canonicalJson(parsed)}\n`, "utf8") > CASE_INVENTORY_LIMITS.maxArtifactBytes
  )
    throw new ProjectArtifactTooLargeError()
  return parsed
}

async function readAndVerifyCaseSpec(
  projectRoot: string,
  caseSpecPath: string,
  expectedAuthoredFields: ReturnType<typeof authoredFields>,
): Promise<CaseInventoryAuthoringSpec> {
  let text: string
  try {
    text = await readProjectFile(projectRoot, caseSpecPath, {
      maxBytes: CASE_INVENTORY_LIMITS.maxArtifactBytes,
    })
    const raw = JSON.parse(text) as unknown
    const parsed = parseAndSizeCaseSpec(raw)
    if (text !== `${canonicalJson(parsed)}\n`)
      throw new ComponentAuthoringError("COMPONENT_AUTHORING_CASE_SPEC_INVALID")
    const { created_at: _createdAt, ...authored } = parsed
    if (canonicalJson(authored) !== canonicalJson(expectedAuthoredFields))
      throw new ComponentAuthoringError("COMPONENT_AUTHORING_CASE_SPEC_CONFLICT")
    return parsed
  } catch (cause) {
    if (cause instanceof ComponentAuthoringError) throw cause
    throw new ComponentAuthoringError("COMPONENT_AUTHORING_CASE_SPEC_INVALID")
  }
}

function createdAtFrom(now: (() => Date) | undefined): string {
  const value = now?.() ?? new Date()
  if (!(value instanceof Date) || !Number.isFinite(value.getTime()))
    throw new ComponentAuthoringError("COMPONENT_AUTHORING_CLOCK_INVALID")
  return value.toISOString()
}
