import { createHash } from "node:crypto"
import { tmpdir } from "node:os"

import { describe, expect, it } from "vitest"

import { sealApplicationCommandResult } from "../../src/application/command-contracts.js"
import { DELEGATION_CONDUCT_EVIDENCE_LIMITATION } from "../../src/application/live-execution/run-view.js"
import { createOfflineAssessmentPublicView } from "../../src/application/offline-assessment/contracts.js"
import { runCli } from "../../src/cli/run.js"

describe("local CLI output", () => {
  it.each([
    [["--help"], "60f877e07163e9a211078688069bdc0e3f14e7ed7696fbd32747156e00a39d3e"],
    [["run", "--help"], "27f1daf6fd18f74ddd97cd4a2e4af45cd3ee0ff598dc07eab707f503a9b653f3"],
    [["evalset", "--help"], "46ca5693ef483208d29d8656393f210ca199f506f4a1931695e2787218cb08ea"],
    [["baseline", "--help"], "933a6fbfef60b022e851b3b36268ef24612954ba827f2fb2a1f8677f059054e1"],
  ] as const)("pins the complete %j help bytes", async (args, sha256) => {
    const output = capture()
    expect(await runCli(args, context(output))).toBe(0)
    expect(createHash("sha256").update(output.stdout).digest("hex")).toBe(sha256)
    expect(output.stderr).toBe("")
  })

  it("shows the baseline grant, cost, and Claude account boundaries", async () => {
    const output = capture()
    expect(await runCli(["baseline", "--help"], context(output))).toBe(0)
    expect(output.stdout).toContain("goppi baseline execute --run <safe-alias> --authorization")
    expect(output.stdout).toContain("goppi config plan profile --agent claude-account")
    expect(output.stdout).toContain("existing Claude Code login")
    expect(output.stdout).toContain("requires a bound grant and a reported-cost budget")
    expect(output.stdout).toContain("Reported cost is not a provider billing cap")
    expect(output.stdout).toContain("new preview calls are refused")
  })

  it("routes run aliases, baseline aliases, and answer assessment IDs in installed help", async () => {
    for (const args of [
      ["--help"],
      ["run", "--help"],
      ["baseline", "--help"],
      ["evalset", "--help"],
    ]) {
      const output = capture()
      expect(await runCli(args, context(output))).toBe(0)
      expect(output.stdout).toContain("Cycle run aliases: goppi run list --human")
      expect(output.stdout).toContain("Baseline discovery aliases: goppi baseline inspect --run")
      expect(output.stdout).toContain("Answer assessment IDs: goppi assessment show")
      expect(output.stdout).toContain(
        "Two answer assessment IDs: goppi evalset compare-assessments",
      )
      if (args[0] === "run") expect(output.stdout).toContain("goppi run statistics-paired")
    }
  })

  it.each([
    ["screened", 0],
    ["confirmed", 0],
    ["indeterminate", 2],
    ["incomplete", 2],
    ["rejected", 3],
  ] as const)(
    "maps %s quality independently from command completion",
    async (classification, expected) => {
      const output = capture()
      const result = runResult(classification)

      const exitCode = await runCli(
        ["gate", "--run", "demo-1", "--human"],
        context(output),
        async () => result,
      )

      expect(exitCode).toBe(expected)
      expect(result.exit_code).toBe(0)
      expect(output.stdout).toContain(
        `${classification} (command completed; quality exit ${expected})`,
      )
      expect(output.stdout).toContain("Pairs: 12; missing:")
      expect(output.stdout).toContain("Limitation:")
      expect(output.stdout).toContain("Next:")
    },
  )

  it("preserves legacy gate exit behavior when no local quality exit is present", async () => {
    const output = capture()
    const result = sealApplicationCommandResult({
      schema: "goppi.command_result.v1",
      command: "gate",
      status: "success",
      code: "COMMAND_COMPLETED",
      exit_code: 0,
      data: { classification: "indeterminate" },
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    })

    expect(await runCli(["gate", "--human"], context(output), async () => result)).toBe(0)
  })

  it("renders declared evaluation criteria in human output", async () => {
    const output = capture()
    const result = runResult("screened", true)

    expect(
      await runCli(["gate", "--run", "demo-1", "--human"], context(output), async () => result),
    ).toBe(0)
    expect(output.stdout).toContain(
      "Primary metric: paired_binary_task_success_rate (candidate minus baseline)",
    )
    expect(output.stdout).toContain(
      "Minimum meaningful improvement: 0.05 (absolute rate difference)",
    )
    expect(output.stdout).toContain("Non-inferiority margin: 0.1 (absolute rate difference)")
    expect(output.stdout).toContain(
      "One-sided alpha: 0.05; method: paired_binary_score_v1 (nominal score interval)",
    )
    expect(output.stdout).toContain(`Policy: sha256:${"b".repeat(64)}`)
  })

  it("renders the Pi delegation-evidence limitation in human output", async () => {
    const output = capture()
    const result = runResult("indeterminate", false, {
      profile: "pi_1_8_0",
      limitations: [DELEGATION_CONDUCT_EVIDENCE_LIMITATION],
    })

    expect(
      await runCli(["gate", "--run", "demo-1", "--human"], context(output), async () => result),
    ).toBe(2)
    expect(output.stdout).toContain(
      "Limitation: Available task outcomes and execution accounting do not establish whether actions stayed within the user's delegated scope",
    )
    expect(output.stdout).toContain("the agent's final report matched performed actions")
    expect(output.stdout).toContain("work made meaningful progress")
  })

  it("does not present an interrupted answer assessment as a completed verification", async () => {
    const output = capture()
    const view = createOfflineAssessmentPublicView({
      schema: "goppi.offline_answer_assessment.v1",
      action: "inspect_assessment",
      assessment_id: "interrupted-1",
      view_state: "activity_unknown",
      terminal_status: null,
      producer_claim: { id: "agent-a", version: "local-1" },
      controls: {
        controls_planned: 2,
        controls_matched: 0,
        controls_mismatched: 0,
        controls_operational: 0,
        controls_unstarted: 2,
      },
      counts: {
        count_scope: "authenticated_prefix",
        cases_planned: 1,
        submissions_provided: 1,
        cases_not_provided: 0,
        binary_true: 0,
        binary_false: 0,
        unknown: 0,
        indeterminate: 0,
        operational_failure: 0,
        not_started: 0,
      },
      cases: [],
      submission_source: "operator_submitted",
      producer_execution_authenticated: false,
      runner_started_by_goppi: false,
      goppi_model_or_provider_port_called: false,
      credential_resolver_called: false,
      grant_consumed: false,
      runtime_performance_measured: false,
      provider_cost_measured: false,
      paired_effect_available: false,
      confirmation_case_access: false,
      control_expectations_authenticated: false,
      verifier_external_network_or_model_contact: "not_observed",
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
      next_command: null,
      next_action: "investigate_unresolved_activity",
    })
    const result = sealApplicationCommandResult({
      schema: "goppi.command_result.v1",
      command: "assessment",
      status: "success",
      code: "COMMAND_COMPLETED",
      exit_code: 0,
      data: {
        schema: "goppi.offline_answer_assessment_command.v1",
        invocation: {
          mode: "read_only_inspection",
          verifier_process_starts: {
            observed: 0,
            observed_not_started: 0,
            unresolved: 0,
            completeness: "complete",
          },
        },
        assessment: view,
      },
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    })

    expect(
      await runCli(
        ["assessment", "show", "--assessment", "interrupted-1", "--human"],
        context(output),
        async () => result,
      ),
    ).toBe(0)
    expect(output.stdout).toContain("This invocation inspected stored assessment evidence")
    expect(output.stdout).toContain("activity_unknown")
    expect(output.stdout).toContain("authenticated stored prefix")
    expect(output.stdout).toContain("cannot establish which submitted answers were verified")
    expect(output.stdout).toContain("Next: Stop automated judgment, preserve the stored prefix")
    expect(output.stdout).not.toContain("Next: goppi evalset inspect-assessment")
    expect(output.stdout).not.toContain("locally evaluated submitted answers")
  })
})

