import { createHmac, timingSafeEqual } from "node:crypto"

import { z } from "zod"

import {
  buildPairedTrajectoryCapture,
  calculatePairedTrajectoryUnitDigest,
  PAIRED_TRAJECTORY_LIMITS,
  type PairedTrajectoryAdmissionFacts,
  PairedTrajectoryAdmissionFactsSchema,
  type PairedTrajectoryArmFact,
  type PairedTrajectoryCapture,
  PairedTrajectoryCaptureSchema,
  type PairedTrajectoryResumeEvidence,
  resolveCaptureForBundle,
} from "../../binding/paired-trajectory.js"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import { type ReadProjectByteBudget, readProjectFile } from "../../project/artifacts.js"
import { ProjectError } from "../../project/errors.js"
import { writeImmutableProjectJson } from "../../project/immutable-artifacts.js"
import { isMissing } from "../../project/private-filesystem.js"

const ADMISSION_DIGEST_DOMAIN = "goppi:paired-trajectory-admission:v1"
const ADMISSION_AUTH_DOMAIN = "goppi:paired-trajectory-admission-auth:v1\0"
const CAPTURE_DIGEST_DOMAIN = "goppi:paired-trajectory-capture:v1"
const CAPTURE_AUTH_DOMAIN = "goppi:paired-trajectory-capture-auth:v1\0"

export const PairedTrajectoryAdmissionSchema = PairedTrajectoryAdmissionFactsSchema.unwrap()
  .extend({
    schema: z.literal("goppi.paired_trajectory_admission.v1"),
    content_digest: DigestSchema,
    authentication_tag: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const { authentication_tag: _authenticationTag, content_digest, ...payload } = value
    const { schema: _schema, ...facts } = payload
    const parsedFacts = PairedTrajectoryAdmissionFactsSchema.safeParse(facts)
    if (!parsedFacts.success)
      context.addIssue({ code: "custom", message: "trajectory admission facts invalid" })
    if (content_digest !== admissionDigest(payload))
      context.addIssue({ code: "custom", message: "trajectory admission digest mismatch" })
  })
export type PairedTrajectoryAdmission = z.infer<typeof PairedTrajectoryAdmissionSchema>

export const PairedTrajectoryCaptureEnvelopeSchema = z
  .object({
    schema: z.literal("goppi.paired_trajectory_capture.v1"),
    admission_digest: DigestSchema,
    capture: PairedTrajectoryCaptureSchema,
    content_digest: DigestSchema,
    authentication_tag: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    const { authentication_tag: _authenticationTag, content_digest, ...payload } = value
    if (content_digest !== captureDigest(payload))
      context.addIssue({ code: "custom", message: "trajectory capture digest mismatch" })
  })
export type PairedTrajectoryCaptureEnvelope = z.infer<typeof PairedTrajectoryCaptureEnvelopeSchema>

export class PairedTrajectoryStoreError extends Error {
  readonly name = "PairedTrajectoryStoreError"
  constructor(
    readonly code:
      | "PAIRED_TRAJECTORY_AUTHENTICATION_FAILED"
      | "PAIRED_TRAJECTORY_ADMISSION_MISMATCH"
      | "PAIRED_TRAJECTORY_CAPTURE_CONFLICT"
      | "PAIRED_TRAJECTORY_LIMIT_EXCEEDED"
      | "PAIRED_TRAJECTORY_STORAGE_FAILED",
    options?: ErrorOptions,
  ) {
    super(code, options)
  }
}

export function createPairedTrajectoryAdmission(
  factsInput: PairedTrajectoryAdmissionFacts,
  key: Uint8Array,
): PairedTrajectoryAdmission {
  const facts = PairedTrajectoryAdmissionFactsSchema.parse(factsInput)
  const payload = {
    schema: "goppi.paired_trajectory_admission.v1" as const,
    ...facts,
  }
  const withDigest = { ...payload, content_digest: admissionDigest(payload) }
  const admission = PairedTrajectoryAdmissionSchema.parse({
    ...withDigest,
    authentication_tag: authenticationTag(ADMISSION_AUTH_DOMAIN, withDigest, key),
  })
  if (canonicalBytes(admission) > PAIRED_TRAJECTORY_LIMITS.maxAdmissionBytes)
    throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_LIMIT_EXCEEDED")
  return admission
}

export function authenticatePairedTrajectoryAdmission(
  input: unknown,
  key: Uint8Array,
): PairedTrajectoryAdmission {
  const admission = PairedTrajectoryAdmissionSchema.parse(input)
  const { authentication_tag, ...authenticated } = admission
  verifyAuthenticationTag(ADMISSION_AUTH_DOMAIN, authenticated, authentication_tag, key)
  return admission
}

