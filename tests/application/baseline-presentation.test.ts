import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import {
  BaselinePreparationOutputSchema,
  createBaselineExecuteOutput,
  createBaselinePrepareOutput,
} from "../../src/application/baseline-discovery/command-output.js"
import { sealBaselineResult } from "../../src/application/baseline-discovery/contracts.js"
import { BaselineDiscoveryError } from "../../src/application/baseline-discovery/errors.js"
import {
  BaselineNextDiscoverySchema,
  projectBaselineNextDiscovery,
  safeBaselineNextDiscovery,
} from "../../src/application/baseline-discovery/next-discovery.js"
import { renderBaselineDiscovery } from "../../src/application/baseline-discovery/presentation.js"
import * as baselineService from "../../src/application/baseline-discovery/service.js"
import { sealApplicationCommandResult } from "../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../src/application/command-presentation.js"
import { createLocalCommandPort } from "../../src/application/live-execution/command.js"
import { LocalCredentialError } from "../../src/application/live-execution/credentials.js"
import { createNativeAaFixture } from "./local-aa/native-fixtures.js"

const digest = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`
const key = new Uint8Array(32).fill(9)
let fixture: Awaited<ReturnType<typeof createNativeAaFixture>>
let prepared: unknown
const port = createLocalCommandPort({})
function request(args: string[]) {
  return {
    schema: "goppi.command_request.v1" as const,
    command: "baseline" as const,
    args,
    format: "human" as const,
    host: { kind: "cli" as const, trusted: true, has_ui: false },
    system: {
      cwd: fixture.root,
      env: {},
      node_version: process.version,
      platform: process.platform,
    },
  }
}
beforeAll(async () => {
  fixture = await createNativeAaFixture()
  const plan = {
    schema: "goppi.baseline_discovery_plan_authoring.v1",
    plan_id: "human-baseline",
    approved_draft: fixture.authored.draft.content_digest,
    backend: "native",
    runner: fixture.plan.runner,
    verifier: fixture.plan.verifier,
    resources: fixture.plan.resources,
    rollout_budget: {
      max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
      max_reported_cost_usd: 0.25,
      reported_cost_is_not_provider_billing_cap: true,
    },
    retention_profile: "verdict_only",
  }
  await mkdir(join(fixture.root, ".goppi/authoring"), { recursive: true, mode: 0o700 })
  await writeFile(join(fixture.root, ".goppi/authoring/human.json"), JSON.stringify(plan), {
    mode: 0o600,
  })
  const outcome = await port(
    request(["prepare", "--spec", ".goppi/authoring/human.json", "--run", "human-baseline"]),
  )
  expect(outcome.status).toBe("success")
  prepared = outcome.data
})
afterAll(async () => {
  if (fixture !== undefined) await rm(fixture.root, { recursive: true, force: true })
})
afterEach(() => vi.restoreAllMocks())

function render(data: unknown) {
  return renderApplicationCommand(
    sealApplicationCommandResult({
      schema: "goppi.command_result.v1",
      command: "baseline",
      status: "success",
      code: "COMMAND_COMPLETED",
      exit_code: 0,
      data,
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    }),
  )
}
function result(
  version: 1 | 2 = 1,
  counts = { passed: 1, failed: 1, missing: 1 },
  lowerBound = true,
  attemptCounts: Readonly<Record<string, unknown>> = {},
) {
  const observed = counts.passed + counts.failed,
    planned = observed + counts.missing
  return sealBaselineResult(
    {
      schema:
        version === 1 ? "goppi.baseline_discovery_result.v1" : "goppi.baseline_discovery_result.v2",
      alias: "first-baseline",
      run_id: digest(1),
      plan_digest: digest(2),
      preparation_digest: digest(3),
      grant_consumption_digest: digest(4),
      status: counts.missing ? "partial" : "complete",
      terminal_reason: counts.missing ? "budget" : "completed",
      planned_cases: planned,
      observed_cases: observed,
      observed_true: counts.passed,
      observed_false: counts.failed,
      missing: counts.missing,
      fresh_runner_attempts_started: observed,
      cost_is_lower_bound: lowerBound,
      ...(version === 1
        ? { pi_reported_cost_usd: 0 }
        : {
            runner_profile: "claude_code_2_1_283_preview",
            support_scope: "preview_protocol",
            runner_reported_cost_usd: 0.012,
            provider_authentication_verified: false,
            provider_billing_verified: false,
            ...attemptCounts,
          }),
      observation_refs: Array.from({ length: observed }, (_, i) => ({
        observation_id: digest(10 + i),
        manifest_digest: digest(20 + i),
      })),
      baseline_evidence: {
        private_answer: "DO_NOT_PRINT_PRIVATE_ANSWER",
        prompt: "DO_NOT_PRINT_PROMPT",
      },
      confirmation_case_access: false,
      paired_effect_available: false,
    },
    key,
  )
}
function view(
  state: "prepared" | "dispatch_recorded_activity_unknown" | "complete" | "partial",
  stored?: ReturnType<typeof result>,
) {
  return {
    schema: "goppi.baseline_discovery_view.v1",
    alias: "first-baseline",
    run_id: digest(1),
    state,
    model_contacted_by_inspection: false,
    fresh_attempts_started_by_inspection: 0,
    resume_possible: false,
    confirmation_case_access: false,
    paired_effect_available: false,
    ...(stored === undefined ? {} : { result: stored }),
  } as const
}

describe("the cut answers and the provider errors of a stored baseline result", () => {
  const NO_CUT = {
    stopped_before_answer: 0,
    output_limit: 0,
    before_output_limit: 0,
    limit_unknown: 0,
    other_cut_responses: 0,
  }
  const refusal = { kind: "request_rejected", status_code: 400 }

  it("accepts counts that fit the plan and the attempts", () => {
    const counts = {
      cut_answers: { ...NO_CUT, checked: 1, not_checked: 2, output_limit: 1 },
      provider_errors: [{ ...refusal, attempts: 2 }],
    }
    expect(result(2, undefined, true, counts)).toMatchObject(counts)
    expect(result(2)).not.toHaveProperty("cut_answers")
    expect(result(2)).not.toHaveProperty("provider_errors")
  })

  it.each([
    [{ cut_answers: { ...NO_CUT, checked: 1, not_checked: 1 } }],
    [{ cut_answers: { ...NO_CUT, checked: 1, not_checked: 2, stopped_before_answer: 1 } }],
    [{ provider_errors: [{ ...refusal, attempts: 3 }] }],
  ])("refuses counts that the plan or the attempts cannot have: %j", (counts) => {
    expect(() => result(2, undefined, true, counts)).toThrow()
  })
})

describe("first baseline human outcomes", () => {
  it("renders a real prepared binding and an explicitly unapproved usable grant template", () => {
    const before = JSON.stringify(prepared)
    const text = render(prepared)
    const data = prepared as {
      preparation: { input_binding_digest: string }
      authorization_template: unknown
      next_command: string
    }
    expect(text).toContain("Baseline prepared: human-baseline")
    expect(text).toContain(data.preparation.input_binding_digest)
    expect(text).toContain(JSON.stringify(data.authorization_template, null, 2))
    expect(text).toContain("execution grant: not created")
    expect(text).toContain("reported-cost stopping threshold $0.25")
    expect(prepared).toMatchObject({
      plan_execution_limits: { max_reported_cost_usd: 0.25 },
      authorization_template: { max_reported_cost_usd: "<number-at-or-below-plan-limit>" },
    })
    expect(text).toContain("Model calls from preparation: 0")
    expect(data.next_command).toBe(
      "Create and review a private verifier-control worksheet, then run goppi baseline check-verifier --run human-baseline --spec '<private-controls.json>'",
    )
    expect(text).toContain(`Next: ${data.next_command}`)
    expect(data.next_command).not.toContain("baseline execute")
    expect(text).not.toContain("baseline execute")
    expect(text).not.toContain(fixture.root)
    expect(JSON.stringify(prepared)).toBe(before)
  })
  it("names the explore cases that allow more time than the plan", async () => {
    const spec = ".goppi/authoring/short.json"
    const plan = JSON.parse(
      await readFile(join(fixture.root, ".goppi/authoring/human.json"), "utf8"),
    )
    plan.resources.workload_timeout_ms = 1
    await writeFile(join(fixture.root, spec), JSON.stringify(plan), { mode: 0o600 })
    const { data } = await port(request(["prepare", "--spec", spec, "--run", "short-plan"]))
    const cases = fixture.approved.partition.explore_case_ids.length
    const longest = Math.max(
      ...fixture.approved.evalset.cases.map((item) => item.budget.timeout_ms),
    )
    expect(data).toMatchObject({
      shorter_plan_time_limit: { workload_timeout_ms: 1, cases, max_case_timeout_ms: longest },
    })
    expect(render(data)).toContain(
      `Time limit: the plan stops each attempt after 1 ms (resources.workload_timeout_ms), but a longer limit is set in ${cases} of ${cases} explore cases, up to ${longest} ms (timeout_ms).`,
    )
    const { preparation } = BaselinePreparationOutputSchema.parse(data)
    expect(createBaselinePrepareOutput(preparation, plan, [1, 2, 3])).toMatchObject({
      shorter_plan_time_limit: { cases: 2, max_case_timeout_ms: 3 },
    })
  })
  it("keeps exact prepare, execute, and inspect command data with one human result body", async () => {
    const preparation = (prepared as { preparation: { input_binding_digest: string } }).preparation
    const expectedPrepared = {
      schema: "goppi.local_command_output.v1",
      action: "baseline_prepare",
      preparation,
      plan_execution_limits: {
        max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
        max_reported_cost_usd: 0.25,
        reported_cost_is_not_provider_billing_cap: true,
      },
      authorization_template: {
        schema: "goppi.baseline_execution_grant.v1",
        authorization_id: "<unique-authorization-id>",
        run_alias: "human-baseline",
        input_binding_digest: preparation.input_binding_digest,
        authorized_by: "<reviewer-id>",
        authorized_at: "<ISO-8601>",
        expires_at: "<ISO-8601>",
        max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
        max_reported_cost_usd: "<number-at-or-below-plan-limit>",
        reported_cost_is_not_provider_billing_cap: true,
      },
      model_contacted: false,
      authorization_created: false,
      next_command:
        "Create and review a private verifier-control worksheet, then run goppi baseline check-verifier --run human-baseline --spec '<private-controls.json>'",
    }
    expect(prepared).toEqual(expectedPrepared)
    expect(JSON.stringify(prepared)).toBe(JSON.stringify(expectedPrepared))

    const stored = result(1, { passed: 0, failed: 2, missing: 0 }, false)
    const next = safeBaselineNextDiscovery(stored)
    const inspectedView = {
      ...view("complete", stored),
      plan_digest: stored.plan_digest,
      preparation_digest: stored.preparation_digest,
      grant_consumption_digest: stored.grant_consumption_digest,
    }
    const execute = vi
      .spyOn(baselineService, "executeBaselineDiscovery")
      .mockResolvedValueOnce(stored)
    const inspect = vi
      .spyOn(baselineService, "inspectBaselineDiscovery")
      .mockResolvedValueOnce(inspectedView)
    const resolveCredential = vi.fn(async () => ({ EXAMPLE_PROVIDER_API_KEY: "MUST_NOT_BE_READ" }))
    const command = createLocalCommandPort({ resolveCredential })
    const executed = await command(
      request([
        "execute",
        "--run",
        "first-baseline",
        "--authorization",
        ".goppi/authoring/human.json",
      ]),
    )
    const inspected = await command(request(["inspect", "--run", "first-baseline"]))
    const expectedExecuted = {
      schema: "goppi.local_command_output.v1",
      action: "baseline_execute",
      result: stored,
      // The plan of this result cannot be read, and the record does not name the source of its 0.
      runner_reading: {
        schema: "goppi.baseline_runner_reading.v1",
        cost_status: "unknown",
        cost_usd: null,
        cost_source: null,
        provider_billing_verified: false,
        thinking_level_sent: null,
      },
      // This result has no counts, so all its planned answers are not checked.
      cut_answers: {
        checked: 0,
        not_checked: 2,
        stopped_before_answer: 0,
        output_limit: 0,
        before_output_limit: 0,
        limit_unknown: 0,
        other_cut_responses: 0,
      },
      private_data_access: "possible",
      next_discovery: next,
    }
    const expectedInspected = {
      ...inspectedView,
      private_data_access: "possible",
      next_discovery: next,
    }
    expect(executed.data).toEqual(expectedExecuted)
    expect(inspected.data).toEqual(expectedInspected)
    expect(JSON.stringify(executed.data)).toBe(JSON.stringify(expectedExecuted))
    expect(JSON.stringify(inspected.data)).toBe(JSON.stringify(expectedInspected))
    expect(render(inspected.data)).toBe(
      `${render(executed.data)}New attempts started by this inspection: 0.\n`,
    )
    expect(execute).toHaveBeenCalledTimes(1)
    expect(inspect).toHaveBeenCalledTimes(1)
    expect(resolveCredential).not.toHaveBeenCalled()
  })
  it.each([1, 2] as const)(
    "distinguishes failed and missing cases and unknown cost in result v%s",
    (version) => {
      const data = {
        schema: "goppi.local_command_output.v1",
        action: "baseline_execute",
        result: result(version),
      }
      const before = JSON.stringify(data)
      const text = render(data)
      expect(text).toContain("Baseline partial: first-baseline")
      expect(text).toContain("3 planned; 2 observed; 1 passed; 1 failed; 1 missing")
      expect(text).toContain(
        version === 1
          ? "Reported cost: unknown. Goppi does not count an unknown cost as 0."
          : "total unknown; recorded lower bound $0.012",
      )
      expect(text).toContain("stored total, not a count of new calls from this command")
      expect(text).toContain("candidate improvement and held-out confirmation are not measured")
      expect(text).toContain("goppi run export-baseline --run first-baseline --output")
      expect(text).not.toContain("--format")
      expect(text).not.toContain("goppi propose draft")
      expect(text).not.toContain("goppi.proposal_import_spec.v2")
      expect(text).not.toContain(digest(10))
      expect(text).not.toContain("DO_NOT_PRINT")
      expect(JSON.stringify(data)).toBe(before)
    },
  )
  it("complete means observations available, not that all cases passed or improvement was proven", () => {
    const text = render({
      schema: "goppi.local_command_output.v1",
      action: "baseline_execute",
      result: result(1, { passed: 0, failed: 3, missing: 0 }, false),
    })
    expect(text).toContain("Baseline complete")
    expect(text).toContain("0 passed; 3 failed; 0 missing")
    expect(text).toContain("aggregate failures can include endpoint failures")
    expect(text).toContain("Goppi does not count an unknown cost as 0")
    expect(text).not.toContain("All cases passed")
  })
  it("shows a stored cost of 0 without a plan and without a source as unknown", () => {
    const complete = { passed: 1, failed: 1, missing: 0 }
    const older = result(1, complete, false)
    expect(older).toMatchObject({ pi_reported_cost_usd: 0, cost_is_lower_bound: false })
    const executed = createBaselineExecuteOutput(older, undefined)
    expect(executed.runner_reading).toMatchObject({ cost_status: "unknown", cost_usd: null })
    const { runner_reading: _reading, ...withoutReading } = executed
    for (const shown of [executed, withoutReading, view("complete", older)]) {
      expect(render(shown)).toContain("Reported cost: unknown.")
      expect(render(shown)).not.toContain("$0")
    }
    // A cost above 0, and a 0 that names its source, are what the record says.
    expect(render(view("complete", result(2, complete, false)))).toContain(
      "Reported cost estimate: $0.012;",
    )
    const free = result(2, complete, false, {
      runner_profile: "pi_1_8_0",
      support_scope: "existing_pi",
      runner_reported_cost_usd: 0,
      cost_source: "user_declared_token_prices",
    })
    expect(render(view("complete", free))).toContain("Reported cost estimate: $0;")
    // Nothing ran, so nothing was charged.
    const nothingRan = result(1, { passed: 0, failed: 0, missing: 2 }, false)
    expect(render(view("partial", nothingRan))).toContain("Reported cost estimate: $0;")
  })

  it("does not infer proposal eligibility from aggregate observed failures", () => {
    const text = render({
      schema: "goppi.local_command_output.v1",
      action: "baseline_execute",
      result: result(1, { passed: 0, failed: 3, missing: 0 }, false),
    })
    expect(text).toContain("0 passed; 3 failed; 0 missing")
    expect(text).not.toContain("Create a private unfinished proposal template")
    expect(text).not.toContain("goppi propose draft")
  })
  it("renders one diagnostic action from the same typed JSON state", () => {
    const stored = result(1, { passed: 0, failed: 3, missing: 0 }, false)
    const next = safeBaselineNextDiscovery(stored)
    if (next.state !== "check_recorded_failure") throw new Error("expected diagnostic action")
    expect(next).toEqual({
      schema: "goppi.baseline_next_discovery.v1",
      run_alias: stored.alias,
      source_result_digest: stored.content_digest,
      eligibility: "not_checked",
      state: "check_recorded_failure",
      next_command: "goppi propose draft --run 'first-baseline' --human",
    })
    const data = {
      schema: "goppi.local_command_output.v1",
      action: "baseline_execute",
      result: stored,
      next_discovery: next,
    }
    const text = render(data)
    expect(text).toContain(`Next: ${next.next_command}`)
    expect(text).toContain("may find none, require a case choice")
    expect(text).toContain("proposal eligibility not checked")
    expect(text).not.toContain("Create a private unfinished proposal template")
    expect(JSON.stringify(data)).not.toContain("PRIVATE_ERROR_CANARY")
  })
  it("prioritizes missingness, reviews all-pass coverage and quotes a safe alias", () => {
    expect(safeBaselineNextDiscovery(result())).toMatchObject({ state: "review_missingness" })
    expect(
      safeBaselineNextDiscovery(result(2, { passed: 3, failed: 0, missing: 0 }, false)),
    ).toMatchObject({ state: "review_coverage" })
    const punctuated = projectBaselineNextDiscovery({
      ...result(1, { passed: 0, failed: 1, missing: 0 }, false),
      alias: "edge.alias-1_2",
    })
    expect(punctuated).toMatchObject({
      run_alias: "edge.alias-1_2",
      next_command: "goppi propose draft --run 'edge.alias-1_2' --human",
    })
  })
  it("keeps forged semantic states and private projection errors out of human advice", () => {
    const allPass = result(1, { passed: 3, failed: 0, missing: 0 }, false)
    const forged = {
      ...safeBaselineNextDiscovery(allPass),
      state: "check_recorded_failure",
      next_command: "goppi propose draft --run 'first-baseline' --human",
    }
    expect(
      render({
        schema: "goppi.local_command_output.v1",
        action: "baseline_execute",
        result: allPass,
        next_discovery: forged,
      }),
    ).not.toContain("goppi propose draft")

    const failed = result(1, { passed: 0, failed: 2, missing: 0 }, false)
    const { next_command: _command, ...withoutCommand } = safeBaselineNextDiscovery(
      failed,
    ) as Extract<ReturnType<typeof safeBaselineNextDiscovery>, { state: "check_recorded_failure" }>
    const wrongState = { ...withoutCommand, state: "review_coverage" }
    expect(
      render({
        schema: "goppi.local_command_output.v1",
        action: "baseline_execute",
        result: failed,
        next_discovery: wrongState,
      }),
    ).not.toContain("goppi propose draft")
    const wrongCommand = {
      ...safeBaselineNextDiscovery(failed),
      next_command: "goppi propose draft --run other --human",
    }
    expect(
      render({
        schema: "goppi.local_command_output.v1",
        action: "baseline_execute",
        result: failed,
        next_discovery: wrongCommand,
      }),
    ).not.toContain("goppi propose draft --run other")
    for (const mismatched of [
      { ...safeBaselineNextDiscovery(failed), run_alias: "other-run" },
      { ...safeBaselineNextDiscovery(failed), source_result_digest: digest(99) },
    ])
      expect(
        render({
          schema: "goppi.local_command_output.v1",
          action: "baseline_execute",
          result: failed,
          next_discovery: mismatched,
        }),
      ).not.toContain("goppi propose draft")

    const broken = Object.defineProperty({ ...failed }, "status", {
      get() {
        throw new Error("PRIVATE_ERROR_CANARY")
      },
    }) as ReturnType<typeof result>
    const unavailable = safeBaselineNextDiscovery(broken)
    expect(unavailable).toMatchObject({ state: "unavailable", eligibility: "not_checked" })
    expect(JSON.stringify(unavailable)).not.toContain("PRIVATE_ERROR_CANARY")
    const text = render({
      schema: "goppi.local_command_output.v1",
      action: "baseline_execute",
      result: failed,
      next_discovery: unavailable,
    })
    expect(text).toContain("stored baseline result remains available")
    expect(text).not.toContain("PRIVATE_ERROR_CANARY")
    expect(text).not.toContain("goppi propose draft")
  })
  it("does not turn zero observed outcomes into zero failures measured", () => {
    const text = render(view("partial", result(1, { passed: 0, failed: 0, missing: 3 })))
    expect(text).toContain("0 observed; 0 passed; 0 failed; 3 missing")
    expect(text).toContain("Missing outcomes are not passes or observed failures")
    expect(text).not.toContain("No observed failures in this case set")
    expect(text).toContain("New attempts started by this inspection: 0")
    expect(text).not.toContain("goppi.proposal_import_spec.v2")
  })
  it("directs an all-pass baseline to coverage review rather than a synthetic improvement claim", () => {
    expect(
      render(view("complete", result(2, { passed: 3, failed: 0, missing: 0 }, false))),
    ).toContain("Review coverage before claiming the task is solved")
  })
  it("keeps prepared state distinct from a result and does not create an approval", async () => {
    const inspected = await port(request(["inspect", "--run", "human-baseline"]))
    const text = render(inspected.data)
    expect(text).toContain("Baseline prepared: human-baseline")
    expect(inspected.data).not.toHaveProperty("next_discovery")
    expect(text).toContain(
      "At this inspection snapshot, no grant consumption or outcome was stored",
    )
    expect(text).toContain("goppi baseline check-verifier --run human-baseline")
    expect(text).not.toContain("baseline execute")
    expect(text).not.toContain("Cases:")
  })
  it("does not recommend execute/retry for an unknown dispatch or mistake an incomplete scan for no answers", () => {
    const data = {
      ...view("dispatch_recorded_activity_unknown"),
      pending_answers: {
        schema: "goppi.pending_baseline_answer_metadata_list.v1",
        authenticity: "content_digest_only",
        scorable: false,
        inventory_complete: false,
        reason_codes: ["entry_limit"],
        scanned_entries: 1000,
        items: [],
      },
    }
    const text = render(data)
    expect(text).toContain("Baseline activity unknown")
    expect(text).toContain("Prior calls may have incurred charges")
    expect(text).toContain("inventory: incomplete (entry_limit)")
    expect(text).not.toContain("checkpoints: 0")
    expect(text).not.toContain("baseline execute")
    expect(text).toContain("goppi baseline inspect --run first-baseline --json")
  })
  it("does not print forged summary counts or mismatched template identity", () => {
    const stored = result()
    expect(renderBaselineDiscovery(view("complete", stored))).toBeUndefined()
    expect(
      render({
        schema: "goppi.local_command_output.v1",
        action: "baseline_execute",
        result: { ...stored, observed_true: 999 },
      }),
    ).toContain("summary unavailable")
    const value = prepared as { authorization_template: Record<string, unknown> }
    expect(
      renderBaselineDiscovery({
        ...value,
        authorization_template: { ...value.authorization_template, run_alias: "other-run" },
      }),
    ).toBeUndefined()
  })
  it("gives failure-specific next steps without exposing exception details", async () => {
    const spy = vi.spyOn(baselineService, "executeBaselineDiscovery")
    for (const [code, expected] of [
      ["BASELINE_DISCOVERY_ALREADY_CONSUMED", "do not retry this alias"],
      ["BASELINE_DISCOVERY_CACHE_MISSING", "same --spec and --run"],
      ["BASELINE_DISCOVERY_ARTIFACT_INVALID", "restore verified original evidence"],
    ] as const) {
      spy.mockRejectedValueOnce(
        new BaselineDiscoveryError(code, { cause: new Error("PRIVATE_ERROR_CANARY") }),
      )
      const outcome = await port(
        request([
          "execute",
          "--run",
          "human-baseline",
          "--authorization",
          ".goppi/authoring/human.json",
        ]),
      )
      expect(outcome).toMatchObject({
        status: "refused",
        data: { failure_code: code, remediation: expect.stringContaining(expected) },
      })
      expect(JSON.stringify(outcome)).not.toContain("PRIVATE_ERROR_CANARY")
    }
  })
  it("tells the person to use the full key when EXAMPLE_PROVIDER_API_KEY is too short to scan for", async () => {
    vi.spyOn(baselineService, "executeBaselineDiscovery").mockRejectedValueOnce(
      new LocalCredentialError("PROVIDER_CREDENTIAL_TOO_SHORT"),
    )
    const outcome = await port(
      request([
        "execute",
        "--run",
        "human-baseline",
        "--authorization",
        ".goppi/authoring/human.json",
      ]),
    )
    expect(outcome).toMatchObject({
      status: "refused",
      data: {
        failure_code: "PROVIDER_CREDENTIAL_TOO_SHORT",
        remediation: expect.stringMatching(/full key.*16 characters|16 characters.*full key/u),
      },
    })
  })
  it("routes the private Pi resolver lazily and preserves the no-port fallback", async () => {
    const privateCredential = "PRIVATE_BASELINE_CREDENTIAL_CANARY"
    const resolveCredential = vi.fn(
      async (input: { projectRoot: string; credentialEnvName: string }) => {
        expect(input.projectRoot).toBe(fixture.root)
        expect(input.credentialEnvName).toBe("EXAMPLE_PROVIDER_API_KEY")
        return { [input.credentialEnvName]: privateCredential }
      },
    )
    const executeWithResolver = createLocalCommandPort({ resolveCredential })
    const inspect = await executeWithResolver(request(["inspect", "--run", "human-baseline"]))
    expect(inspect.status).toBe("success")
    expect(resolveCredential).not.toHaveBeenCalled()

    const spy = vi.spyOn(baselineService, "executeBaselineDiscovery")
    spy.mockImplementationOnce(async (input) => {
      expect(resolveCredential).not.toHaveBeenCalled()
      expect(input.environment).toEqual({ CI: "1" })
      expect(input.resolvePrivateEnvironment).toBeTypeOf("function")
      const resolved = await input.resolvePrivateEnvironment?.("EXAMPLE_PROVIDER_API_KEY")
      expect(resolved).toEqual({ EXAMPLE_PROVIDER_API_KEY: privateCredential })
      expect(Object.isFrozen(resolved)).toBe(true)
      return result()
    })
    const executeRequest = request([
      "execute",
      "--run",
      "human-baseline",
      "--authorization",
      ".goppi/authoring/human.json",
    ])
    const outcome = await executeWithResolver({
      ...executeRequest,
      system: { ...executeRequest.system, env: { CI: "1" } },
    })
    expect(outcome.status).toBe("success")
    expect(outcome.data).toMatchObject({
      next_discovery: {
        schema: "goppi.baseline_next_discovery.v1",
        state: "review_missingness",
        eligibility: "not_checked",
        source_result_digest: result().content_digest,
      },
    })
    expect(resolveCredential).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(outcome)).not.toContain(privateCredential)

    spy.mockImplementationOnce(async (input) => {
      expect(input).not.toHaveProperty("resolvePrivateEnvironment")
      return result()
    })
    const fallback = await port(executeRequest)
    expect(fallback.status).toBe("success")
  })

  it("preserves a consumed baseline result when optional next-step projection fails", async () => {
    const original = result()
    const { content_digest: _digest, authentication_tag: _tag, ...payload } = original
    const stored = sealBaselineResult({ ...payload, alias: "human-baseline" }, key)
    const baselineRoot = join(fixture.root, ".goppi/baseline-discoveries/human-baseline")
    const beforeFiles = await readdir(baselineRoot)
    const execute = vi
      .spyOn(baselineService, "executeBaselineDiscovery")
      .mockResolvedValueOnce(stored)
    const privateCause = "PRIVATE_PROJECTION_CAUSE"
    vi.spyOn(BaselineNextDiscoverySchema, "parse").mockImplementationOnce(() => {
      throw new Error(privateCause)
    })
    const resolveCredential = vi.fn(async () => ({ EXAMPLE_PROVIDER_API_KEY: "MUST_NOT_BE_READ" }))
    const outcome = await createLocalCommandPort({ resolveCredential })(
      request([
        "execute",
        "--run",
        "human-baseline",
        "--authorization",
        ".goppi/authoring/human.json",
      ]),
    )
    expect(outcome).toMatchObject({
      status: "success",
      exit_code: 0,
      data: {
        result: stored,
        next_discovery: {
          state: "unavailable",
          run_alias: "human-baseline",
          source_result_digest: stored.content_digest,
          eligibility: "not_checked",
        },
      },
    })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(resolveCredential).not.toHaveBeenCalled()
    expect(await readdir(baselineRoot)).toEqual(beforeFiles)
    expect(JSON.stringify(outcome)).not.toContain(privateCause)
    const human = render(outcome.data)
    expect(human).toContain("stored baseline result remains available")
    expect(human).not.toContain(privateCause)
    expect(human).not.toContain("goppi propose draft")
  })

  it("preserves a result-bearing inspection when optional next-step projection fails", async () => {
    const stored = result()
    const inspectedView = {
      ...view("partial", stored),
      plan_digest: stored.plan_digest,
      preparation_digest: stored.preparation_digest,
      grant_consumption_digest: stored.grant_consumption_digest,
    }
    const inspect = vi
      .spyOn(baselineService, "inspectBaselineDiscovery")
      .mockResolvedValueOnce(inspectedView)
    const privateCause = "PRIVATE_INSPECT_PROJECTION_CAUSE"
    vi.spyOn(BaselineNextDiscoverySchema, "parse").mockImplementationOnce(() => {
      throw new Error(privateCause)
    })
    const resolveCredential = vi.fn(async () => ({ EXAMPLE_PROVIDER_API_KEY: "MUST_NOT_BE_READ" }))
    const beforeFiles = await readdir(fixture.root)
    const outcome = await createLocalCommandPort({ resolveCredential })(
      request(["inspect", "--run", "first-baseline"]),
    )
    expect(outcome).toMatchObject({ status: "success", exit_code: 0 })
    expect(outcome.data).toEqual({
      ...inspectedView,
      private_data_access: "possible",
      next_discovery: {
        schema: "goppi.baseline_next_discovery.v1",
        run_alias: stored.alias,
        source_result_digest: stored.content_digest,
        eligibility: "not_checked",
        state: "unavailable",
      },
    })
    expect(inspect).toHaveBeenCalledTimes(1)
    expect(resolveCredential).not.toHaveBeenCalled()
    expect(await readdir(fixture.root)).toEqual(beforeFiles)
    expect(JSON.stringify(outcome)).not.toContain(privateCause)
    const human = render(outcome.data)
    expect(human).toContain("stored baseline result remains available")
    expect(human).not.toContain(privateCause)
    expect(human).not.toContain("goppi propose draft")
  })

  it("refuses an oversized authorization before baseline dispatch or credential resolution", async () => {
    const limit = 8 * 1024 * 1024
    const authorizationPath = ".goppi/authoring/oversized-grant.json"
    const oversized = JSON.stringify("x".repeat(limit - 1))
    expect(Buffer.byteLength(oversized)).toBe(limit + 1)
    await writeFile(join(fixture.root, authorizationPath), oversized, { mode: 0o600 })

    const resolveCredential = vi.fn(async () => ({ EXAMPLE_PROVIDER_API_KEY: "must-not-be-read" }))
    const dispatch = vi
      .spyOn(baselineService, "executeBaselineDiscovery")
      .mockImplementation(async (input) => {
        await input.resolvePrivateEnvironment?.("EXAMPLE_PROVIDER_API_KEY")
        return result()
      })
    const outcome = await createLocalCommandPort({ resolveCredential })(
      request(["execute", "--run", "human-baseline", "--authorization", authorizationPath]),
    )

    expect(outcome).toMatchObject({
      status: "refused",
      code: "COMMAND_FAILED",
      data: { failure_code: "ARTIFACT_TOO_LARGE" },
    })
    expect(dispatch).not.toHaveBeenCalled()
    expect(resolveCredential).not.toHaveBeenCalled()
  })
})
