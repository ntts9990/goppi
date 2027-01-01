import { ApplicationCommandResultSchema } from "../application/command-contracts.js"
import {
  ComparisonViewSchema,
  CurrentLocalRunViewSchema,
} from "../application/command-presentation.js"
import type { ApplicationCommandService } from "../application/orchestration/command-service.js"
import type { ProgressPrinter } from "./progress.js"
import {
  type CommandRecord,
  driveSyntheticExample,
  invokeCli,
  SyntheticExampleError,
  type SyntheticExampleStep,
} from "./synthetic-example.js"
import { TRY_APPROVAL, type TryOptions } from "./try-options.js"
import { printable, type TryOutcome } from "./try-output.js"
import { stepRefusal, TryRefusal } from "./try-refusal.js"

export const TRY_STEP_COUNT = 8

export function tryStepCount(scenario: TryOptions["scenario"]): number {
  return scenario === "policy-better" ? 7 : TRY_STEP_COUNT
}

export type TryStepRun = Readonly<{
  projectRoot: string
  service: ApplicationCommandService
  environment: Readonly<Record<string, string>>
  progress: ProgressPrinter
  commands: CommandRecord[]
  atStepBoundary: () => Promise<void>
}>

export async function runExample(options: TryOptions, run: TryStepRun): Promise<TryOutcome> {
  const { projectRoot, service, environment, progress, commands, atStepBoundary } = run
  const policyMode = options.scenario === "policy-better" ? "self_improvement_gate" : "comparison"
  progress.line(
    `goppi try: synthetic example "${options.scenario}" in ${printable(options.directory)} (${options.backend === "docker" ? "Docker" : "native"}; no model call, no credential)`,
  )
  const example = await driveSyntheticExample({
    scenario: options.scenario,
    backend: options.backend,
    policyMode,
    projectRoot,
    alias: options.alias,
    approval: TRY_APPROVAL,
    requireUnchangedExample: true,
    service,
    environment,
    onStep: async (step) => {
      await atStepBoundary()
      const label = progressLabel(step, options)
      if (label !== undefined) progress.step(label.index, label.text)
    },
    onCommand: (record) => commands.push(record),
  })

  await atStepBoundary()
  progress.step(7, "report")
  const reported = await invokeCli(
    projectRoot,
    ["report", "--run", options.alias, "--json"],
    service,
    environment,
  )
  commands.push({ argv: reported.argv, exitCode: reported.exitCode })
  if (reported.exitCode !== 0) throw new TryRefusal(stepRefusal(reported))
  const report = ApplicationCommandResultSchema.safeParse(reported.payload)
  const view = CurrentLocalRunViewSchema.safeParse(report.data?.data)
  if (!report.success || report.data.status !== "success" || !view.success) {
    throw new SyntheticExampleError(
      "SYNTHETIC_EXAMPLE_OUTPUT_INVALID",
      "`goppi report` exited 0 without a sealed command result that has a readable run view.",
    )
  }

  if (policyMode === "comparison" && view.data.schema === "goppi.local_run_view.v7") {
    await atStepBoundary()
    progress.step(8, "export paired v4 and run eosa check")
    const gated = await invokeCli(
      projectRoot,
      ["gate", "--run", options.alias, "--json"],
      service,
      environment,
    )
    commands.push({ argv: gated.argv, exitCode: gated.exitCode })
    const gateResult = ApplicationCommandResultSchema.safeParse(gated.payload)
    const gateView = ComparisonViewSchema.safeParse(gateResult.data?.data)
    if (!gateResult.success || gateResult.data.status !== "success" || !gateView.success) {
      if (gated.exitCode !== 0 && gateResult.success && gateResult.data.status === "refused") {
        throw new TryRefusal(stepRefusal(gated))
      }
      throw new SyntheticExampleError(
        "SYNTHETIC_EXAMPLE_OUTPUT_INVALID",
        "`goppi gate` did not return a readable comparison view with eosa check status.",
      )
    }
    return {
      approvedEvalset: example.approvedEvalset,
      modelContacted: example.modelContacted,
      report: report.data,
      gate: gateResult.data,
      view: gateView.data,
    }
  }

  return {
    approvedEvalset: example.approvedEvalset,
    modelContacted: example.modelContacted,
    report: report.data,
    view: view.data,
  }
}

function progressLabel(
  step: SyntheticExampleStep,
  options: TryOptions,
): Readonly<{ index: number; text: string }> | undefined {
  switch (step) {
    case "init":
      return { index: 1, text: "init project" }
    case "init_example":
      return { index: 2, text: `generate synthetic example (scenario ${options.scenario})` }
    case "evalset_draft":
      return { index: 3, text: "draft evalset" }
    case "evalset_approve":
      return {
        index: 4,
        text: "approve evalset (filled by goppi try for this generated synthetic fixture; not a human leakage review)",
      }
    case "proposal_import":
      return { index: 5, text: "import proposal and seal local plan" }
    case "cycle":
      return {
        index: 6,
        text: `run cycle (runner up to 72 / verifier up to 72 ${options.backend === "docker" ? "in Docker" : "using native host processes"}; result alias ${options.alias}, completed runs are replayed)`,
      }
    case "approval":
    case "plan_seal":
      return undefined
  }
}