export async function recordPairedTrajectory(
  input: Readonly<{
    projectRoot: string
    admission: PairedTrajectoryAdmission
    fact: PairedTrajectoryArmFact
    resumeEvidence: PairedTrajectoryResumeEvidence
    key: Uint8Array
    readBudget?: ReadProjectByteBudget
  }>,
  injected: Readonly<{
    writeImmutable?: typeof writeImmutableProjectJson
  }> = {},
): Promise<
  Readonly<{
    publication: "created" | "existing" | "preserved_prior_capture"
    envelope: PairedTrajectoryCaptureEnvelope
    effective_capture: PairedTrajectoryCapture
  }>
> {
  const admission = authenticatePairedTrajectoryAdmission(input.admission, input.key)
  assertAdmissionMatchesFact(admission, input.fact)
  const candidate = buildPairedTrajectoryCapture(input.fact, admission.retention_policy)
  const path = capturePath(input.fact.unit)
  const existing = await loadOptionalCapture(
    input.projectRoot,
    path,
    admission.retention_policy.slot_quota_bytes,
    input.key,
    input.readBudget,
  )
  if (existing !== undefined) assertEnvelopeAdmission(existing, admission)
  const resolution = resolveCaptureForBundle({
    expected_unit: input.fact.unit,
    expected_context: input.fact.context,
    candidate,
    ...(existing === undefined ? {} : { existing: existing.capture }),
    current_case_origins: input.fact.case_origins,
    resume_evidence: input.resumeEvidence,
  })
  if (resolution.action === "reuse_existing")
    return {
      publication: "existing",
      envelope: requiredExisting(existing),
      effective_capture: resolution.capture,
    }
  if (resolution.action === "preserved_prior_capture")
    return {
      publication: "preserved_prior_capture",
      envelope: requiredExisting(existing),
      effective_capture: effectiveUnavailable(candidate, resolution),
    }

  let effectiveCapture = resolution.capture
  let envelope = sealCapture(admission, effectiveCapture, input.key)
  if (
    effectiveCapture.source_availability === "retained" &&
    canonicalBytes(envelope) > admission.retention_policy.slot_quota_bytes
  ) {
    effectiveCapture = PairedTrajectoryCaptureSchema.parse({
      unit: effectiveCapture.unit,
      context: effectiveCapture.context,
      bundle_digest: effectiveCapture.bundle_digest,
      roster_count: effectiveCapture.roster_count,
      roster_digest: effectiveCapture.roster_digest,
      source_availability: "not_retained",
      unavailable_reason: "capture_limit_exceeded",
      capture_completeness: "incomplete",
    })
    envelope = sealCapture(admission, effectiveCapture, input.key)
  }
  assertCaptureSize(envelope, admission)
  try {
    const publication = await (injected.writeImmutable ?? writeImmutableProjectJson)(
      input.projectRoot,
      path,
      envelope,
    )
    if (publication === "created")
      return { publication: "created", envelope, effective_capture: effectiveCapture }
    return { publication: "existing", envelope, effective_capture: effectiveCapture }
  } catch (cause) {
    if (!(cause instanceof ProjectError) || cause.code !== "IMMUTABLE_CONFLICT")
      throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_STORAGE_FAILED", { cause })
    const winner = await loadPairedTrajectoryCaptureEnvelope({
      projectRoot: input.projectRoot,
      unit: input.fact.unit,
      maxBytes: admission.retention_policy.slot_quota_bytes,
      key: input.key,
      ...(input.readBudget === undefined ? {} : { readBudget: input.readBudget }),
    })
    assertEnvelopeAdmission(winner, admission)
    const raced = resolveCaptureForBundle({
      expected_unit: input.fact.unit,
      expected_context: input.fact.context,
      candidate,
      existing: winner.capture,
      current_case_origins: input.fact.case_origins,
      resume_evidence: input.resumeEvidence,
    })
    if (raced.action === "publish")
      throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_CAPTURE_CONFLICT")
    return raced.action === "reuse_existing"
      ? { publication: "existing", envelope: winner, effective_capture: raced.capture }
      : {
          publication: "preserved_prior_capture",
          envelope: winner,
          effective_capture: effectiveUnavailable(candidate, raced),
        }
  }
}

export async function loadPairedTrajectoryCaptureEnvelope(
  input: Readonly<{
    projectRoot: string
    unit: PairedTrajectoryArmFact["unit"]
    maxBytes: number
    key: Uint8Array
    readBudget?: ReadProjectByteBudget
  }>,
): Promise<PairedTrajectoryCaptureEnvelope> {
  const envelope = await readCaptureEnvelope(
    input.projectRoot,
    capturePath(input.unit),
    input.maxBytes,
    input.key,
    input.readBudget,
    false,
  )
  if (envelope === undefined)
    throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_STORAGE_FAILED")
  return envelope
}

function sealCapture(
  admission: PairedTrajectoryAdmission,
  capture: PairedTrajectoryCapture,
  key: Uint8Array,
): PairedTrajectoryCaptureEnvelope {
  const payload = {
    schema: "goppi.paired_trajectory_capture.v1" as const,
    admission_digest: admission.content_digest,
    capture,
  }
  const withDigest = { ...payload, content_digest: captureDigest(payload) }
  return PairedTrajectoryCaptureEnvelopeSchema.parse({
    ...withDigest,
    authentication_tag: authenticationTag(CAPTURE_AUTH_DOMAIN, withDigest, key),
  })
}

