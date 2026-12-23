import {
  CLAUDE_CODE_NATIVE_VERSIONS,
  CLAUDE_CODE_NEWEST_NATIVE_VERSION,
} from "../../runner/claude-code-native-versions.js"
import {
  type RunnerReport,
  type RunnerStop,
  runnerErrors,
  runnerStopReason,
  stopsRun,
} from "../../runner/runner-report.js"
import type { BaselineDiscoveryResult } from "../baseline-discovery/contracts.js"
import { comparedNothing } from "./run-classification.js"
import type { LocalRunResult } from "./run-store.js"

/** Why a finished and recorded run is not a success, and what the operator can do next. */
export type RunFailure = Readonly<{ failure_code: string; message: string; remediation: string }>

const NEW_CLAUDE_PROFILE =
  "Run goppi config plan profile --agent claude-account again and use its runner in a new plan."

const STOP_FAILURES: Readonly<Record<RunnerStop, Readonly<{ code: string; fix: string }>>> = {
  cli_version_changed: {
    code: "CLAUDE_CLI_VERSION_CHANGED",
    fix: `The executable started another Claude Code. Select an executable that does not update itself. ${NEW_CLAUDE_PROFILE}`,
  },
  authentication_changed: {
    code: "CLAUDE_AUTHENTICATION_CHANGED",
    fix: "Check whether an administrator setting for Claude Code on this computer selects another sign-in.",
  },
  api_key_refused: {
    code: "CLAUDE_API_KEY_REFUSED",
    fix: "Check the key in the Claude Console: it must be active, and it must be allowed to use the model that the plan names. Then put a working key in the same variable.",
  },
  workspace_required: {
    code: "CLAUDE_WORKSPACE_REQUIRED",
    fix: "In the Claude Console, create an API key that is limited to one workspace, and put it in the same variable. Goppi cannot select a workspace for a key of the whole organization.",
  },
  tools_changed: {
    code: "CLAUDE_TOOLS_CHANGED",
    fix: `Install Claude Code ${CLAUDE_CODE_NEWEST_NATIVE_VERSION} or another version that Goppi runs (${CLAUDE_CODE_NATIVE_VERSIONS.join(", ")}). ${NEW_CLAUDE_PROFILE}`,
  },
  model_changed: {
    code: "CLAUDE_MODEL_CHANGED",
    fix: `Name the full model ID that the provider writes in its answers, for example with its date, and not a short name such as haiku. ${NEW_CLAUDE_PROFILE}`,
  },
  output_changed: {
    code: "CLAUDE_OUTPUT_CHANGED",
    fix: `Install Claude Code ${CLAUDE_CODE_NEWEST_NATIVE_VERSION} or another version that Goppi runs (${CLAUDE_CODE_NATIVE_VERSIONS.join(", ")}). ${NEW_CLAUDE_PROFILE}`,
  },
  cli_failed: {
    code: "CLAUDE_CLI_FAILED",
    fix: "Start the selected executable with --version. If that fails, install the same version again in a new folder. If it works, check the free memory and disk space of this computer.",
  },
}

/** What to do about a stop. The name that an answer has tells more than the general advice. */
function stopFix(report: RunnerReport & Readonly<{ stop: RunnerStop }>): string {
  if (report.stop !== "model_changed" || report.answer_model === "redacted")
    return STOP_FAILURES[report.stop].fix
  return report.answer_model === undefined
    ? "Goppi needs the model name in each answer. Check whether an administrator setting or a gateway on the way to the provider changes the answers."
    : `If ${report.answer_model} is the model that you want, write that name in the plan: run goppi config plan profile --agent claude-account again with --model ${report.answer_model}, and use its runner in a new plan. The name does not prove which model answered.`
}

/**
 * Why a run stopped at its search for the provider key, for every runner and backend. The run keeps
 * no result, but its alias is used, and so is the grant of a baseline.
 */
export function keySearchFailure(
  code: string,
  command: string,
): Omit<RunFailure, "failure_code"> | undefined {
  const found = code === "CREDENTIAL_LEAK_DETECTED"
  if (!found && code !== "CREDENTIAL_SCAN_FAILED") return undefined
  const baseline = command === "baseline"
  return {
    message: found
      ? "The output of a case contained the provider key. Goppi stopped the run and did not store that output."
      : "Goppi could not finish the search for the provider key in the output of a case. It stopped the run and did not store that output.",
    remediation: [
      `Do not run the same command again: ${baseline ? "its run alias and its execution grant are used" : "its run alias is used"}, and earlier model calls may have cost money.`,
      found
        ? "Find what printed the key: check the runner executable and every part of the harness that can read environment variables, such as a tool or an extension."
        : "It is not known whether the key was printed. Check what the runner and the harness print: a terminal control sequence without an end can stop the search.",
      "If the key can also be in another place, such as a log of that program, replace it at the provider.",
      baseline
        ? "Then prepare the plan with a new run alias (goppi baseline prepare) and approve a new grant."
        : "Then use a new run alias.",
    ].join(" "),
  }
}

export function baselineRunFailure(result: BaselineDiscoveryResult): RunFailure | undefined {
  return runFailure({
    reports:
      result.schema === "goppi.baseline_discovery_result.v2" ? (result.runner_reports ?? []) : [],
    nothing: result.observed_cases === 0 ? "No case of this run has an outcome" : undefined,
    budget: result.terminal_reason === "budget",
    inspect: `goppi baseline inspect --run ${result.alias} --human`,
    again:
      "This run alias and its execution grant are used, also when no request reached the provider. To run again, prepare the plan with a new run alias (goppi baseline prepare) and approve a new grant.",
  })
}

export function cycleRunFailure(result: LocalRunResult): RunFailure | undefined {
  return runFailure({
    reports: result.observations.map((observation) => observation.runner_report),
    nothing: comparedNothing(result)
      ? "No finished stage of this comparison has a case with an outcome on both sides"
      : undefined,
    budget: result.cycle.stage_artifacts.some(
      (artifact) => artifact.status === "closed" && artifact.stop_receipt.reason === "budget",
    ),
    inspect: `goppi run show --run ${result.reservation.alias} --include-attempts --human`,
    again:
      "This run alias is used, also when no request reached the provider. To run again, use a new run alias.",
  })
}

function runFailure(
  input: Readonly<{
    reports: readonly (RunnerReport | undefined)[]
    /** What is missing when the run measured nothing. */
    nothing: string | undefined
    /** The run reached the limit that the operator approved. */
    budget: boolean
    inspect: string
    again: string
  }>,
): RunFailure | undefined {
  const stop = input.reports.find(stopsRun)
  if (stop !== undefined) {
    return {
      failure_code: STOP_FAILURES[stop.stop].code,
      message: `${runnerStopReason(stop)}. Goppi started no later case.`,
      remediation: `${stopFix(stop)} ${input.again}`,
    }
  }
  if (input.nothing === undefined) return undefined
  const causes = [
    ...runnerErrors(input.reports),
    ...(input.budget ? ["the run stopped at its budget"] : []),
  ]
  const fix = input.budget ? " If the budget was too small, approve a larger budget." : ""
  return {
    failure_code: "RUN_MEASURED_NOTHING",
    message: `${input.nothing}${causes.length === 0 ? "" : ` (${causes.join("; ")})`}.`,
    remediation: `Find the cause in the record: ${input.inspect}.${fix} ${input.again}`,
  }
}
