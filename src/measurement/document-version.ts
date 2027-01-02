// Implements the Goppi "Versions" rules from `COMPARISON_QUESTION_V1.md` (ntts9990/eosa `73fac177`).
// Removed versions are refused before schema parsing with `VERSION_NOT_READ` and explicit advice
// rather than being read silently under newer rules.

export const COMPARISON_POLICY_SCHEMA_V2 = "goppi.measurement_policy.v2" as const
export const COMPARISON_POLICY_SCHEMA_V3 = "goppi.measurement_policy.v3" as const

export type GoppiVersionAction = "read" | "lock" | "start" | "continue" | "show"

export type GoppiDocumentVersionCheck = Readonly<{
  version: unknown
  action: GoppiVersionAction
  stated_for_the_gate?: boolean | undefined
  lock_stated_for_the_gate?: boolean | undefined
}>

export type GoppiVersionRefusalCode = "VERSION_NOT_READ" | "VERSION_ONLY_FOR_THE_GATE"

export type GoppiDocumentVersionResult =
  | Readonly<{ kind: "allowed"; version: string }>
  | Readonly<{
      kind: "refused"
      code: GoppiVersionRefusalCode
      message: string
      remediation: string
    }>

const READ_WITH_006_AND_NEW_POLICY =
  "Read the run with goppi 0.0.6. For a new test, write the new policy."
const READ_WITH_006_AND_NEW_PLAN =
  "Read the run with goppi 0.0.6. For a new test, write a new plan."
const READ_WITH_006 = "Read the run with goppi 0.0.6."
const MAKE_VIEW_AGAIN = "Make the view again from the run."

const REMOVED_GOPPI_VERSIONS: Readonly<Record<string, string>> = {
  "goppi.measurement_policy.v1": READ_WITH_006_AND_NEW_POLICY,
  "goppi.local_docker_cycle_plan.v1": READ_WITH_006_AND_NEW_POLICY,
  "goppi.local_docker_cycle_plan.v2": READ_WITH_006_AND_NEW_POLICY,
  "goppi.local_docker_cycle_plan.v3": READ_WITH_006_AND_NEW_PLAN,
  "goppi.local_docker_cycle_plan.v4": READ_WITH_006_AND_NEW_PLAN,
  "goppi.local_docker_cycle_plan_authoring.v1": READ_WITH_006_AND_NEW_POLICY,
  "goppi.local_docker_cycle_plan_authoring.v2": READ_WITH_006_AND_NEW_POLICY,
  "goppi.local_docker_cycle_plan_authoring.v3": READ_WITH_006_AND_NEW_PLAN,
  "goppi.local_docker_cycle_plan_authoring.v4": READ_WITH_006_AND_NEW_PLAN,
  "goppi.local_native_cycle_plan.v1": READ_WITH_006_AND_NEW_PLAN,
  "goppi.local_native_cycle_plan_authoring.v1": READ_WITH_006_AND_NEW_PLAN,
  "goppi.local_run_result.v1": READ_WITH_006,
  "goppi.local_run_result.v2": READ_WITH_006,
  "goppi.local_run_result.v3": READ_WITH_006,
  "goppi.local_run_view.v1": MAKE_VIEW_AGAIN,
  "goppi.local_run_view.v2": MAKE_VIEW_AGAIN,
  "goppi.local_run_view.v3": MAKE_VIEW_AGAIN,
  "goppi.local_run_view.v4": MAKE_VIEW_AGAIN,
  "goppi.local_run_view.v5": MAKE_VIEW_AGAIN,
}

const UNRESTRICTED_GOPPI_VERSIONS = new Set<string>([
  "goppi.external_paired_plan.v1",
  "goppi.external_paired_plan.v2",
  "goppi.external_paired_submission.v1",
  "goppi.external_paired_submission.v2",
  "goppi.local_docker_cycle_plan.v5",
  "goppi.local_docker_cycle_plan_authoring.v5",
  "goppi.local_native_cycle_plan.v2",
  "goppi.local_native_cycle_plan_authoring.v2",
  "goppi.local_run_result.v4",
  "goppi.local_run_view.v6",
  "goppi.local_run_view.v7",
  COMPARISON_POLICY_SCHEMA_V3,
])

const V2_LOCK_GATE_ADVICE =
  "`goppi.measurement_policy.v2` is only for the gate of an agent that improves itself. " +
  "Pass `--for-self-improvement-gate` for that gate, or write `goppi.measurement_policy.v3` with " +
  "`one_means`, `question`, `improvement_threshold`, and `margin` for `non_regression`."

export const V2_CONTINUE_UNSTATED_LOCK_ADVICE =
  "This unfinished test uses `goppi.measurement_policy.v2` without a lock record stating that it " +
  "is for the self-improvement gate. Finish it with the version that started it, or start a new test."

const UNKNOWN_VERSION_REMEDIATION =
  "Use a document version that this goppi reads, or read an older run with the goppi version that created it."