async function loadOptionalCapture(
  projectRoot: string,
  path: string,
  maxBytes: number,
  key: Uint8Array,
  readBudget?: ReadProjectByteBudget,
): Promise<PairedTrajectoryCaptureEnvelope | undefined> {
  return readCaptureEnvelope(projectRoot, path, maxBytes, key, readBudget, true)
}

async function readCaptureEnvelope(
  projectRoot: string,
  path: string,
  maxBytes: number,
  key: Uint8Array,
  readBudget: ReadProjectByteBudget | undefined,
  optional: boolean,
): Promise<PairedTrajectoryCaptureEnvelope | undefined> {
  let text: string
  try {
    text = await readProjectFile(projectRoot, path, {
      maxBytes,
      ...(readBudget === undefined ? {} : { budget: readBudget }),
    })
  } catch (cause) {
    if (optional && isMissing(cause)) return undefined
    throw cause
  }
  try {
    const envelope = PairedTrajectoryCaptureEnvelopeSchema.parse(JSON.parse(text))
    const { authentication_tag, ...authenticated } = envelope
    verifyAuthenticationTag(CAPTURE_AUTH_DOMAIN, authenticated, authentication_tag, key)
    return envelope
  } catch (cause) {
    if (cause instanceof PairedTrajectoryStoreError) throw cause
    throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_STORAGE_FAILED", { cause })
  }
}

function assertAdmissionMatchesFact(
  admission: PairedTrajectoryAdmission,
  fact: PairedTrajectoryArmFact,
): void {
  if (
    admission.cycle_run_id !== fact.unit.cycle_run_id ||
    admission.plan_digest !== fact.context.plan_digest ||
    admission.execution_identity_digest !== fact.context.execution_identity_digest ||
    admission.planned_repeat_count !== fact.context.declared_repeats ||
    fact.unit.repeat_index >= admission.planned_repeat_count
  )
    throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_ADMISSION_MISMATCH")
}

function assertEnvelopeAdmission(
  envelope: PairedTrajectoryCaptureEnvelope,
  admission: PairedTrajectoryAdmission,
): void {
  if (envelope.admission_digest !== admission.content_digest)
    throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_ADMISSION_MISMATCH")
}

function assertCaptureSize(
  envelope: PairedTrajectoryCaptureEnvelope,
  admission: PairedTrajectoryAdmission,
): void {
  const bytes = canonicalBytes(envelope)
  if (
    bytes > admission.retention_policy.slot_quota_bytes ||
    (envelope.capture.source_availability !== "retained" &&
      bytes > admission.retention_policy.max_unavailable_bytes)
  )
    throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_LIMIT_EXCEEDED")
}

function effectiveUnavailable(
  candidate: PairedTrajectoryCapture,
  resolution: Extract<
    ReturnType<typeof resolveCaptureForBundle>,
    { action: "preserved_prior_capture" }
  >,
): PairedTrajectoryCapture {
  return PairedTrajectoryCaptureSchema.parse({
    ...candidate,
    source_availability: resolution.effective_source_availability,
    unavailable_reason: resolution.effective_unavailable_reason,
    capture_completeness: "incomplete",
  })
}

function requiredExisting(
  value: PairedTrajectoryCaptureEnvelope | undefined,
): PairedTrajectoryCaptureEnvelope {
  if (value === undefined)
    throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_CAPTURE_CONFLICT")
  return value
}

function capturePath(unit: PairedTrajectoryArmFact["unit"]): string {
  return `.goppi/runs/${unit.cycle_run_id.slice(7)}/trajectory-v1/${calculatePairedTrajectoryUnitDigest(unit).slice(7)}.json`
}

function admissionDigest(payload: unknown): string {
  return calculateLengthPrefixedSha256([ADMISSION_DIGEST_DOMAIN, canonicalJson(payload)])
}

function captureDigest(payload: unknown): string {
  return calculateLengthPrefixedSha256([CAPTURE_DIGEST_DOMAIN, canonicalJson(payload)])
}

function authenticationTag(domain: string, value: unknown, key: Uint8Array): string {
  return `sha256:${createHmac("sha256", key).update(domain).update(canonicalJson(value)).digest("hex")}`
}

function verifyAuthenticationTag(
  domain: string,
  value: unknown,
  actualTag: string,
  key: Uint8Array,
): void {
  const actual = Buffer.from(actualTag.slice(7), "hex")
  const expected = Buffer.from(authenticationTag(domain, value, key).slice(7), "hex")
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_AUTHENTICATION_FAILED")
}

function canonicalBytes(value: unknown): number {
  return Buffer.byteLength(`${canonicalJson(value)}\n`, "utf8")
}
