const NO_MODEL_CALL = "Goppi called no model for this command."

const REMEDIATIONS = {
  execution:
    "This run was started with another Goppi version or with other inputs, so Goppi cannot continue it. Run goppi run state --run <alias> --human to see earlier model calls of this run. Then start again with a new run alias.",
  plan: "This run was started with another plan, so Goppi cannot continue it with this one. To continue that run, use the plan that goppi run show --run <alias> --human prints. To evaluate this plan, start again with a new run alias.",
} as const

/**
 * The run alias is reserved for a run with another identity. `plan`: the reservation names another
 * plan. `execution`: the plan is the same, but the Goppi version or an input changed what would run.
 * Every caller throws it before it resolves a credential or starts an attempt.
 */
export class LocalRunIdentityConflictError extends Error {
  readonly code = "LOCAL_RUN_IDENTITY_CONFLICT"
  readonly context: Readonly<{ remediation: string }>

  constructor(differs: keyof typeof REMEDIATIONS, options: ErrorOptions = {}) {
    super("LOCAL_RUN_IDENTITY_CONFLICT", options)
    this.name = "LocalRunIdentityConflictError"
    this.context = Object.freeze({ remediation: `${REMEDIATIONS[differs]} ${NO_MODEL_CALL}` })
  }
}