export function assertGateStatement(
  action: "lock" | "start" | "continue",
  stated?: boolean,
  locked?: boolean,
) {
  const checked = checkGoppiDocumentVersion({
    version: COMPARISON_POLICY_SCHEMA_V2,
    action,
    stated_for_the_gate: stated,
    lock_stated_for_the_gate: locked,
  })
  if (checked.kind === "refused")
    throw new DocumentVersionError(
      checked.code,
      COMPARISON_POLICY_SCHEMA_V2,
      checked.message,
      checked.remediation,
    )
}

export class DocumentVersionError extends Error {
  readonly code: GoppiVersionRefusalCode
  readonly version: string
  readonly remediation: string

  constructor(
    code: GoppiVersionRefusalCode,
    version: string,
    message: string,
    remediation: string,
  ) {
    super(message)
    this.name = "DocumentVersionError"
    this.code = code
    this.version = version
    this.remediation = remediation
  }
}

/**
 * Check a Goppi document version before all other conditions (`COMPARISON_QUESTION_V1.md#versions`).
 * Never reads a removed version under new rules or guesses a missing version.
 */
export function checkGoppiDocumentVersion(
  input: GoppiDocumentVersionCheck,
): GoppiDocumentVersionResult {
  const { version, action, stated_for_the_gate, lock_stated_for_the_gate } = input
  if (typeof version !== "string" || version.length === 0) {
    return {
      kind: "refused",
      code: "VERSION_NOT_READ",
      message: "The document has no version that goppi reads.",
      remediation: UNKNOWN_VERSION_REMEDIATION,
    }
  }
  const removedAdvice = Object.hasOwn(REMOVED_GOPPI_VERSIONS, version)
    ? REMOVED_GOPPI_VERSIONS[version]
    : undefined
  if (removedAdvice !== undefined) {
    return {
      kind: "refused",
      code: "VERSION_NOT_READ",
      message: `This document version is not read: ${version}. ${removedAdvice}`,
      remediation: removedAdvice,
    }
  }
  if (version === COMPARISON_POLICY_SCHEMA_V2) {
    if (action === "show" || action === "read") return { kind: "allowed", version }
    if (action === "lock") {
      return stated_for_the_gate === true
        ? { kind: "allowed", version }
        : {
            kind: "refused",
            code: "VERSION_ONLY_FOR_THE_GATE",
            message: V2_LOCK_GATE_ADVICE,
            remediation: V2_LOCK_GATE_ADVICE,
          }
    }
    if (lock_stated_for_the_gate !== true) {
      return {
        kind: "refused",
        code: "VERSION_ONLY_FOR_THE_GATE",
        message: V2_CONTINUE_UNSTATED_LOCK_ADVICE,
        remediation: V2_CONTINUE_UNSTATED_LOCK_ADVICE,
      }
    }
    return stated_for_the_gate === true
      ? { kind: "allowed", version }
      : {
          kind: "refused",
          code: "VERSION_ONLY_FOR_THE_GATE",
          message: V2_LOCK_GATE_ADVICE,
          remediation: V2_LOCK_GATE_ADVICE,
        }
  }
  if (UNRESTRICTED_GOPPI_VERSIONS.has(version)) return { kind: "allowed", version }
  return {
    kind: "refused",
    code: "VERSION_NOT_READ",
    message: `This document version is not read: ${version}.`,
    remediation: UNKNOWN_VERSION_REMEDIATION,
  }
}

/**
 * Checks the `schema` field of a JSON document when it names a removed version, throwing
 * `DocumentVersionError` with `VERSION_NOT_READ` before schema validation runs. Non-objects and
 * documents without a removed `schema` string fall through to the caller's normal schema parser.
 */
export function assertNotRemovedGoppiDocumentVersion(document: unknown): void {
  const version = readRemovedDocumentVersion(document)
  if (version === undefined) return
  const checked = checkGoppiDocumentVersion({ version, action: "read" })
  if (checked.kind === "refused") {
    throw new DocumentVersionError(checked.code, version, checked.message, checked.remediation)
  }
}

/**
 * Checks both the document's own `schema` and any embedded own `measurement_policy.schema` for
 * removed document versions, throwing `DocumentVersionError` with `VERSION_NOT_READ` before schema
 * validation runs.
 */
export function assertNotRemovedGoppiDocumentWithPolicy(document: unknown): void {
  assertNotRemovedGoppiDocumentVersion(document)
  if (
    typeof document === "object" &&
    document !== null &&
    !Array.isArray(document) &&
    Object.hasOwn(document, "measurement_policy")
  ) {
    assertNotRemovedGoppiDocumentVersion(
      (document as Readonly<Record<string, unknown>>)["measurement_policy"],
    )
  }
}

/** Returns the removed schema string of `document` when present as an own property, or `undefined`. */
export function readRemovedDocumentVersion(document: unknown): string | undefined {
  if (typeof document !== "object" || document === null || Array.isArray(document)) return undefined
  if (!Object.hasOwn(document, "schema")) return undefined
  const schema = (document as Readonly<Record<string, unknown>>)["schema"]
  if (typeof schema !== "string") return undefined
  return Object.hasOwn(REMOVED_GOPPI_VERSIONS, schema) ? schema : undefined
}