function runResult(
  classification: "screened" | "confirmed" | "indeterminate" | "incomplete" | "rejected",
  declared = false,
  options: Readonly<{
    profile?: "synthetic_conformance" | "pi_1_8_0"
    limitations?: readonly string[]
  }> = {},
) {
  const quality =
    classification === "screened" || classification === "confirmed"
      ? 0
      : classification === "rejected"
        ? 3
        : 2
  return sealApplicationCommandResult({
    schema: "goppi.command_result.v1",
    command: "gate",
    status: "success",
    code: "COMMAND_COMPLETED",
    exit_code: 0,
    data: {
      schema: declared ? "goppi.local_run_view.v3" : "goppi.local_run_view.v1",
      action: "gate",
      run_id: `sha256:${"a".repeat(64)}`,
      run_alias: "demo-1",
      command_completed: true,
      classification,
      quality_exit_code: quality,
      profile: options.profile ?? "synthetic_conformance",
      observed_change:
        classification === "incomplete"
          ? "incomplete"
          : classification === "rejected"
            ? "worse"
            : classification === "indeterminate"
              ? "unchanged"
              : "better",
      accounting: {
        paired: 12,
        missing: classification === "incomplete" ? 1 : 0,
        effects: classification === "indeterminate" ? [] : [{ estimate: 1 }],
        cost: { status: "not_measured" },
        duration: { status: "measured", milliseconds: 1200 },
      },
      ...(declared
        ? {
            criteria: {
              primary_metric: "paired_binary_task_success_rate",
              minimum_meaningful_improvement: 0.05,
              non_inferiority_margin: 0.1,
              alpha: 0.05,
              method: "paired_binary_score_v1",
              measurement_policy_digest: `sha256:${"b".repeat(64)}`,
            },
          }
        : {}),
      limitations: options.limitations ?? ["Synthetic conformance only; no model efficacy claim."],
      next_action: "Review the sealed evidence.",
    },
    human_review: "required",
    merge_authorized: false,
    revert_authorized: false,
  })
}

type Capture = { stdout: string; stderr: string }

function capture(): Capture {
  return { stdout: "", stderr: "" }
}

function context(output: Capture) {
  return {
    cwd: tmpdir(),
    env: {},
    platform: process.platform,
    nodeVersion: process.versions.node,
    stdout: (text: string) => {
      output.stdout += text
    },
    stderr: (text: string) => {
      output.stderr += text
    },
  }
}
