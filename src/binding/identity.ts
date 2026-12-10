import type { HarnessManifest } from "../contracts/common.js"
import { HarnessManifestSchema } from "../contracts/common.js"
import { TraceReportStageSchema } from "../contracts/stage.js"
import type { EvalTrace } from "../contracts/trace.js"
import type { ExternalVerifierOutcome } from "./types.js"
import { BindingFailureCode, VerifierBindingError } from "./types.js"

export type TraceIdentity = Readonly<{
  case_id: string
  run_id: string
  variant_id: string
  split: ExternalVerifierOutcome["split"]
  agent: Readonly<{ readonly version: string; readonly manifest: HarnessManifest }>
  config_hash: string
}>

export function getTraceIdentities(trace: EvalTrace): ReadonlyMap<string, TraceIdentity> {
  const identities = new Map<string, TraceIdentity>()
  for (const resourceSpan of trace.resourceSpans) {
    const identity = extractTraceIdentity(resourceSpan)
    identities.set(identity.case_id, identity)
  }
  return identities
}

export function verifyIdentity(identity: TraceIdentity, outcome: ExternalVerifierOutcome): void {
  if (
    identity.case_id !== outcome.case_id ||
    identity.run_id !== outcome.run_id ||
    identity.variant_id !== outcome.variant_id ||
    identity.split !== outcome.split ||
    identity.agent.version !== outcome.agent.version ||
    identity.config_hash !== outcome.config_hash ||
    !sameManifest(identity.agent.manifest, outcome.agent.manifest)
  ) {
    throw new VerifierBindingError(
      BindingFailureCode.identityMismatch,
      `verifier outcome identity does not exactly match trace case ${identity.case_id}`,
    )
  }
}

function extractTraceIdentity(resourceSpan: EvalTrace["resourceSpans"][number]): TraceIdentity {
  const attributes = resourceSpan.resource.attributes
  const manifestJson = requiredStringAttribute(attributes, "eval.agent.manifest")
  const manifestPayload: unknown = JSON.parse(manifestJson)
  return {
    case_id: requiredStringAttribute(attributes, "eval.case_id"),
    run_id: requiredStringAttribute(attributes, "eval.run_id"),
    variant_id: requiredStringAttribute(attributes, "eval.variant_id"),
    split: TraceReportStageSchema.parse(requiredStringAttribute(attributes, "eval.split")),
    agent: {
      version: requiredStringAttribute(attributes, "eval.agent.version"),
      manifest: HarnessManifestSchema.parse(manifestPayload),
    },
    config_hash: requiredStringAttribute(attributes, "eval.config_hash"),
  }
}

function requiredStringAttribute(
  attributes: EvalTrace["resourceSpans"][number]["resource"]["attributes"],
  key: string,
): string {
  const values = attributes.flatMap((attribute) => {
    if (attribute.key === key && "stringValue" in attribute.value) {
      return [attribute.value.stringValue]
    }
    return []
  })
  const value = values[0]
  if (values.length !== 1 || value === undefined) {
    throw new VerifierBindingError(
      BindingFailureCode.traceIdentityInvalid,
      `trace has invalid ${key} identity attribute`,
    )
  }
  return value
}

function sameManifest(left: HarnessManifest, right: HarnessManifest): boolean {
  return (
    left.system_prompt === right.system_prompt &&
    left.tool_descriptions === right.tool_descriptions &&
    left.tool_implementations === right.tool_implementations &&
    left.middleware === right.middleware &&
    left.skills === right.skills &&
    left.subagents === right.subagents &&
    left.memory === right.memory
  )
}
