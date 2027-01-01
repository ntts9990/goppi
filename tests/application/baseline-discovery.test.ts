import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as baselineActivityAdmission from "../../src/application/baseline-discovery/baseline-activity-admission.js"
import { acquireBaselineActivity } from "../../src/application/baseline-discovery/baseline-activity-admission.js"
import {
  BASELINE_ACTIVITY_STATEMENTS,
  sealBaselineActivityAttestation,
  sealBaselineActivityReconciliationResult,
} from "../../src/application/baseline-discovery/baseline-activity-contracts.js"
import { createBaselineActivityStore } from "../../src/application/baseline-discovery/baseline-activity-store.js"
import {
  createBaselineExecuteOutput,
  createBaselineInspectOutput,
} from "../../src/application/baseline-discovery/command-output.js"
import {
  AnyBaselineDiscoveryResultSchema,
  BaselineDiscoveryResultV2Schema,
  sealBaselineResult,
  verifyBaselineResult,
} from "../../src/application/baseline-discovery/contracts.js"
import {
  BaselineCaseExchangeRowV2Schema,
  exportBaselineDiscoveryV2,
} from "../../src/application/baseline-discovery/export-v2.js"
import { renderBaselineDiscovery } from "../../src/application/baseline-discovery/presentation.js"
import {
  executeBaselineDiscovery,
  inspectBaselineDiscovery,
  loadAuthenticatedPreparedBaselineDiscoverySource,
  prepareBaselineDiscovery,
  readAuthenticatedBaselineDiscoveryControlRecords,
  summarizeBaselineOutcomes,
} from "../../src/application/baseline-discovery/service.js"
import { createBaselineDiscoveryStore } from "../../src/application/baseline-discovery/store.js"
import { createLocalCommandPort } from "../../src/application/live-execution/command.js"
import { resolveLocalProviderCredential } from "../../src/application/live-execution/credentials.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import * as nativeClaudeAccount from "../../src/application/live-execution/native-claude-account.js"
import {
  ClaudeAccountRunnerSchema,
  createClaudeAccountRunner,
} from "../../src/application/live-execution/native-claude-account.js"
import {
  createClaudePreviewProviderPolicy,
  createClaudePreviewRunner,
} from "../../src/application/live-execution/native-claude-preview.js"
import { readNativePiBaseIdentityForProfile } from "../../src/application/live-execution/native-pi-identity.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../../src/application/live-execution/pi-profile-descriptor.js"
import { baselineRunFailure } from "../../src/application/live-execution/run-failure.js"
import { readRestoredBaselineObservation } from "../../src/application/observations/archive.js"
import { PendingBaselineAnswerMetadataListSchema } from "../../src/application/observations/pending-query.js"
import {
  readBaselineObservation,
  saveBaselineObservation,
} from "../../src/application/observations/store.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import { VerifierEvidenceBundleSchema } from "../../src/binding/types.js"
import { runCli } from "../../src/cli/run.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { enrollProjectDataIdentity } from "../../src/project/project-identity-store.js"
import { CLAUDE_API_KEY_VARIABLE } from "../../src/runner/claude-agent-runner.js"
import {
  type AnyNativeProcessRequest,
  calculateAnyNativeRequestDigest,
  sealNativeProcessReceipt,
} from "../../src/runtime/native-contracts.js"
import * as nativeExecutor from "../../src/runtime/native-executor.js"
import { capturedOutput } from "../runtime/captured-output.js"
import { EXAMPLE_MODEL, exampleDeclaredModel } from "../support/provider-selection.js"
import {
  filesWithProviderText,
  providerTextIn,
  QUOTED_KEY_ERROR,
} from "../support/provider-text-scan.js"
import { withVerifierCode } from "./baseline-discovery-fixture.js"
import {
  CLAUDE_LOOPBACK_ISOLATED,
  createClaudeLoopbackProvider,
  REAL_CLAUDE_CASE_TIMEOUT_MS,
} from "./fixtures/claude-loopback-provider.js"
import {
  claudeLoginRunner,
  FAKE_CLAUDE_BEHAVIOR_FILE,
  FAKE_CLAUDE_ENVIRONMENT_FILE,
  FAKE_CLAUDE_KEY,
  FAKE_CLAUDE_KEY_VARIABLE,
  FAKE_CLAUDE_PROMPTS_FILE,
  NO_BUBBLEWRAP_MESSAGE,
  OTHER_MODEL_ANSWERS,
  PASSING_PROVIDER_ERRORS,
  setFakeClaudeBehavior,
  writeFakeClaudeAccount,
  writeRealSizeFakeClaudeAccount,
} from "./fixtures/fake-claude-account.js"
import { createNativeAaFixture } from "./local-aa/native-fixtures.js"

const claudeEnvironment = vi.hoisted((): Record<string, string> => ({}))

// The same values, in an object to which a loopback test can add the address of its provider.
vi.mock("../../src/application/live-execution/native-claude-account.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../src/application/live-execution/native-claude-account.js")
    >()
  Object.assign(claudeEnvironment, actual.CLAUDE_NATIVE_ENVIRONMENT)
  return { ...actual, CLAUDE_NATIVE_ENVIRONMENT: claudeEnvironment }
})

const roots: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function setup(
  alias = "baseline-one",
  retentionProfile: "verdict_only" | "audit_private" = "verdict_only",
) {
  const fixture = await createNativeAaFixture({ maxCostUsd: 1 })
  roots.push(fixture.root)
  const plan = {
    schema: "goppi.baseline_discovery_plan_authoring.v1" as const,
    plan_id: "baseline-plan",
    approved_draft: fixture.authored.draft.content_digest,
    backend: "native" as const,
    runner: fixture.plan.runner,
    verifier: fixture.plan.verifier,
    resources: fixture.plan.resources,
    rollout_budget: {
      max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
      max_reported_cost_usd: 0,
      reported_cost_is_not_provider_billing_cap: true as const,
    },
    retention_profile: retentionProfile,
  }
  const preparation = await prepareBaselineDiscovery({
    projectRoot: fixture.root,
    alias,
    plan,
  })
  const grant = {
    schema: "goppi.baseline_execution_grant.v1" as const,
    authorization_id: `${alias}-grant`,
    run_alias: alias,
    input_binding_digest: preparation.input_binding_digest,
    authorized_by: "baseline-test-reviewer",
    authorized_at: "2026-10-11T00:00:00.000Z",
    expires_at: "2026-10-12T00:00:00.000Z",
    max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
    max_reported_cost_usd: 0,
    reported_cost_is_not_provider_billing_cap: true as const,
  }
  return { ...fixture, alias, plan, preparation, grant }
}

/** A Pi plan whose model costs money at the declared prices. */
async function pricedPiPlan(fixture: Awaited<ReturnType<typeof createNativeAaFixture>>) {
  const identity = await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR)
  return {
    schema: "goppi.baseline_discovery_plan_authoring.v2" as const,
    plan_id: "missing-credential-plan",
    approved_draft: fixture.authored.draft.content_digest,
    backend: "native" as const,
    runner: {
      profile: "pi_1_8_0" as const,
      executable: fixture.plan.runner.executable,
      profile_identity_digest: identity.base_profile_identity_digest,
      provider: "openai_compatible" as const,
      endpoint: "https://models.example.com/v1",
      model: "example-model-1" as const,
      ordinary_environment_names: [],
      credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"] as ["EXAMPLE_PROVIDER_API_KEY"],
      pi_resources: { extension_entrypoints: [] },
      declared_model: exampleDeclaredModel(),
    },
    verifier: fixture.plan.verifier,
    resources: fixture.plan.resources,
    rollout_budget: {
      max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
      max_reported_cost_usd: 0.1,
      reported_cost_is_not_provider_billing_cap: true as const,
    },
    retention_profile: "audit_private" as const,
  }
}

describe("product baseline discovery", () => {
  it.skipIf(!CLAUDE_LOOPBACK_ISOLATED)(
    "runs the installed Claude CLI against a sandboxed loopback baseline provider",
    async () => {
      const { fixture, preparation, alias, provider } = await preparedLoopbackBaseline()
      try {
        const result = await executeLoopbackBaseline(fixture.root, alias, preparation)
        if (result.status !== "complete")
          throw new Error(
            JSON.stringify({
              status: result.status,
              terminal_reason: result.terminal_reason,
              planned_cases: result.planned_cases,
              observed_cases: result.observed_cases,
              missing: result.missing,
              stop:
                result.schema === "goppi.baseline_discovery_result.v2" ? result.runner_reports : [],
              request_count: provider.requests.length,
            }),
          )
        expect(result).toMatchObject({
          schema: "goppi.baseline_discovery_result.v2",
          runner_profile: "claude_code_2_1_341_native",
          support_scope: "native_claude",
          provider_billing_verified: false,
          status: "complete",
        })
        expect(
          result.schema === "goppi.baseline_discovery_result.v2" ? result.runner_reports : [],
        ).toEqual(
          preparation.approved.explore_case_ids.map((case_id) => ({
            case_id,
            cli_version: provider.runner.cli_version,
            authentication: "api_key",
          })),
        )
        expect(await filesContaining(fixture.root, FAKE_CLAUDE_KEY)).toEqual([])
        expect(provider.requests.length).toBeGreaterThan(0)
        expect(provider.requests.every((request) => request.path.startsWith("/v1/messages"))).toBe(
          true,
        )
      } finally {
        await provider.close()
      }
    },
    // Goppi copies the CLI, more than 300 MB, into the project before its first run.
    300_000,
  )
  it.skipIf(!CLAUDE_LOOPBACK_ISOLATED)(
    "stops the installed Claude CLI at the first refusal of its key, its account or its model",
    async () => {
      for (const [refusal, stop] of [
        [
          { status: 401, type: "authentication_error", message: "invalid x-api-key" },
          "api_key_refused",
        ],
        [{ status: 403, type: "permission_error", message: "No permission." }, "api_key_refused"],
        [{ status: 402, type: "billing_error", message: "No credit." }, "billing_refused"],
        [{ status: 404, type: "not_found_error", message: "No such model." }, "model_not_found"],
        [
          {
            status: 400,
            type: "invalid_request_error",
            message:
              "This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header.",
          },
          "workspace_required",
        ],
      ] as const) {
        const { fixture, preparation, alias, provider } = await preparedLoopbackBaseline(refusal)
        try {
          expect(preparation.approved.explore_case_ids.length).toBeGreaterThan(1)
          const result = await executeLoopbackBaseline(fixture.root, alias, preparation)
          expect(result).toMatchObject({
            status: "partial",
            observed_cases: 0,
            fresh_runner_attempts_started: 1,
            runner_reports: [
              {
                cli_version: provider.runner.cli_version,
                authentication: "api_key",
                http_status: refusal.status,
                stop,
              },
            ],
          })
          // For HTTP 400 and 404, Claude Code tries other request forms before it gives up.
          if (refusal.status !== 400 && refusal.status !== 404)
            expect(provider.requests).toHaveLength(1)
          expect(await filesContaining(join(fixture.root, ".goppi"), refusal.message)).toEqual([])
          expect(await filesContaining(fixture.root, FAKE_CLAUDE_KEY)).toEqual([])
        } finally {
          await provider.close()
          // Each project holds its own copy of the CLI.
          await rm(fixture.root, { recursive: true, force: true })
        }
      }
    },
    300_000,
  )
  it.skipIf(!CLAUDE_LOOPBACK_ISOLATED)(
    "sends one request for each case when the installed Claude CLI gets HTTP 529",
    async () => {
      const { fixture, preparation, alias, provider } = await preparedLoopbackBaseline({
        status: 529,
        type: "overloaded_error",
        message: "Overloaded",
      })
      try {
        const planned = preparation.approved.explore_case_ids.length
        expect(planned).toBeGreaterThan(1)
        const result = await executeLoopbackBaseline(fixture.root, alias, preparation)
        // With retries, the first case would end at its time limit and count as a failure.
        expect(result).toMatchObject({
          status: "partial",
          observed_cases: 0,
          missing: planned,
          fresh_runner_attempts_started: planned,
          runner_reports: preparation.approved.explore_case_ids.map((case_id) => ({
            case_id,
            http_status: 529,
          })),
        })
        expect(provider.requests).toHaveLength(planned)
      } finally {
        await provider.close()
      }
    },
    300_000,
  )
  it.skipIf(!CLAUDE_LOOPBACK_ISOLATED)(
    "leaves out only the case in which the model of the installed Claude CLI refuses",
    async () => {
      const { fixture, preparation, alias, provider } = await preparedLoopbackBaseline(
        undefined,
        (caseNumber) => (caseNumber === 1 ? "refuses" : "answers"),
      )
      try {
        const planned = preparation.approved.explore_case_ids.length
        expect(planned).toBeGreaterThan(1)
        const result = await executeLoopbackBaseline(fixture.root, alias, preparation)
        expect(result).toMatchObject({
          status: "partial",
          terminal_reason: "partial",
          observed_cases: planned - 1,
          missing: 1,
          fresh_runner_attempts_started: planned,
        })
        const reports =
          result.schema === "goppi.baseline_discovery_result.v2"
            ? (result.runner_reports ?? [])
            : []
        expect(reports).toHaveLength(planned)
        for (const report of reports) {
          expect(report).not.toHaveProperty("stop")
          expect(report).not.toHaveProperty("agent_failure")
        }
        expect(new Set(provider.requests.map((request) => request.model)).size).toBe(1)
      } finally {
        await provider.close()
      }
    },
    300_000,
  )
  it.skipIf(!CLAUDE_LOOPBACK_ISOLATED)(
    "counts a case as failed when the installed Claude CLI says that its turns are used up",
    async () => {
      const { fixture, preparation, alias, provider } = await preparedLoopbackBaseline(
        undefined,
        () => "writes_only_text",
      )
      try {
        const planned = preparation.approved.explore_case_ids.length
        const result = await executeLoopbackBaseline(fixture.root, alias, preparation)
        expect(result).toMatchObject({
          status: "complete",
          observed_cases: planned,
          observed_false: planned,
          missing: 0,
          runner_reports: preparation.approved.explore_case_ids.map((case_id) => ({
            case_id,
            error: "error_max_turns",
            agent_failure: "agent_budget",
          })),
        })
        // One turn for each case: the CLI keeps the limit that Goppi gives it.
        expect(provider.requests).toHaveLength(planned)
      } finally {
        await provider.close()
      }
    },
    300_000,
  )
  it("runs a Claude account baseline with a file of real size and stores the existing result form", async () => {
    const { fixture, preparation, alias } = await preparedClaudeAccount(
      writeRealSizeFakeClaudeAccount,
    )
    await writeFile(
      join(fixture.root, "claude-grant.json"),
      JSON.stringify({
        ...baselineGrant(
          alias,
          preparation.input_binding_digest,
          preparation.approved.explore_case_ids.length,
          1,
        ),
        authorized_at: new Date(Date.now() - 60_000).toISOString(),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      }),
      { mode: 0o600 },
    )
    const execute = (env: Readonly<Record<string, string>>) =>
      createLocalCommandPort({
        resolveCredential: (input) =>
          resolveLocalProviderCredential({ ...input, environment: env }),
      })({
        schema: "goppi.command_request.v1",
        command: "baseline",
        args: ["execute", "--run", alias, "--authorization", "claude-grant.json"],
        format: "json",
        host: { kind: "cli", trusted: true, has_ui: false },
        system: {
          cwd: fixture.root,
          env,
          node_version: process.version,
          platform: process.platform,
        },
      })
    // A key under the name Claude Code reads is not the one the plan names, so Goppi asks.
    const refused = await execute({ ANTHROPIC_API_KEY: FAKE_CLAUDE_KEY })
    expect(refused).toMatchObject({
      status: "refused",
      exit_code: 3,
      data: {
        failure_code: "CLAUDE_API_KEY_MISSING",
        message: `The variable ${FAKE_CLAUDE_KEY_VARIABLE} that this plan names has no API key for Claude Code.`,
        remediation: expect.stringContaining("goppi assessment"),
      },
    })
    await expect(
      stat(join(fixture.root, `.goppi/baseline-discoveries/${alias}/grant-consumption.json`)),
    ).rejects.toMatchObject({ code: "ENOENT" })
    await expect(readFile(join(fixture.root, FAKE_CLAUDE_PROMPTS_FILE))).rejects.toMatchObject({
      code: "ENOENT",
    })

    const executed = await execute({ [FAKE_CLAUDE_KEY_VARIABLE]: FAKE_CLAUDE_KEY })
    const inspected = await inspectBaselineDiscovery({ projectRoot: fixture.root, alias })
    if (inspected.state !== "complete") throw new Error(JSON.stringify([executed, inspected]))
    expect(executed.status).toBe("success")
    expect(inspected.result).toMatchObject({
      schema: "goppi.baseline_discovery_result.v2",
      runner_profile: "claude_code_2_1_341_native",
      support_scope: "native_claude",
      status: "complete",
      runner_reports: preparation.approved.explore_case_ids.map((case_id) => ({
        case_id,
        cli_version: "2.1.341",
        authentication: "api_key",
      })),
    })
    const screen = renderBaselineDiscovery(executed.data)
    expect(screen).toContain("Claude Code version: 2.1.341; signed in with an API key")
    // Claude Code does not say whether an answer was cut. The screen must not read like "none".
    expect(inspected.cut_answers).toMatchObject({
      checked: 0,
      not_checked: preparation.approved.explore_case_ids.length,
      other_cut_responses: 0,
    })
    expect(screen).not.toMatch(/cut/iu)
    expect(await readFile(join(fixture.root, FAKE_CLAUDE_PROMPTS_FILE), "utf8")).toContain(
      "CLAUDE_HARNESS_SENTINEL_COMMAND",
    )

    // Only the model run gets the key, and only under the name Claude Code reads.
    const starts = (await readFile(join(fixture.root, FAKE_CLAUDE_ENVIRONMENT_FILE), "utf8"))
      .trimEnd()
      .split("\n")
      .map((line) => ({ kind: line.split(" ")[0], names: (line.split(" ")[1] ?? "").split(",") }))
    for (const { kind, names } of starts) {
      expect(names.includes("ANTHROPIC_API_KEY")).toBe(kind === "run")
      expect(names).not.toContain(FAKE_CLAUDE_KEY_VARIABLE)
      expect(names).not.toContain("CLAUDE_CONFIG_DIR")
      // On Linux, the CLI does not start with this variable unless bubblewrap is installed.
      expect(names.includes("CLAUDE_CODE_SUBPROCESS_ENV_SCRUB")).toBe(process.platform === "darwin")
    }
    expect(starts.filter(({ kind }) => kind === "run")).toHaveLength(
      preparation.approved.explore_case_ids.length,
    )
    expect(JSON.stringify([refused, executed])).not.toContain(FAKE_CLAUDE_KEY)
    expect(await filesContaining(fixture.root, FAKE_CLAUDE_KEY)).toEqual([])
  }, 120_000)
  it("reads a baseline that 0.0.5 prepared for a claude.ai login, but starts no run with it", async () => {
    const fixture = await createNativeAaFixture({ maxCostUsd: 0.5 })
    roots.push(fixture.root)
    await prepareClaudeHarness(fixture.root, "CLAUDE_HARNESS_SENTINEL_LOGIN")
    const runner = ClaudeAccountRunnerSchema.parse(
      claudeLoginRunner(await writeFakeClaudeAccount(fixture.root), await realpath(fixture.root)),
    )
    const alias = "claude-login-baseline"
    const prepare = () =>
      prepareBaselineDiscovery({
        projectRoot: fixture.root,
        alias,
        plan: { ...claudeBaselinePlan(fixture, alias, previewRunner(fixture)), runner },
      })
    const refusal = { code: "CLAUDE_LOGIN_UNSUPPORTED" }
    await expect(prepare()).rejects.toMatchObject(refusal)
    // Prepared as 0.0.5 did, which accepted the login.
    const accepted = [
      vi
        .spyOn(nativeClaudeAccount, "requireClaudeApiKeyRunner")
        .mockImplementation((value) => value as never),
      vi.spyOn(nativeClaudeAccount, "verifyClaudeAccountPreflight").mockResolvedValue(),
    ]
    const preparation = await prepare()
    for (const mock of accepted) mock.mockRestore()

    expect(await inspectBaselineDiscovery({ projectRoot: fixture.root, alias })).toMatchObject({
      state: "prepared",
    })
    await expect(
      executeBaselineDiscovery({
        projectRoot: fixture.root,
        alias,
        authorization: baselineGrant(
          alias,
          preparation.input_binding_digest,
          preparation.approved.explore_case_ids.length,
          1,
        ),
        environment: { [FAKE_CLAUDE_KEY_VARIABLE]: FAKE_CLAUDE_KEY },
        now: new Date("2026-10-11T01:00:00.000Z"),
      }),
    ).rejects.toMatchObject(refusal)
    await expect(
      stat(join(fixture.root, `.goppi/baseline-discoveries/${alias}/grant-consumption.json`)),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })
  it.each([
    ["other tools", { init: { tools: ["StructuredOutput", "Bash"] } }, "tools_changed"],
    ["another output format", { result: { structured_output: null } }, "output_changed"],
    [
      "another answer in the result",
      { result: { structured_output: { answer: "other" } } },
      "output_changed",
    ],
    ["an answer of another model", { model: "claude-other-20260101" }, "model_changed"],
    ["a crash of the CLI", { result: null, exitCode: 134 }, "cli_failed"],
  ])(
    "stops a Claude account baseline at the first case that shows %s",
    async (_label, run, stop) => {
      const { fixture, preparation, alias } = await preparedClaudeAccount()
      const [first] = preparation.approved.explore_case_ids
      expect(preparation.approved.explore_case_ids.length).toBeGreaterThan(1)
      await setFakeClaudeBehavior(fixture.root, { run })
      const result = await executeBaselineDiscovery({
        projectRoot: fixture.root,
        alias,
        authorization: baselineGrant(
          alias,
          preparation.input_binding_digest,
          preparation.approved.explore_case_ids.length,
          1,
        ),
        environment: { [FAKE_CLAUDE_KEY_VARIABLE]: FAKE_CLAUDE_KEY },
        now: new Date("2026-10-11T01:00:00.000Z"),
      })
      expect(result).toMatchObject({
        status: "partial",
        observed_cases: 0,
        fresh_runner_attempts_started: 1,
        runner_reports: [
          {
            case_id: first,
            cli_version: "2.1.341",
            authentication: "api_key",
            stop,
            ...(stop === "cli_failed" ? { exit_code: 134 } : {}),
            ...(stop === "model_changed" ? { answer_model: "claude-other-20260101" } : {}),
          },
        ],
      })
      const prompts = await readFile(join(fixture.root, FAKE_CLAUDE_PROMPTS_FILE), "utf8")
      expect(prompts.match(/CLAUDE_HARNESS_SENTINEL_COMMAND/gu)).toHaveLength(1)
      expect(renderBaselineDiscovery(createBaselineExecuteOutput(result, undefined))).toContain(
        {
          cli_failed: "before it printed a result (exit code 134); no later case started.",
          model_changed:
            "than the one this plan names (the answer has the name claude-other-20260101); no later case started.",
        }[stop] ?? "(observed 2.1.341); no later case started.",
      )
    },
  )
  it("grades the case that finished before the provider refused the key", async () => {
    const { fixture, preparation, alias } = await preparedClaudeAccount()
    const planned = preparation.approved.explore_case_ids.length
    await setFakeClaudeBehavior(fixture.root, {
      whenPrompt: "CLAUDE_HARNESS_SENTINEL_COMMAND",
      whenRuns: [2],
      run: { providerError: { kind: "authentication_failed", status: 401 } },
    })
    const execute = () =>
      executeBaselineDiscovery({
        projectRoot: fixture.root,
        alias,
        authorization: baselineGrant(alias, preparation.input_binding_digest, planned, 1),
        environment: { [FAKE_CLAUDE_KEY_VARIABLE]: FAKE_CLAUDE_KEY },
        now: new Date("2026-10-11T01:00:00.000Z"),
      })
    const result = await execute()
    expect(result).toMatchObject({
      status: "partial",
      terminal_reason: "partial",
      stop: { cause: "runner_stop" },
      observed_cases: 1,
      missing: planned - 1,
      fresh_runner_attempts_started: 2,
      runner_reports: [{}, { stop: "api_key_refused" }],
    })
    const human = renderBaselineDiscovery(createBaselineExecuteOutput(result, undefined))
    expect(human).toContain("(authentication_failed, HTTP 401); no later case started.")
    expect(human).toContain("What you can do: Correct the cause that this result names")
    // The key works again, but the stored result is returned and no session starts.
    await setFakeClaudeBehavior(fixture.root, {})
    expect(await execute()).toEqual(result)
    const prompts = await readFile(join(fixture.root, FAKE_CLAUDE_PROMPTS_FILE), "utf8")
    expect(prompts.match(/CLAUDE_HARNESS_SENTINEL_COMMAND/gu)).toHaveLength(2)
  })
  it.each([
    [
      "a refused key",
      { kind: "authentication_failed", status: 401, retries: true },
      {
        failure_code: "CLAUDE_API_KEY_REFUSED",
        message:
          "The provider refused the API key that Goppi gave to Claude Code (authentication_failed, HTTP 401). Goppi started no later case.",
      },
      "api_key_refused",
    ],
    [
      "a key without a workspace",
      {
        kind: "unknown",
        status: 400,
        text: "PROVIDER_ERROR_TEXT: send the anthropic-workspace-id header.",
      },
      {
        failure_code: "CLAUDE_WORKSPACE_REQUIRED",
        message:
          "The provider refused the API key because the key is not limited to one workspace (unknown, HTTP 400). Goppi started no later case.",
      },
      "workspace_required",
    ],
    [
      "a payment error",
      { kind: "billing_error", status: 402, text: "PROVIDER_ERROR_TEXT" },
      {
        failure_code: "CLAUDE_BILLING_REFUSED",
        message:
          "The provider refused the request because of the billing of the account (billing_error, HTTP 402). Goppi started no later case.",
      },
      "billing_refused",
    ],
    [
      "a model or an address that the provider does not find",
      { kind: "model_not_found", status: 404, text: "PROVIDER_ERROR_TEXT" },
      {
        failure_code: "CLAUDE_MODEL_NOT_FOUND",
        message:
          "The provider answered that it did not find the model of this plan, or the address of the request (model_not_found, HTTP 404). Goppi started no later case.",
      },
      "model_not_found",
    ],
    [
      "a server error in every case",
      { kind: "server_error", status: 500 },
      {
        failure_code: "RUN_MEASURED_NOTHING",
        message: "No case of this run has an outcome (server_error, HTTP 500).",
      },
      undefined,
    ],
    // The CLI names the kind from this text, also when the provider only repeats a part of the case.
    [
      "HTTP 500 whose text names the credit balance",
      { kind: "billing_error", status: 500, text: "credit balance is too low" },
      {
        failure_code: "RUN_MEASURED_NOTHING",
        message: "No case of this run has an outcome (billing_error, HTTP 500).",
      },
      undefined,
    ],
    [
      "HTTP 529 whose text names the credit balance",
      { kind: "billing_error", status: 529, text: "credit balance is too low" },
      {
        failure_code: "RUN_MEASURED_NOTHING",
        message: "No case of this run has an outcome (billing_error, HTTP 529).",
      },
      undefined,
    ],
    [
      "a server error in the only attempt that the grant allows",
      { kind: "server_error", status: 500 },
      {
        failure_code: "RUN_MEASURED_NOTHING",
        message:
          "No case of this run has an outcome (server_error, HTTP 500; the run stopped at its budget).",
      },
      "budget",
    ],
  ])("fails a Claude account baseline for %s", async (_label, providerError, failure, end) => {
    const stop = end === "budget" ? undefined : end
    const { fixture, preparation, alias } = await preparedClaudeAccount()
    const planned = preparation.approved.explore_case_ids.length
    expect(planned).toBeGreaterThan(1)
    await setFakeClaudeBehavior(fixture.root, { run: { providerError } })
    const run = await claudeBaselineCli(fixture.root, {
      alias,
      digest: preparation.input_binding_digest,
      attempts: end === "budget" ? 1 : planned,
    })
    const execute = ["execute", "--run", alias, "--authorization", "claude-grant.json"]

    const failed = await run([...execute, "--json"])
    expect(failed.exitCode).toBe(3)
    const starts = end === undefined ? planned : 1
    expect(JSON.parse(failed.stdout)).toMatchObject({
      status: "refused",
      data: {
        ...failure,
        remediation: expect.stringContaining("approve a new grant"),
        result: {
          status: "partial",
          terminal_reason: end === "budget" ? "budget" : "partial",
          observed_cases: 0,
          missing: planned,
          fresh_runner_attempts_started: starts,
          runner_reports: preparation.approved.explore_case_ids.slice(0, starts).map((case_id) => ({
            case_id,
            cli_version: "2.1.341",
            authentication: "api_key",
            error: providerError.kind,
            http_status: providerError.status,
            ...(stop === undefined ? {} : { stop }),
          })),
        },
      },
    })
    expect(JSON.parse(failed.stderr)).toMatchObject({
      schema: "goppi.cli_error.v2",
      error: { code: failure.failure_code, message: failure.message },
    })
    const prompts = await readFile(join(fixture.root, FAKE_CLAUDE_PROMPTS_FILE), "utf8")
    expect(prompts.match(/CLAUDE_HARNESS_SENTINEL_COMMAND/gu)).toHaveLength(starts)

    // The record stays readable, and the same command reports the same failure without a new run.
    const again = await run([...execute, "--human"])
    expect(again.exitCode).toBe(3)
    expect(again.stdout).toMatch(
      new RegExp(`^ERROR: ${RegExp.escape(failure.message)}\nRemediation: `),
    )
    expect(again.stdout).toContain(`Baseline partial: ${alias}`)
    expect((await run(["inspect", "--run", alias, "--json"])).exitCode).toBe(0)
    expect(await readFile(join(fixture.root, FAKE_CLAUDE_PROMPTS_FILE), "utf8")).toBe(prompts)
    expect(await filesContaining(fixture.root, FAKE_CLAUDE_KEY)).toEqual([])
    // The kind and the status are kept, never the provider's sentence.
    expect(await filesContaining(join(fixture.root, ".goppi"), "PROVIDER_ERROR_TEXT")).toEqual([])
  })
  // A balance is often used up in the middle of a run. The answers from before it must count.
  it.each([
    ["HTTP 402", { kind: "billing_error", status: 402 }, 2, "yes"],
    ["HTTP 404", { kind: "model_not_found", status: 404 }, 2, "yes"],
    ["HTTP 400 for an empty balance", { kind: "billing_error", status: 400 }, 2, "yes"],
    ["HTTP 402 in the middle", { kind: "billing_error", status: 402 }, 3, "yes"],
    // An administrator setting can turn the retries of the CLI on.
    ["a retried HTTP 402", { kind: "billing_error", status: 402, retries: "ends" }, 3, "yes"],
    ["a retried HTTP 404", { kind: "model_not_found", status: 404, retries: "ends" }, 3, "yes"],
    // A failure counts too. If the run stopped here, only the failure would be left of it.
    ["HTTP 402 after a counted failure", { kind: "billing_error", status: 402 }, 3, "failure"],
  ] as const)(
    "leaves out only the second case for %s, and keeps the outcomes of the others",
    async (_label, providerError, cases, first) => {
      const { fixture, preparation, alias } = await preparedClaudeAccount(
        writeFakeClaudeAccount,
        {},
        cases,
      )
      expect(preparation.approved.explore_case_ids).toHaveLength(cases)
      const whenPrompt = "CLAUDE_HARNESS_SENTINEL_COMMAND"
      await setFakeClaudeBehavior(fixture.root, {
        repeatsAnswer: true,
        whenPrompt,
        whenRuns: [2],
        run: { providerError },
        ...(first === "failure"
          ? { runs: { 1: { unanswered: { subtype: "error_max_turns" } } } }
          : {}),
      })
      const run = await claudeBaselineCli(fixture.root, {
        alias,
        digest: preparation.input_binding_digest,
        attempts: cases,
      })
      const execute = ["execute", "--run", alias, "--authorization", "claude-grant.json"]
      const ended = await run([...execute, "--human"])
      expect(ended.stdout).toContain(
        `Cases: ${cases} planned; ${cases - 1} observed; ${first === "failure" ? cases - 2 : cases - 1} passed; ${first === "failure" ? 1 : 0} failed; 1 missing.`,
      )
      expect(ended.stdout).toContain(
        `Claude Code reported an error in 1 attempt (${providerError.kind}, HTTP ${providerError.status})`,
      )
      expect(ended.exitCode).toBe(0)
      const { data } = JSON.parse((await run([...execute, "--json"])).stdout)
      expect(JSON.stringify(data)).not.toMatch(/"stop"|no later case started/u)
      const prompts = await readFile(join(fixture.root, FAKE_CLAUDE_PROMPTS_FILE), "utf8")
      expect(prompts.split(whenPrompt)).toHaveLength(cases + 1)
    },
  )
  it.each([
    // No case has an outcome yet, so a stop costs nothing.
    [
      "HTTP 402 after a missing case",
      { providerError: { kind: "overloaded", status: 529 } },
      { kind: "billing_error", status: 402 },
      "billing_refused",
    ],
    // As in 0.0.6: the later cases cannot run, also when a case has an outcome.
    [
      "HTTP 401 after an answer",
      {},
      { kind: "authentication_failed", status: 401 },
      "api_key_refused",
    ],
  ] as const)("stops at %s", async (_label, first, providerError, stop) => {
    const { fixture, preparation, alias } = await preparedClaudeAccount(
      writeFakeClaudeAccount,
      {},
      3,
    )
    await setFakeClaudeBehavior(fixture.root, {
      repeatsAnswer: true,
      runs: { 1: first, 2: { providerError } },
    })
    const run = await claudeBaselineCli(fixture.root, {
      alias,
      digest: preparation.input_binding_digest,
      attempts: 3,
    })
    const execute = ["execute", "--run", alias, "--authorization", "claude-grant.json"]
    const ended = await run([...execute, "--json"])
    expect(ended.exitCode).toBe(3)
    const { result } = JSON.parse(ended.stdout).data
    expect(result.fresh_runner_attempts_started).toBe(2)
    expect(result.runner_reports.at(-1)).toMatchObject({ stop, http_status: providerError.status })
  })
  it("tells that Claude Code needs bubblewrap, in Goppi's words", async () => {
    const text = `${NO_BUBBLEWRAP_MESSAGE} STDERR_CANARY`
    const { failed, screens, root } = await failedClaudeStart({ variable: "HOME", text })
    expect(failed.data).toMatchObject({
      failure_code: "CLAUDE_BUBBLEWRAP_REQUIRED",
      message:
        "Claude Code did not start, because it needs bubblewrap and did not find it on this computer. Goppi started no later case.",
      remediation: expect.stringContaining("sudo apt-get install -y bubblewrap"),
      result: {
        fresh_runner_attempts_started: 1,
        runner_reports: [{ exit_code: 1, stop: "bubblewrap_required" }],
      },
    })
    expect(screens).not.toContain("subprocess env scrubbing")
    expect(screens).not.toContain("STDERR_CANARY")
    expect(await filesContaining(root, "STDERR_CANARY")).toEqual([])
  })
  it("gives a command without the key that shows an error which only a Goppi start has", async () => {
    // Goppi sets this variable. A start without it, or with --version, shows no error.
    const variable = "CLAUDE_CODE_NO_MODEL_FALLBACK"
    const partOfKey = FAKE_CLAUDE_KEY.slice(0, -4)
    const text = `STDERR_CANARY: cannot start, ${partOfKey}`
    const { failed, screens, root, executable, behavior } = await failedClaudeStart({
      variable,
      text,
    })
    expect(failed.data).toMatchObject({
      failure_code: "CLAUDE_CLI_FAILED",
      message:
        "Claude Code ended with an error before it printed a result (exit code 1). Goppi started no later case.",
      result: { runner_reports: [{ exit_code: 1, stop: "cli_failed" }] },
    })
    for (const hidden of ["STDERR_CANARY", partOfKey, FAKE_CLAUDE_KEY]) {
      expect(screens).not.toContain(hidden)
      expect(await filesContaining(root, hidden)).toEqual([])
    }
    const command = failed.data.remediation.split(" Command: ")[1] ?? ""
    for (const name of [CLAUDE_API_KEY_VARIABLE, FAKE_CLAUDE_KEY_VARIABLE])
      expect(command).not.toContain(name)

    await setFakeClaudeBehavior(root, behavior)
    // The shell of the operator can hold the key, and the command must not pass it on.
    const temporary = join(root, "command-tmp")
    await mkdir(temporary)
    const env = {
      PATH: process.env["PATH"],
      TMPDIR: temporary,
      [CLAUDE_API_KEY_VARIABLE]: FAKE_CLAUDE_KEY,
    }
    const start = (file: string, args: readonly string[]) =>
      spawnSync(file, args, { cwd: root, env, encoding: "utf8", input: "" })
    expect(start("sh", ["-c", command])).toMatchObject({
      status: 1,
      stdout: "",
      stderr: `${text}\n`,
    })
    expect(await readdir(temporary)).toEqual([])
    expect(start(executable, ["--version"])).toMatchObject({ status: 0, stderr: "" })
    const observed = await readFile(join(root, FAKE_CLAUDE_ENVIRONMENT_FILE), "utf8")
    const [ofCase, ofCommand, ...more] = observed
      .split("\n")
      .filter((line) => line.startsWith("run "))
      .map((line) => line.slice("run ".length).split(","))
    expect(more).toEqual([])
    expect(ofCase).toContain(variable)
    expect(ofCommand).toEqual(ofCase?.filter((name) => name !== CLAUDE_API_KEY_VARIABLE))
  })
  it.each([
    ["a known", NO_BUBBLEWRAP_MESSAGE],
    ["an unknown", "cannot start"],
  ])("shows and stores nothing of %s error that quotes the key", async (_label, reason) => {
    const text = `${reason}\nSTDERR_CANARY key=$KEY`
    const { failed, screens, root } = await failedClaudeStart({ variable: "HOME", text })
    expect(failed.data.failure_code).toBe("CREDENTIAL_LEAK_DETECTED")
    for (const hidden of ["STDERR_CANARY", FAKE_CLAUDE_KEY]) {
      expect(screens).not.toContain(hidden)
      expect(await filesContaining(root, hidden)).toEqual([])
    }
  })
  /** The grant allows one session of two. That session answers, and then the run is at its limit. */
  async function stoppedAtItsLimit(verifierCode?: (code: string) => string) {
    const { fixture, preparation, alias } = await preparedClaudeAccount(
      undefined,
      undefined,
      undefined,
      verifierCode,
    )
    expect(preparation.approved.explore_case_ids).toHaveLength(2)
    const run = await claudeBaselineCli(fixture.root, {
      alias,
      digest: preparation.input_binding_digest,
      attempts: 1,
    })
    return (format: "--json" | "--human") =>
      run(["execute", "--run", alias, "--authorization", "claude-grant.json", format])
  }
  it("fails a Claude account baseline whose budget ended it before a case had a verdict", async () => {
    // The verifier ends without a verdict, so the graded session has no outcome either.
    const execute = await stoppedAtItsLimit(() => "process.exit(3)")
    const ended = await execute("--json")
    expect(JSON.parse(ended.stdout)).toMatchObject({
      status: "refused",
      data: {
        failure_code: "RUN_MEASURED_NOTHING",
        message: "No case of this run has an outcome (the run stopped at its budget).",
        remediation: expect.stringContaining(
          "A person must decide whether to start a new run and which limit it has.",
        ),
        result: { terminal_reason: "budget", observed_cases: 0, fresh_runner_attempts_started: 1 },
      },
    })
    expect(ended.exitCode).toBe(3)
  })
  it("ends with 0 and says partial when a baseline stops at its limit after a graded case", async () => {
    const execute = await stoppedAtItsLimit()
    const ended = await execute("--json")
    expect(ended.exitCode).toBe(0)
    expect(JSON.parse(ended.stdout)).toMatchObject({
      status: "success",
      data: {
        stop: { cause: "rollout_budget" },
        result: {
          status: "partial",
          terminal_reason: "budget",
          planned_cases: 2,
          observed_cases: 1,
          missing: 1,
          fresh_runner_attempts_started: 1,
        },
      },
    })
    // The stored result is read again: no session starts, and the screen does not read as complete.
    const human = await execute("--human")
    expect(human.exitCode).toBe(0)
    expect(human.stdout).toMatch(
      /^Baseline partial: .*\n(?:.*\n)?Cases: 2 planned; 1 observed; 0 passed; 1 failed; 1 missing\.\n/u,
    )
    expect(human.stdout).toContain("Stop reason: budget. Missing outcomes are not passes")
    expect(human.stdout).toContain("Why it stopped: The approved rollout budget")
    expect(human.stdout).not.toContain("ERROR")
  })
  // The plan allows 0.5 dollars for a case. A verifier judges an answer only within the limits.
  it.each([
    ["at the limits", 0.5, 1, ["judged", "judged"]],
    ["over the limit of a case", 0.6, 1, ["agent_budget", "agent_budget"]],
    ["over the limit of the run", 0.4, 0.7, ["judged", "agent_budget"]],
    ["over both limits at the first case", 0.8, 0.7, undefined],
  ] as const)(
    "holds the cost limits of a Claude account baseline %s",
    async (_label, cost, runLimit, outcomes) => {
      const { fixture, preparation, alias } = await preparedClaudeAccount()
      expect(preparation.approved.explore_case_ids).toHaveLength(2)
      await setFakeClaudeBehavior(fixture.root, { run: { result: { total_cost_usd: cost } } })
      const result = await executeBaselineDiscovery({
        projectRoot: fixture.root,
        alias,
        authorization: baselineGrant(alias, preparation.input_binding_digest, 2, runLimit),
        environment: { [FAKE_CLAUDE_KEY_VARIABLE]: FAKE_CLAUDE_KEY },
        now: new Date("2026-10-11T01:00:00.000Z"),
      })
      const starts = outcomes === undefined ? 1 : 2
      expect(result).toMatchObject({
        ...(outcomes === undefined
          ? { status: "partial", terminal_reason: "budget", observed_true: 0, missing: 1 }
          : { status: "complete", missing: 0 }),
        fresh_runner_attempts_started: starts,
        runner_reported_cost_usd: cost * starts,
      })
      if (outcomes !== undefined)
        expect(
          VerifierEvidenceBundleSchema.parse(result.baseline_evidence).outcomes.map(
            ({ outcome }) => (outcome.kind === "unknown" ? outcome.reason : "judged"),
          ),
        ).toEqual(outcomes)
      const prompts = await readFile(join(fixture.root, FAKE_CLAUDE_PROMPTS_FILE), "utf8")
      expect(prompts.match(/CLAUDE_HARNESS_SENTINEL_COMMAND/gu)).toHaveLength(starts)
    },
  )
  it.each(PASSING_PROVIDER_ERRORS)(
    "counts one Claude case with HTTP $status as missing, not as failed",
    async ({ kind, status }) => {
      const { fixture, preparation, alias } = await preparedClaudeAccount()
      expect(preparation.approved.explore_case_ids).toHaveLength(2)
      await setFakeClaudeBehavior(fixture.root, {
        whenPrompt: "CLAUDE_HARNESS_SENTINEL_COMMAND",
        whenRuns: [1],
        run: { providerError: { kind, status } },
      })
      const run = await claudeBaselineCli(fixture.root, {
        alias,
        digest: preparation.input_binding_digest,
        attempts: 2,
      })
      const execute = ["execute", "--run", alias, "--authorization", "claude-grant.json"]
      const human = await run([...execute, "--human"])
      expect(human.stdout).toMatch(/Cases: 2 planned; 1 observed; . passed; . failed; 1 missing\./u)
      expect(human.stdout).toContain(
        `Claude Code reported an error in 1 attempt (${kind}, HTTP ${status}).`,
      )
      expect(human.stdout).toContain("Review missingness and execution causes")
      expect(human.stdout).not.toContain("goppi propose draft")
      const stored = await run([...execute, "--json"])
      expect(JSON.parse(stored.stdout)).toMatchObject({
        data: {
          result: {
            status: "partial",
            terminal_reason: "partial",
            missing: 1,
            fresh_runner_attempts_started: 2,
          },
        },
      })
    },
    90_000,
  )
  it("leaves out only the Claude case that the model refuses, and answers with no other model", async () => {
    const { fixture, preparation, alias } = await preparedClaudeAccount()
    await setFakeClaudeBehavior(fixture.root, {
      whenPrompt: "CLAUDE_HARNESS_SENTINEL_COMMAND",
      whenRuns: [1],
      run: { refused: true },
    })
    const run = await claudeBaselineCli(fixture.root, {
      alias,
      digest: preparation.input_binding_digest,
      attempts: 2,
    })
    const human = await run([
      "execute",
      "--run",
      alias,
      "--authorization",
      "claude-grant.json",
      "--human",
    ])
    expect(human.stdout).toMatch(/Cases: 2 planned; 1 observed; . passed; . failed; 1 missing\./u)
    expect(human.stdout).not.toContain("ERROR:")
  })
  it.each([
    {
      label: "an answer over the output limit",
      behavior: { unanswered: { subtype: "max_output_tokens" } },
      cases: "2 observed; 0 passed; 2 failed; 0 missing.",
      line: "The model gave no answer that the output tool accepts in 2 attempts (max_output_tokens). Each one counts as a failure of the agent.",
    },
    {
      label: "no output token",
      behavior: {
        unanswered: { subtype: "success" },
        result: {
          usage: {
            input_tokens: 11,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
      },
      cases: "0 observed; 0 passed; 0 failed; 2 missing.",
      line: "Claude Code reported no output token in 2 attempts (output_tokens_missing), so it is not known whether a model answered. Such a case is missing. It is not a failure of the agent.",
    },
  ] as const)(
    "shows why Claude cases with $label have no pass",
    async ({ behavior, cases, line }) => {
      const { fixture, preparation, alias } = await preparedClaudeAccount()
      await setFakeClaudeBehavior(fixture.root, { run: behavior })
      const run = await claudeBaselineCli(fixture.root, {
        alias,
        digest: preparation.input_binding_digest,
        attempts: 2,
      })
      const human = await run([
        "execute",
        "--run",
        alias,
        "--authorization",
        "claude-grant.json",
        "--human",
      ])
      expect(human.stdout).toContain(cases)
      expect(human.stdout).toContain(line)
    },
  )
  it("does not count the progress of a long thinking as output of a Claude case", async () => {
    const { fixture, preparation, alias } = await preparedClaudeAccount()
    // More lines than Goppi reads as events, and more bytes than the output limit of the case.
    await setFakeClaudeBehavior(fixture.root, { run: { progressLines: 12_000 } })
    const run = await claudeBaselineCli(fixture.root, {
      alias,
      digest: preparation.input_binding_digest,
      attempts: 2,
    })
    const human = await run([
      "execute",
      "--run",
      alias,
      "--authorization",
      "claude-grant.json",
      "--human",
    ])
    expect(human.exitCode).toBe(0)
    expect(human.stdout).toMatch(/Cases: 2 planned; 2 observed; . passed; . failed; 0 missing\./u)
    expect(human.stdout).not.toContain("counts as a failure of the agent")
  })
  it.each([
    ["time", { hang: true }, { workload_timeout_ms: 5_000 }, "(5000 ms)"],
    ["stdout", { stdout: "x".repeat(100_000) }, { stdout_bytes: 65_536 }, "(65536 bytes)"],
  ] as const)(
    "names the %s limit that stopped a Claude case, and counts the case as failed",
    async (name, behavior, resources, limit) => {
      const { fixture, preparation, alias } = await preparedClaudeAccount(undefined, resources)
      await setFakeClaudeBehavior(fixture.root, { run: behavior })
      const run = await claudeBaselineCli(fixture.root, {
        alias,
        digest: preparation.input_binding_digest,
        attempts: preparation.approved.explore_case_ids.length,
      })
      const grant = ["--authorization", "claude-grant.json"]
      for (const args of [
        ["execute", "--run", alias, ...grant],
        ["inspect", "--run", alias],
      ]) {
        const { stdout } = await run([...args, "--human"])
        // A stopped case has no known cost, so Goppi starts no other case.
        expect(stdout).toContain("0 passed; 1 failed;")
        expect(stdout).toContain(`\nStopped by the ${name} limit: 1 attempt. The limit is `)
        expect(stdout).toContain(limit)
      }
    },
    60_000,
  )
  it("counts a Claude case at the turn limit as failed, and tells which limit to increase", async () => {
    const { fixture, preparation, alias } = await preparedClaudeAccount()
    await setFakeClaudeBehavior(fixture.root, {
      run: { unanswered: { subtype: "error_max_turns" } },
    })
    const run = await claudeBaselineCli(fixture.root, {
      alias,
      digest: preparation.input_binding_digest,
      attempts: 2,
    })
    const human = await run([
      "execute",
      "--run",
      alias,
      "--authorization",
      "claude-grant.json",
      "--human",
    ])
    expect(human.exitCode).toBe(0)
    expect(human.stdout).toContain("Cases: 2 planned; 2 observed; 0 passed; 2 failed; 0 missing.")
    expect(human.stdout).toContain(
      "The model used up a limit of the case in 2 attempts (error_max_turns). Each one counts as a failure of the agent. If the model needs more answers, increase max_steps of the cases in a new evaluation set.",
    )
    expect(human.stdout).not.toContain("It is not a failure of the agent")
  })
  it.each(OTHER_MODEL_ANSWERS)(
    "stops a Claude account baseline at an answer with $label",
    async ({ model, report, message, fix }) => {
      const { fixture, preparation, alias } = await preparedClaudeAccount()
      await setFakeClaudeBehavior(fixture.root, { run: { model } })
      const run = await claudeBaselineCli(fixture.root, {
        alias,
        digest: preparation.input_binding_digest,
        attempts: 2,
      })
      const execute = ["execute", "--run", alias, "--authorization", "claude-grant.json"]
      const stopped = await run([...execute, "--json"])
      expect(stopped.exitCode).toBe(3)
      expect(JSON.parse(stopped.stdout)).toMatchObject({
        data: {
          failure_code: "CLAUDE_MODEL_CHANGED",
          message,
          remediation: expect.stringContaining(fix),
          result: {
            fresh_runner_attempts_started: 1,
            runner_reports: [
              {
                case_id: preparation.approved.explore_case_ids[0],
                cli_version: "2.1.341",
                authentication: "api_key",
                stop: "model_changed",
                ...report,
              },
            ],
          },
        },
      })
      const [recorded] = JSON.parse(stopped.stdout).data.result.runner_reports
      expect(Object.hasOwn(recorded, "answer_model")).toBe("answer_model" in report)
      const human = await run([...execute, "--human"])
      expect(human.stdout).toContain(`ERROR: ${message}`)
      expect(JSON.stringify([stopped, human])).not.toContain("MODELCANARY")
      await rm(join(fixture.root, FAKE_CLAUDE_BEHAVIOR_FILE))
      expect(await filesContaining(fixture.root, "MODELCANARY")).toEqual([])
    },
  )
  it.each([
    ["in the model name of its answer", { model: `claude-${FAKE_CLAUDE_KEY}` }],
    ["in its output", { leakKey: "stdout" }],
    ["on its error output", { leakKey: "stderr" }],
    ["on its error output before a crash", { leakKey: "stderr", result: null, exitCode: 134 }],
  ] as const)(
    "stops a Claude account baseline when the CLI prints the key %s",
    async (_label, behavior) => {
      const { fixture, preparation, alias } = await preparedClaudeAccount()
      const planned = preparation.approved.explore_case_ids.length
      expect(planned).toBeGreaterThan(1)
      await setFakeClaudeBehavior(fixture.root, { run: behavior })
      const run = await claudeBaselineCli(fixture.root, {
        alias,
        digest: preparation.input_binding_digest,
        attempts: planned,
      })
      const stopped = await run([
        "execute",
        "--run",
        alias,
        "--authorization",
        "claude-grant.json",
        "--json",
      ])
      expect(stopped.exitCode).toBe(3)
      expect(JSON.parse(stopped.stdout)).toMatchObject({
        status: "refused",
        data: {
          failure_code: "CREDENTIAL_LEAK_DETECTED",
          message:
            "The output of a case contained the provider key. Goppi stopped the run and did not store that output.",
          remediation: expect.stringMatching(
            /^Do not run the same command again: .*grant.*what printed the key.*replace it.*goppi baseline prepare.*new grant/u,
          ),
        },
      })
      expect(stopped.stderr).toContain("contained the provider key")
      // The advice not to repeat the command is true: the grant is used.
      const again = await run([
        "execute",
        "--run",
        alias,
        "--authorization",
        "claude-grant.json",
        "--json",
      ])
      expect(JSON.parse(again.stdout)).toMatchObject({ status: "refused" })
      expect(JSON.stringify(stopped)).not.toContain(FAKE_CLAUDE_KEY)
      const prompts = await readFile(join(fixture.root, FAKE_CLAUDE_PROMPTS_FILE), "utf8")
      expect(prompts.match(/CLAUDE_HARNESS_SENTINEL_COMMAND/gu)).toHaveLength(1)
      await rm(join(fixture.root, FAKE_CLAUDE_BEHAVIOR_FILE))
      expect(await filesContaining(fixture.root, FAKE_CLAUDE_KEY)).toEqual([])
    },
  )
  it("reads a Claude baseline stored before runner reports and refuses mixed versions", async () => {
    const { fixture, preparation, alias } = await preparedClaudeAccount()
    const result = await executeBaselineDiscovery({
      projectRoot: fixture.root,
      alias,
      authorization: baselineGrant(
        alias,
        preparation.input_binding_digest,
        preparation.approved.explore_case_ids.length,
        1,
      ),
      environment: { [FAKE_CLAUDE_KEY_VARIABLE]: FAKE_CLAUDE_KEY },
      now: new Date("2026-10-11T01:00:00.000Z"),
    })
    if (result.schema !== "goppi.baseline_discovery_result.v2") throw new Error("expected v2")
    const key = await loadLocalIntegrityKey(fixture.root, { create: false })
    const { content_digest: _digest, authentication_tag: _tag, runner_reports, ...earlier } = result
    const stored = sealBaselineResult(earlier, key)
    expect(BaselineDiscoveryResultV2Schema.parse(stored)).not.toHaveProperty("runner_reports")
    expect(() =>
      sealBaselineResult(
        {
          ...earlier,
          runner_reports: (runner_reports ?? []).map((report, index) =>
            index === 0 ? { ...report, cli_version: "2.1.354" } : report,
          ),
        },
        key,
      ),
    ).toThrow("every case of a baseline must use one Claude Code version")
  })
  it("keeps the text of a provider error out of every file of a Claude baseline", async () => {
    const { fixture, preparation, alias } = await preparedClaudeAccount()
    await setFakeClaudeBehavior(fixture.root, { run: { providerError: QUOTED_KEY_ERROR } })
    const attempts = preparation.approved.explore_case_ids.length
    const run = await claudeBaselineCli(fixture.root, {
      alias,
      digest: preparation.input_binding_digest,
      attempts,
    })
    const execute = ["execute", "--run", alias, "--authorization", "claude-grant.json"]
    const screens = [await run([...execute, "--json"]), await run([...execute, "--human"])]
    expect(screens.map(({ exitCode }) => exitCode)).toEqual([3, 3])
    expect(JSON.parse(screens[0]?.stdout ?? "")).toMatchObject({
      data: {
        failure_code: "RUN_MEASURED_NOTHING",
        message: "No case of this run has an outcome (rate_limit, HTTP 429).",
        result: { status: "partial", observed_cases: 0, missing: attempts },
      },
    })
    expect(providerTextIn(JSON.stringify(screens))).toEqual([])
    // This file is the test's own. It holds the text that the fake CLI printed.
    await rm(join(fixture.root, FAKE_CLAUDE_BEHAVIOR_FILE))
    const files = await filesWithProviderText(fixture.root)
    expect(files.scanned).toBeGreaterThan(5)
    expect(files.found).toEqual([])
  })
  it("keeps a prepared Claude preview readable but refuses a new model call", async () => {
    const fixture = await createNativeAaFixture({ maxCostUsd: 0.5 })
    roots.push(fixture.root)
    await prepareClaudeHarness(fixture.root, "CLAUDE_HARNESS_SENTINEL_ENGINE")
    const providerPolicy = createClaudePreviewProviderPolicy({
      selectedBaseUrl: "http://127.0.0.1:43123",
      allowedBaseUrls: ["http://127.0.0.1:43123"],
      endpointClass: "loopback_conformance",
    })
    const runner = createClaudePreviewRunner({
      model: EXAMPLE_MODEL,
      executable: fixture.plan.runner.executable,
      providerPolicy,
    })
    const alias = "claude-preview"
    const observedRequests: AnyNativeProcessRequest[] = []
    const createExecutor = claudePreviewExecutorFactory(
      "CLAUDE_HARNESS_SENTINEL_ENGINE",
      observedRequests,
    )
    const preparation = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias,
      plan: {
        schema: "goppi.baseline_discovery_plan_authoring.v2",
        plan_id: "claude-preview-plan",
        approved_draft: fixture.authored.draft.content_digest,
        backend: "native",
        runner,
        verifier: fixture.plan.verifier,
        resources: fixture.plan.resources,
        rollout_budget: {
          max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
          max_reported_cost_usd: 1,
          reported_cost_is_not_provider_billing_cap: true,
        },
        retention_profile: "verdict_only",
      },
      createExecutor,
    })
    const requestsBeforeExecute = observedRequests.length
    let credentialResolutions = 0
    await expect(
      executeBaselineDiscovery({
        projectRoot: fixture.root,
        alias,
        authorization: {
          schema: "goppi.baseline_execution_grant.v1",
          authorization_id: "claude-preview-grant",
          run_alias: alias,
          input_binding_digest: preparation.input_binding_digest,
          authorized_by: "baseline-test-reviewer",
          authorized_at: "2026-10-11T00:00:00.000Z",
          expires_at: "2026-10-12T00:00:00.000Z",
          max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
          max_reported_cost_usd: 1,
          reported_cost_is_not_provider_billing_cap: true,
        },
        now: new Date("2026-10-11T01:00:00.000Z"),
        createExecutor,
        resolveClaudeCredential: async () => {
          credentialResolutions += 1
          throw new Error("credential resolver must not run")
        },
      }),
    ).rejects.toThrow("BASELINE_DISCOVERY_INPUT_INVALID")
    expect(credentialResolutions).toBe(0)
    expect(observedRequests).toHaveLength(requestsBeforeExecute)
    expect(preparation.harness.reference).toMatchObject({
      schema: "goppi.native_harness_snapshot_bind.v2",
      source_leaf_relative: expect.stringMatching(/^\.goppi\/cache\/workspaces-v2\/[a-f0-9]{64}$/),
    })
    await expect(stat(join(fixture.root, ".goppi/workspaces"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    await expect(
      stat(join(fixture.root, `.goppi/baseline-discoveries/${alias}/grant-consumption.json`)),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses a Claude baseline command before reading its credential", async () => {
    const fixture = await createNativeAaFixture({ maxCostUsd: 0.5 })
    roots.push(fixture.root)
    await prepareClaudeHarness(fixture.root, "CLAUDE_HARNESS_SENTINEL_COMMAND")
    const executablePath = join(fixture.root, "claude-preview-fixture")
    const executableBody = fakeClaudeExecutable()
    await writeFile(executablePath, executableBody, { mode: 0o700 })
    await chmod(executablePath, 0o700)
    const runner = createClaudePreviewRunner({
      model: EXAMPLE_MODEL,
      executable: {
        path: executablePath,
        content_digest: `sha256:${createHash("sha256").update(executableBody).digest("hex")}`,
      },
      providerPolicy: createClaudePreviewProviderPolicy({
        selectedBaseUrl: "http://127.0.0.1:43123",
        allowedBaseUrls: ["http://127.0.0.1:43123"],
        endpointClass: "loopback_conformance",
      }),
    })
    const alias = "claude-command"
    const preparation = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias,
      plan: {
        schema: "goppi.baseline_discovery_plan_authoring.v2",
        plan_id: "claude-command-plan",
        approved_draft: fixture.authored.draft.content_digest,
        backend: "native",
        runner,
        verifier: fixture.plan.verifier,
        resources: fixture.plan.resources,
        rollout_budget: {
          max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
          max_reported_cost_usd: 1,
          reported_cost_is_not_provider_billing_cap: true,
        },
        retention_profile: "verdict_only",
      },
    })
    await writeFile(
      join(fixture.root, ".env"),
      "ANTHROPIC_API_KEY=goppi-offline-canary-not-a-real-key\nANTHROPIC_BASE_URL=http://127.0.0.1:43123\n",
      { mode: 0o600 },
    )
    const commandClock = Date.now()
    await writeFile(
      join(fixture.root, "claude-grant.json"),
      JSON.stringify({
        schema: "goppi.baseline_execution_grant.v1",
        authorization_id: "claude-command-grant",
        run_alias: alias,
        input_binding_digest: preparation.input_binding_digest,
        authorized_by: "baseline-test-reviewer",
        authorized_at: new Date(commandClock - 60_000).toISOString(),
        expires_at: new Date(commandClock + 60 * 60_000).toISOString(),
        max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
        max_reported_cost_usd: 1,
        reported_cost_is_not_provider_billing_cap: true,
      }),
      { mode: 0o600 },
    )
    const outcome = await createLocalCommandPort({})({
      schema: "goppi.command_request.v1",
      command: "baseline",
      args: ["execute", "--run", alias, "--authorization", "claude-grant.json"],
      format: "json",
      host: { kind: "cli", trusted: true, has_ui: false },
      system: {
        cwd: fixture.root,
        env: { ANTHROPIC_API_KEY: "ambient-must-not-be-used" },
        node_version: process.version,
        platform: process.platform,
      },
    })
    expect(outcome).toMatchObject({
      status: "refused",
      data: {
        failure_code: "BASELINE_DISCOVERY_INPUT_INVALID",
      },
    })
    expect(JSON.stringify(outcome)).not.toContain("goppi-offline-canary-not-a-real-key")
    expect(JSON.stringify(outcome)).not.toContain("ambient-must-not-be-used")
  })

  it("observes the pinned Claude version before preparation and rejects unsupported harnesses", async () => {
    const fixture = await createNativeAaFixture({ maxCostUsd: 0.5 })
    roots.push(fixture.root)
    const providerPolicy = createClaudePreviewProviderPolicy({
      selectedBaseUrl: "http://127.0.0.1:43123",
      allowedBaseUrls: ["http://127.0.0.1:43123"],
      endpointClass: "loopback_conformance",
    })
    const executablePath = join(fixture.root, "wrong-claude")
    const executableBody = "#!/bin/sh\nprintf '2.1.284 (Claude Code)\\n'\n"
    await writeFile(executablePath, executableBody, { mode: 0o700 })
    await chmod(executablePath, 0o700)
    const runner = createClaudePreviewRunner({
      model: EXAMPLE_MODEL,
      executable: {
        path: executablePath,
        content_digest: `sha256:${createHash("sha256").update(executableBody).digest("hex")}`,
      },
      providerPolicy,
    })
    const plan = claudeBaselinePlan(fixture, "wrong-version", runner)
    let executions = 0
    await expect(
      prepareBaselineDiscovery({
        projectRoot: fixture.root,
        alias: "unsupported-harness",
        plan,
        createExecutor: () => {
          executions += 1
          throw new Error("unsupported harness must refuse before process execution")
        },
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_INPUT_INVALID" })
    expect(executions).toBe(0)

    await prepareClaudeHarness(fixture.root, "CLAUDE_WRONG_VERSION_SENTINEL")
    await expect(
      prepareBaselineDiscovery({
        projectRoot: fixture.root,
        alias: "wrong-version",
        plan,
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_INPUT_INVALID" })
    await expect(
      stat(join(fixture.root, ".goppi/baseline-discoveries/wrong-version/preparation.json")),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("binds changed Claude harness content into the snapshot, prompt control, and launch identity", async () => {
    const fixture = await createNativeAaFixture({ maxCostUsd: 0.5 })
    roots.push(fixture.root)
    await prepareClaudeHarness(fixture.root, "CLAUDE_PROMPT_VERSION_ONE")
    const runner = createClaudePreviewRunner({
      model: EXAMPLE_MODEL,
      executable: fixture.plan.runner.executable,
      providerPolicy: createClaudePreviewProviderPolicy({
        selectedBaseUrl: "http://127.0.0.1:43123",
        allowedBaseUrls: ["http://127.0.0.1:43123"],
        endpointClass: "loopback_conformance",
      }),
    })
    const plan = claudeBaselinePlan(fixture, "prompt-binding", runner)
    const createExecutor = claudePreviewExecutorFactory("unused")
    const first = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias: "prompt-binding-one",
      plan,
      createExecutor,
    })
    await writeFile(
      join(fixture.root, "harness", "system-prompt.md"),
      "CLAUDE_PROMPT_VERSION_TWO\n",
    )
    const second = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias: "prompt-binding-two",
      plan,
      createExecutor,
    })
    if (
      first.schema !== "goppi.baseline_discovery_preparation.v2" ||
      second.schema !== "goppi.baseline_discovery_preparation.v2" ||
      first.runner_material.profile !== "claude_code_2_1_283_preview" ||
      second.runner_material.profile !== "claude_code_2_1_283_preview"
    )
      throw new Error("expected Claude preparation")
    expect(second.harness.reference.source_digest).not.toBe(first.harness.reference.source_digest)
    expect(second.runner_material.material.system_prompt_control.digest).not.toBe(
      first.runner_material.material.system_prompt_control.digest,
    )
    expect(second.runner_material.material.launch_profile_identity_digest).not.toBe(
      first.runner_material.material.launch_profile_identity_digest,
    )
    expect(second.runner_material.material.version_preflight.request.attempt_id).not.toBe(
      first.runner_material.material.version_preflight.request.attempt_id,
    )
    expect(second.runner_material.material.version_preflight.request).toMatchObject({
      schema: "goppi.native_process_request.v2",
      harness_snapshot: second.harness.reference,
    })
  })

  it("requires an existing data identity before any baseline-v2 cache or legacy workspace write", async () => {
    const fixture = await createNativeAaFixture({ maxCostUsd: 0.5 })
    roots.push(fixture.root)
    await prepareClaudeHarness(fixture.root, "CLAUDE_IDENTITY_REQUIRED")
    await rm(join(fixture.root, ".goppi/identity/data.json"))
    const runner = createClaudePreviewRunner({
      model: EXAMPLE_MODEL,
      executable: fixture.plan.runner.executable,
      providerPolicy: createClaudePreviewProviderPolicy({
        selectedBaseUrl: "http://127.0.0.1:43123",
        allowedBaseUrls: ["http://127.0.0.1:43123"],
        endpointClass: "loopback_conformance",
      }),
    })
    await expect(
      prepareBaselineDiscovery({
        projectRoot: fixture.root,
        alias: "identity-required-v2",
        plan: claudeBaselinePlan(fixture, "identity-required-v2", runner),
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_DATA_IDENTITY_REQUIRED" })
    await expect(stat(join(fixture.root, ".goppi/workspaces"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    await expect(stat(join(fixture.root, ".goppi/cache/workspaces-v2"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("refuses a missing v2 cache before grant consumption and rematerializes only on prepare retry", async () => {
    const fixture = await createNativeAaFixture({ maxCostUsd: 0.5 })
    roots.push(fixture.root)
    await prepareClaudeHarness(fixture.root, "CLAUDE_CACHE_REBUILD")
    const runner = createClaudePreviewRunner({
      model: EXAMPLE_MODEL,
      executable: fixture.plan.runner.executable,
      providerPolicy: createClaudePreviewProviderPolicy({
        selectedBaseUrl: "http://127.0.0.1:43123",
        allowedBaseUrls: ["http://127.0.0.1:43123"],
        endpointClass: "loopback_conformance",
      }),
    })
    const plan = claudeBaselinePlan(fixture, "cache-rebuild-v2", runner)
    const preparation = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias: "cache-rebuild-v2",
      plan,
      createExecutor: claudePreviewExecutorFactory("unused"),
    })
    const cachePath = join(fixture.root, preparation.harness.reference.source_leaf_relative)
    await rm(cachePath, { recursive: true })
    await expect(
      inspectBaselineDiscovery({ projectRoot: fixture.root, alias: "cache-rebuild-v2" }),
    ).resolves.toMatchObject({ state: "prepared", fresh_attempts_started_by_inspection: 0 })
    await expect(stat(cachePath)).rejects.toMatchObject({ code: "ENOENT" })
    let executorCalls = 0
    let credentialCalls = 0
    await expect(
      executeBaselineDiscovery({
        projectRoot: fixture.root,
        alias: "cache-rebuild-v2",
        authorization: baselineGrant(
          "cache-rebuild-v2",
          preparation.input_binding_digest,
          preparation.approved.explore_case_ids.length,
          1,
        ),
        now: new Date("2026-10-11T01:00:00.000Z"),
        createExecutor: () => {
          executorCalls += 1
          throw new Error("missing cache must refuse before executor creation")
        },
        resolveClaudeCredential: async () => {
          credentialCalls += 1
          return { ANTHROPIC_API_KEY: "offline-canary" }
        },
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_CACHE_MISSING" })
    expect(executorCalls).toBe(0)
    expect(credentialCalls).toBe(0)
    await expect(
      stat(
        join(fixture.root, ".goppi/baseline-discoveries/cache-rebuild-v2/grant-consumption.json"),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" })
    let prepareExecutorCalls = 0
    const retried = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias: "cache-rebuild-v2",
      plan,
      createExecutor: () => {
        prepareExecutorCalls += 1
        throw new Error("cache rematerialization must not rerun version preflight")
      },
    })
    expect(retried).toEqual(preparation)
    expect(prepareExecutorCalls).toBe(0)
    await expect(stat(cachePath)).resolves.toMatchObject({ mode: expect.any(Number) })
  })

  it("classifies missing canonical v2 graph or blob as invalid evidence, not disposable cache", async () => {
    const fixture = await createNativeAaFixture({ maxCostUsd: 0.5 })
    roots.push(fixture.root)
    await prepareClaudeHarness(fixture.root, "CLAUDE_CANONICAL_EVIDENCE")
    const runner = createClaudePreviewRunner({
      model: EXAMPLE_MODEL,
      executable: fixture.plan.runner.executable,
      providerPolicy: createClaudePreviewProviderPolicy({
        selectedBaseUrl: "http://127.0.0.1:43123",
        allowedBaseUrls: ["http://127.0.0.1:43123"],
        endpointClass: "loopback_conformance",
      }),
    })
    const alias = "canonical-evidence-v2"
    const preparation = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias,
      plan: claudeBaselinePlan(fixture, alias, runner),
      createExecutor: claudePreviewExecutorFactory("unused"),
    })
    if (preparation.schema !== "goppi.baseline_discovery_preparation.v2")
      throw new Error("expected v2 preparation")
    const reference = preparation.harness.reference
    const graphPath = join(
      fixture.root,
      ".goppi/records/native-workspace-graphs",
      `${reference.graph_digest.slice(7)}.json`,
    )
    const graphBytes = await readFile(graphPath)
    await rm(graphPath)
    const execute = () =>
      executeBaselineDiscovery({
        projectRoot: fixture.root,
        alias,
        authorization: baselineGrant(
          alias,
          preparation.input_binding_digest,
          preparation.approved.explore_case_ids.length,
          1,
        ),
        now: new Date("2026-10-11T01:00:00.000Z"),
        resolveClaudeCredential: async () => ({ ANTHROPIC_API_KEY: "offline-canary" }),
      })
    await expect(execute()).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" })
    await writeFile(graphPath, graphBytes, { mode: 0o600 })
    const binding = JSON.parse(
      await readFile(
        join(
          fixture.root,
          ".goppi/records/native-workspace-bindings",
          `${reference.materialization_binding_digest.slice(7)}.json`,
        ),
        "utf8",
      ),
    )
    const raw = binding.objects[0]?.raw_blob_sha256
    if (typeof raw !== "string") throw new Error("missing blob claim")
    await rm(join(fixture.root, ".goppi/objects/sha256", `${raw.slice(7)}.blob`))
    await expect(execute()).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" })
    await expect(
      stat(join(fixture.root, `.goppi/baseline-discoveries/${alias}/grant-consumption.json`)),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("executes a Pi baseline-v2 runner and verifier from the content-addressed cache", async () => {
    const fixture = await createNativeAaFixture({ maxCostUsd: 0.5 })
    roots.push(fixture.root)
    const identity = await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR)
    const alias = "pi-cache-v2"
    const plan = {
      schema: "goppi.baseline_discovery_plan_authoring.v2" as const,
      plan_id: "pi-cache-v2-plan",
      approved_draft: fixture.authored.draft.content_digest,
      backend: "native" as const,
      runner: {
        profile: "pi_1_8_0" as const,
        executable: fixture.plan.runner.executable,
        profile_identity_digest: identity.base_profile_identity_digest,
        provider: "openai_compatible" as const,
        endpoint: "https://models.example.com/v1",
        model: "example-model-1" as const,
        ordinary_environment_names: [],
        credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"] as ["EXAMPLE_PROVIDER_API_KEY"],
        pi_resources: { extension_entrypoints: [] },
        declared_model: exampleDeclaredModel(),
      },
      verifier: fixture.plan.verifier,
      resources: fixture.plan.resources,
      rollout_budget: {
        max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
        max_reported_cost_usd: 1,
        reported_cost_is_not_provider_billing_cap: true as const,
      },
      retention_profile: "audit_private" as const,
    }
    const preparation = await prepareBaselineDiscovery({ projectRoot: fixture.root, alias, plan })
    const observedRequests: AnyNativeProcessRequest[] = []
    const createExecutor: typeof nativeExecutor.createLocalNativeExecutor = (config) => {
      const delegate = nativeExecutor.createLocalNativeExecutor(config)
      return {
        ...delegate,
        execute: async (request, options) => {
          observedRequests.push(request)
          if (request.operation !== "runner") return delegate.execute(request, options)
          const answer = String(JSON.parse(request.stdin.content).answer)
          const stdout = piSuccessStream(answer)
          options?.onStdoutChunk?.(new TextEncoder().encode(stdout), "100")
          return completedObservation(request, stdout)
        },
      }
    }
    const result = await executeBaselineDiscovery({
      projectRoot: fixture.root,
      alias,
      authorization: baselineGrant(
        alias,
        preparation.input_binding_digest,
        preparation.approved.explore_case_ids.length,
        1,
      ),
      now: new Date("2026-10-11T01:00:00.000Z"),
      createExecutor,
      resolvePrivateEnvironment: async () => ({ EXAMPLE_PROVIDER_API_KEY: "offline-pi-canary" }),
    })
    expect(result).toMatchObject({
      schema: "goppi.baseline_discovery_result.v2",
      runner_profile: "pi_1_8_0",
      support_scope: "existing_pi",
      status: "complete",
      observed_true: preparation.approved.explore_case_ids.length,
    })
    expect(
      observedRequests.every((request) => request.schema === "goppi.native_process_request.v2"),
    ).toBe(true)
    expect(
      observedRequests.every(
        (request) =>
          request.harness_snapshot.source_leaf_relative.includes("/.goppi/cache/") === false,
      ),
    ).toBe(true)
    expect(
      observedRequests.every((request) =>
        request.harness_snapshot.source_leaf_relative.startsWith(".goppi/cache/workspaces-v2/"),
      ),
    ).toBe(true)
    await expect(stat(join(fixture.root, ".goppi/workspaces"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  /**
   * Six tasks, the second session times out before any assistant message completed,
   * so its cost is unknown and no further session starts. The first session had finished: it
   * must be graded, counted, and present in the export. Grading starts no model session.
   */
  it("grades the session that finished when a later one leaves the cost unknown", async () => {
    const stopped = await piBaselineStoppedByUnknownCost("pi-stopped-early")
    const { result, fixture, alias } = stopped
    expect(stopped.operations).toEqual(["runner", "runner", "verifier"])
    expect(result).toMatchObject({
      schema: "goppi.baseline_discovery_result.v2",
      status: "partial",
      terminal_reason: "partial",
      stop: { cause: "cost_unknown" },
      planned_cases: 6,
      observed_cases: 2,
      observed_true: 1,
      observed_false: 1,
      missing: 4,
      fresh_runner_attempts_started: 2,
      runner_reported_cost_usd: 0.000_022_2,
      cost_is_lower_bound: true,
    })
    // A partial run never carries the completed-arm evidence bundle.
    expect("baseline_evidence" in result).toBe(false)

    const view = await inspectBaselineDiscovery({ projectRoot: fixture.root, alias })
    expect(view).toMatchObject({ state: "partial", resume_possible: false })
    expect(view.result).toEqual(result)

    const executed = createBaselineExecuteOutput(result, undefined)
    const inspected = createBaselineInspectOutput(view)
    for (const output of [executed, inspected]) {
      expect(output).toMatchObject({
        stop: {
          cause: "cost_unknown",
          explanation: expect.stringContaining("cost is unknown"),
          next_step: expect.stringContaining("new alias"),
        },
      })
      const human = renderBaselineDiscovery(output)
      expect(human).toContain("Cases: 6 planned; 2 observed; 1 passed; 1 failed; 4 missing.")
      expect(human).toContain("Why it stopped: ")
      expect(human).toContain("cost is unknown")
      expect(human).toContain("What you can do: ")
      expect(human).toContain("The grades of sessions that finished before the stop are kept")
      expect(human).toContain("do not compute a rate from the observed rows")
    }

    const output = join(await mkdtemp(join(tmpdir(), "goppi-baseline-stopped-")), "exchange")
    roots.push(join(output, ".."))
    await exportBaselineDiscoveryV2({
      projectRoot: fixture.root,
      alias,
      outputRoot: output,
      generatedAt: "2026-10-11T12:00:00.000Z",
    })
    const rows = (await readFile(join(output, "rows.jsonl"), "utf8"))
      .trimEnd()
      .split("\n")
      .map((line) => BaselineCaseExchangeRowV2Schema.parse(JSON.parse(line)))
    const statusByCase = new Map(rows.map((row) => [row.case_id, row.outcome.primary_status]))
    expect(rows).toHaveLength(6)
    expect(statusByCase.get(stopped.sessionCaseIds[0] ?? "")).toBe("observed_true")
    expect(statusByCase.get(stopped.sessionCaseIds[1] ?? "")).toBe("observed_false")
    expect(rows.filter((row) => row.outcome.primary_status === "missing")).toHaveLength(4)

    // The cause is bound to the run it describes: the budget cause needs the budget stop, a
    // complete run names no cause, and an unknown cause is refused.
    for (const invalid of [
      { ...result, stop: { cause: "rollout_budget" } },
      { ...result, terminal_reason: "budget" },
      { ...result, status: "complete", terminal_reason: "completed" },
    ]) {
      const parsed = AnyBaselineDiscoveryResultSchema.safeParse(invalid)
      expect(parsed.success).toBe(false)
      expect(JSON.stringify(parsed.error?.issues)).toContain("baseline discovery stop mismatch")
    }
    expect(
      AnyBaselineDiscoveryResultSchema.safeParse({ ...result, stop: { cause: "anything" } })
        .success,
    ).toBe(false)

    // The same result without the `stop` key, sealed again: it reads back byte for byte, and its
    // output is what it was. A record that 0.0.5 itself wrote is read in the test below.
    const key = await loadLocalIntegrityKey(fixture.root, { create: false })
    const {
      stop: _stop,
      content_digest: _digest,
      authentication_tag: _tag,
      ...legacy
    } = result as typeof result & { stop?: unknown }
    const sealed = sealBaselineResult(legacy as Parameters<typeof sealBaselineResult>[0], key)
    expect("stop" in sealed).toBe(false)
    const bytes = `${canonicalJson(sealed)}\n`
    const reread = AnyBaselineDiscoveryResultSchema.parse(JSON.parse(bytes))
    expect(`${canonicalJson(reread)}\n`).toBe(bytes)
    expect(createBaselineExecuteOutput(reread, undefined)).not.toHaveProperty("stop")
    const legacyHuman = renderBaselineDiscovery(createBaselineExecuteOutput(reread, undefined))
    expect(legacyHuman).toContain("Stop reason: partial. Missing outcomes are not passes")
    expect(legacyHuman).not.toContain("Why it stopped")
    await rm(join(fixture.root, ".goppi/baseline-discoveries", alias, "result.json"))
    await writeFile(
      join(fixture.root, ".goppi/baseline-discoveries", alias, "result.json"),
      bytes,
      {
        mode: 0o600,
      },
    )
    const legacyView = await inspectBaselineDiscovery({ projectRoot: fixture.root, alias })
    expect(legacyView.result).toEqual(sealed)
  })

  /**
   * `tests/fixtures/stopped-baseline-0.0.6/result.json.raw` is the result that the released 0.0.6
   * sealed: a session finished before the run stopped at its limit, and 0.0.6 did not grade it.
   */
  it("does not grade the finished session of a 0.0.6 record again, and it still measured nothing", async () => {
    const fixture = join(import.meta.dirname, "../fixtures/stopped-baseline-0.0.6")
    const bytes = await readFile(join(fixture, "result.json.raw"), "utf8")
    const key = Buffer.from(
      (await readFile(join(fixture, "integrity-key.hex"), "utf8")).trim(),
      "hex",
    )
    const result = verifyBaselineResult(JSON.parse(bytes), key)
    expect(`${canonicalJson(result)}\n`).toBe(bytes)
    expect(result).toMatchObject({ status: "partial", observed_cases: 0, missing: 6 })
    expect(result).not.toHaveProperty("stop")
    const output = createBaselineExecuteOutput(result, undefined)
    expect(output).not.toHaveProperty("stop")
    // A failure of a finished run ends the command with exit code 3.
    expect(baselineRunFailure(result)).toMatchObject({ failure_code: "RUN_MEASURED_NOTHING" })
    expect(renderBaselineDiscovery(output)).toContain(
      "Cases: 6 planned; 0 observed; 0 passed; 0 failed; 6 missing.",
    )
    // Without an observed case there is no rate to warn about.
    expect(renderBaselineDiscovery(output)).not.toContain("do not compute a rate")
  })

  /**
   * `tests/fixtures/stopped-baseline-0.0.5/result.json.raw` is the result that goppi 0.0.5 sealed
   * for the scenario above. It graded no session of the stopped run and has no `stop` key.
   */
  it("reads a stopped baseline result sealed by 0.0.5, which names no cause, byte for byte", async () => {
    const fixture = join(import.meta.dirname, "../fixtures/stopped-baseline-0.0.5")
    const bytes = await readFile(join(fixture, "result.json.raw"), "utf8")
    const key = Buffer.from(
      (await readFile(join(fixture, "integrity-key.hex"), "utf8")).trim(),
      "hex",
    )
    const result = verifyBaselineResult(JSON.parse(bytes), key)
    expect("stop" in result).toBe(false)
    // The stored file is the canonical form of what was read: nothing was added or defaulted.
    expect(`${canonicalJson(result)}\n`).toBe(bytes)
    const { content_digest: digest, authentication_tag: tag, ...payload } = result
    expect(sealBaselineResult(payload, key)).toMatchObject({
      content_digest: digest,
      authentication_tag: tag,
    })
    // What 0.0.5 stored: the finished first session is not graded, and only the session that
    // reached its time limit has an outcome.
    expect(result).toMatchObject({
      status: "partial",
      terminal_reason: "partial",
      planned_cases: 6,
      observed_cases: 1,
      observed_true: 0,
      observed_false: 1,
      missing: 5,
    })
    const output = createBaselineExecuteOutput(result, undefined)
    expect(output).not.toHaveProperty("stop")
    const human = renderBaselineDiscovery(output)
    expect(human).toContain("Cases: 6 planned; 1 observed; 0 passed; 1 failed; 5 missing.")
    expect(human).toContain("Stop reason: partial. Missing outcomes are not passes")
    expect(human).not.toContain("Why it stopped")
  })

  it("prepares and executes approved explore cases without proposal or confirm access", async () => {
    const value = await setup()
    expect(value.preparation).toMatchObject({
      alias: value.alias,
      confirmation_case_access: false,
      paired_effect_available: false,
      model_contacted: false,
      approved: { explore_case_ids: value.approved.partition.explore_case_ids },
    })

    const result = await executeBaselineDiscovery({
      projectRoot: value.root,
      alias: value.alias,
      authorization: value.grant,
      now: new Date("2026-10-11T01:00:00.000Z"),
    })
    expect(result).toMatchObject({
      status: "complete",
      terminal_reason: "completed",
      planned_cases: value.approved.partition.explore_case_ids.length,
      observed_cases: value.approved.partition.explore_case_ids.length,
      observed_true: value.approved.partition.explore_case_ids.length,
      observed_false: 0,
      missing: 0,
      confirmation_case_access: false,
      paired_effect_available: false,
    })
    expect(result.fresh_runner_attempts_started).toBe(
      value.approved.partition.explore_case_ids.length,
    )
    const evidence = VerifierEvidenceBundleSchema.parse(result.baseline_evidence)
    const malformed = evidence.outcomes[0]
    const laterInfra = evidence.outcomes[1]
    if (malformed === undefined || laterInfra === undefined)
      throw new Error("expected two baseline outcomes")
    expect(
      summarizeBaselineOutcomes([
        {
          ...malformed,
          outcome: { kind: "indeterminate", reason: "agent_answer", detail: "answer_malformed" },
        },
        { ...laterInfra, outcome: { kind: "indeterminate", reason: "verifier_infra" } },
        { ...laterInfra, outcome: { kind: "unknown", reason: "agent_budget" } },
      ]),
    ).toEqual({ observedTrue: 0, observedFalse: 2, observedCases: 2 })

    const view = await inspectBaselineDiscovery({ projectRoot: value.root, alias: value.alias })
    expect(view).toMatchObject({
      state: "complete",
      model_contacted_by_inspection: false,
      fresh_attempts_started_by_inspection: 0,
      resume_possible: false,
      confirmation_case_access: false,
      paired_effect_available: false,
    })
    expect(
      await executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
        now: new Date("2026-10-11T01:00:00.000Z"),
      }),
    ).toEqual(result)
  })

  it("rejects expired grants before consuming them", async () => {
    const value = await setup("expired")
    await expect(
      executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
        now: new Date("2026-10-13T00:00:00.000Z"),
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_AUTHORIZATION_EXPIRED" })
    await expect(
      stat(join(value.root, ".goppi/baseline-discoveries/expired/grant-consumption.json")),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses changed preparation input under an existing alias", async () => {
    const value = await setup("identity")
    await expect(
      prepareBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        plan: {
          ...value.plan,
          rollout_budget: {
            ...value.plan.rollout_budget,
            max_reported_cost_usd: 0.01,
          },
        },
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_IDENTITY_CONFLICT" })
  })

  it("finishes an identical retry after plan-only publication", async () => {
    const value = await setup("plan-prefix")
    const directory = join(value.root, ".goppi/baseline-discoveries/plan-prefix")
    await rm(join(directory, "preparation.json"))
    await mkdir(join(directory, "activity-owners"), { recursive: true, mode: 0o700 })
    await mkdir(join(directory, "activity-reconciliations/00000000"), {
      recursive: true,
      mode: 0o700,
    })
    await mkdir(join(directory, "verifier-controls/empty-suite"), {
      recursive: true,
      mode: 0o700,
    })
    await expect(
      inspectBaselineDiscovery({ projectRoot: value.root, alias: value.alias }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_NOT_PREPARED" })
    await expect(
      readAuthenticatedBaselineDiscoveryControlRecords({
        projectRoot: value.root,
        alias: value.alias,
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_NOT_PREPARED" })
    await expect(
      prepareBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        plan: value.plan,
      }),
    ).resolves.toEqual(value.preparation)
  })

  it("rejects a missing preparation when authenticated grant consumption remains", async () => {
    const value = await setup("lost-preparation")
    const create = vi.spyOn(nativeExecutor, "createLocalNativeExecutor").mockImplementation(() => {
      throw new Error("fixture dispatch boundary")
    })
    await expect(
      executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
        now: new Date("2026-10-11T01:00:00.000Z"),
      }),
    ).rejects.toThrow("fixture dispatch boundary")
    expect(create).toHaveBeenCalledTimes(1)
    const directory = join(value.root, ".goppi/baseline-discoveries/lost-preparation")
    const consumptionBefore = await readFile(join(directory, "grant-consumption.json"))
    await rm(join(directory, "preparation.json"))
    create.mockClear()

    const expectedFailure = { code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" }
    await expect(
      inspectBaselineDiscovery({ projectRoot: value.root, alias: value.alias }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
      }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      loadAuthenticatedPreparedBaselineDiscoverySource({
        projectRoot: value.root,
        alias: value.alias,
      }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      readAuthenticatedBaselineDiscoveryControlRecords({
        projectRoot: value.root,
        alias: value.alias,
      }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      prepareBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        plan: value.plan,
      }),
    ).rejects.toMatchObject(expectedFailure)

    expect(create).not.toHaveBeenCalled()
    await expect(stat(join(directory, "preparation.json"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    expect(await readFile(join(directory, "grant-consumption.json"))).toEqual(consumptionBefore)
  })

  it("rejects preparation without its plan rather than treating the alias as unprepared", async () => {
    const value = await setup("lost-plan")
    const directory = join(value.root, ".goppi/baseline-discoveries/lost-plan")
    const preparationBefore = await readFile(join(directory, "preparation.json"))
    await rm(join(directory, "plan.json"))
    const expectedFailure = { code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" }

    await expect(
      inspectBaselineDiscovery({ projectRoot: value.root, alias: value.alias }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
      }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      loadAuthenticatedPreparedBaselineDiscoverySource({
        projectRoot: value.root,
        alias: value.alias,
      }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      prepareBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        plan: value.plan,
      }),
    ).rejects.toMatchObject(expectedFailure)

    expect(await readFile(join(directory, "preparation.json"))).toEqual(preparationBefore)
    await expect(stat(join(directory, "plan.json"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("rejects a result whose required grant-consumption record is absent", async () => {
    const value = await setup("result-without-consumption")
    const key = await loadLocalIntegrityKey(value.root, { create: false })
    const store = createBaselineDiscoveryStore({
      projectRoot: value.root,
      alias: value.alias,
      key,
      budget: { remainingBytes: 64 * 1024 * 1024 },
    })
    const result = sealBaselineResult(
      {
        schema: "goppi.baseline_discovery_result.v1",
        alias: value.alias,
        run_id: `sha256:${"1".repeat(64)}`,
        plan_digest: value.preparation.plan_digest,
        preparation_digest: value.preparation.content_digest,
        grant_consumption_digest: `sha256:${"2".repeat(64)}`,
        status: "partial",
        terminal_reason: "partial",
        planned_cases: 1,
        observed_cases: 0,
        observed_true: 0,
        observed_false: 0,
        missing: 1,
        fresh_runner_attempts_started: 0,
        pi_reported_cost_usd: 0,
        cost_is_lower_bound: false,
        observation_refs: [],
        confirmation_case_access: false,
        paired_effect_available: false,
      },
      key,
    )
    await store.writeResult(result)

    const expectedFailure = { code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" }
    await expect(
      inspectBaselineDiscovery({ projectRoot: value.root, alias: value.alias }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      readAuthenticatedBaselineDiscoveryControlRecords({
        projectRoot: value.root,
        alias: value.alias,
      }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
      }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      loadAuthenticatedPreparedBaselineDiscoverySource({
        projectRoot: value.root,
        alias: value.alias,
      }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      prepareBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        plan: value.plan,
      }),
    ).rejects.toMatchObject(expectedFailure)
  })

  it("rejects plan-only recovery when authenticated activity history remains", async () => {
    const value = await setup("lost-preparation-activity")
    const key = await loadLocalIntegrityKey(value.root, { create: false })
    const activity = await acquireBaselineActivity({
      projectRoot: value.root,
      alias: value.alias,
      key,
      budget: { remainingBytes: 64 * 1024 * 1024 },
      preparationDigest: value.preparation.content_digest,
      inputBindingDigest: value.preparation.input_binding_digest,
      operation: "execute_baseline",
    })
    await activity.release({
      basis: "owner_completed",
      closureDigest: `sha256:${"a".repeat(64)}`,
    })
    const directory = join(value.root, ".goppi/baseline-discoveries/lost-preparation-activity")
    const activityBefore = await readFile(join(directory, "activity-owners/00000000-reserved.json"))
    await rm(join(directory, "preparation.json"))
    const expectedFailure = { code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" }
    const createExecutor = vi.fn(() => {
      throw new Error("invalid historical state must not construct an executor")
    })

    await expect(
      inspectBaselineDiscovery({ projectRoot: value.root, alias: value.alias }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      readAuthenticatedBaselineDiscoveryControlRecords({
        projectRoot: value.root,
        alias: value.alias,
      }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      loadAuthenticatedPreparedBaselineDiscoverySource({
        projectRoot: value.root,
        alias: value.alias,
      }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
        createExecutor,
      }),
    ).rejects.toMatchObject(expectedFailure)
    await expect(
      prepareBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        plan: value.plan,
      }),
    ).rejects.toMatchObject(expectedFailure)

    expect(createExecutor).not.toHaveBeenCalled()
    await expect(stat(join(directory, "preparation.json"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    expect(await readFile(join(directory, "activity-owners/00000000-reserved.json"))).toEqual(
      activityBefore,
    )
  })

  it("rejects plan-only recovery when only authenticated reconciliation history remains", async () => {
    const value = await setup("lost-preparation-reconciliation")
    const key = await loadLocalIntegrityKey(value.root, { create: false })
    const budget = { remainingBytes: 64 * 1024 * 1024 }
    const store = createBaselineActivityStore({
      projectRoot: value.root,
      alias: value.alias,
      key,
      budget,
    })
    const attestation = sealBaselineActivityAttestation(
      {
        schema: "goppi.baseline_activity_attestation.v1",
        attestation_id: "reconciliation-loss-attestation",
        run_alias: value.alias,
        operation: "execute_baseline",
        suite_id: null,
        preparation_digest: value.preparation.content_digest,
        intent_digest: null,
        admission_reservation_digest: `sha256:${"b".repeat(64)}`,
        admission_generation: 0,
        attestation_generation: 0,
        activity_state_digest: `sha256:${"c".repeat(64)}`,
        reconciliation_target_digest: `sha256:${"d".repeat(64)}`,
        operator_id: "baseline-test-operator",
        attested_at: "2026-10-11T02:00:00.000Z",
        decision: "attested_quiescent",
        statement: BASELINE_ACTIVITY_STATEMENTS.execute_baseline,
      },
      key,
    )
    const result = sealBaselineActivityReconciliationResult(
      {
        schema: "goppi.baseline_activity_reconciliation_result.v1",
        action: "baseline_reconcile_activity",
        alias: value.alias,
        operation: "execute_baseline",
        suite_id: null,
        preparation_digest: value.preparation.content_digest,
        admission_generation: 0,
        attestation_generation: 0,
        admission_reservation_digest: attestation.admission_reservation_digest,
        attestation_digest: attestation.content_digest,
        activity_state_digest: attestation.activity_state_digest,
        reconciliation_target_digest: attestation.reconciliation_target_digest,
        reconciliation_status: "preconsumption_operator_attested",
        grant_consumed: false,
        baseline_dispatch_started: false,
        native_state_mutated: false,
        authority_granted: false,
      },
      key,
    )
    await store.writeAttestation(attestation)
    await store.writeReconciliationResult(result)
    const directory = join(
      value.root,
      ".goppi/baseline-discoveries/lost-preparation-reconciliation",
    )
    const resultPath = join(directory, "activity-reconciliations/00000000/0000-result.json")
    const resultBefore = await readFile(resultPath)
    const racingStore = createBaselineActivityStore({
      projectRoot: value.root,
      alias: value.alias,
      key,
      budget: { remainingBytes: 64 * 1024 * 1024 },
      publicationTestHooks: {
        onReconciliationNamesListed: async ({ names }) => {
          if (names.includes("0000-result.json")) await rm(resultPath)
        },
      },
    })
    await expect(racingStore.readReconciliationHistory()).rejects.toThrow(
      "BASELINE_ACTIVITY_HISTORY_INVALID",
    )
    await writeFile(resultPath, resultBefore, { mode: 0o600 })
    await rm(join(directory, "preparation.json"))

    await expect(
      inspectBaselineDiscovery({ projectRoot: value.root, alias: value.alias }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" })
    await expect(stat(join(directory, "preparation.json"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    expect(await readFile(resultPath)).toEqual(resultBefore)
  })

  it.each([
    ["matching", false],
    ["conflicting", true],
  ] as const)(
    "validates activity witness input binding against a preparation that reappears during the probe (%s)",
    async (_label, conflict) => {
      const value = await setup(`reread-${_label}-activity`)
      const key = await loadLocalIntegrityKey(value.root, { create: false })
      const directory = join(value.root, `.goppi/baseline-discoveries/${value.alias}`)
      const preparationPath = join(directory, "preparation.json")
      const preparationBytes = await readFile(preparationPath)
      await acquireBaselineActivity({
        projectRoot: value.root,
        alias: value.alias,
        key,
        budget: { remainingBytes: 64 * 1024 * 1024 },
        preparationDigest: value.preparation.content_digest,
        inputBindingDigest: conflict
          ? `sha256:${"e".repeat(64)}`
          : value.preparation.input_binding_digest,
        operation: "execute_baseline",
      })
      await rm(preparationPath)
      const readHistory = baselineActivityAdmission.readBaselineActivityHistory
      const historySpy = vi
        .spyOn(baselineActivityAdmission, "readBaselineActivityHistory")
        .mockImplementation(async (input) => {
          const witnesses = await readHistory(input)
          await writeFile(preparationPath, preparationBytes, { mode: 0o600 })
          return witnesses
        })
      const readControls = readAuthenticatedBaselineDiscoveryControlRecords({
        projectRoot: value.root,
        alias: value.alias,
      })

      if (conflict) {
        await expect(readControls).rejects.toMatchObject({
          code: "BASELINE_DISCOVERY_ARTIFACT_INVALID",
        })
      } else {
        await expect(readControls).resolves.toMatchObject({
          preparation: { content_digest: value.preparation.content_digest },
        })
      }
      expect(historySpy).toHaveBeenCalledTimes(1)
      expect(await readFile(preparationPath)).toEqual(preparationBytes)
    },
  )

  it("does not discard a sibling-history failure when preparation reappears during reread", async () => {
    const value = await setup("reread-invalid-history")
    const directory = join(value.root, `.goppi/baseline-discoveries/${value.alias}`)
    const preparationPath = join(directory, "preparation.json")
    const preparationBytes = await readFile(preparationPath)
    await rm(preparationPath)
    const historySpy = vi
      .spyOn(baselineActivityAdmission, "readBaselineActivityHistory")
      .mockImplementation(async () => {
        await writeFile(preparationPath, preparationBytes, { mode: 0o600 })
        throw new Error("BASELINE_ACTIVITY_HISTORY_INVALID")
      })

    await expect(
      readAuthenticatedBaselineDiscoveryControlRecords({
        projectRoot: value.root,
        alias: value.alias,
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" })
    expect(historySpy).toHaveBeenCalledTimes(1)
    expect(await readFile(preparationPath)).toEqual(preparationBytes)
  })

  it("rejects authenticated control artifacts copied between aliases", async () => {
    const first = await setup("alias-a")
    const second = await prepareBaselineDiscovery({
      projectRoot: first.root,
      alias: "alias-b",
      plan: { ...first.plan, plan_id: "alias-b-plan" },
    })
    expect(second.alias).toBe("alias-b")
    const source = join(first.root, ".goppi/baseline-discoveries/alias-a/preparation.json")
    const target = join(first.root, ".goppi/baseline-discoveries/alias-b/preparation.json")
    await rm(target)
    await copyFile(source, target)
    await expect(
      inspectBaselineDiscovery({ projectRoot: first.root, alias: "alias-b" }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_IDENTITY_CONFLICT" })
  })

  it("refuses full trace retention until raw runner streams are bound", async () => {
    const value = await createNativeAaFixture()
    roots.push(value.root)
    await expect(
      prepareBaselineDiscovery({
        projectRoot: value.root,
        alias: "full-trace",
        plan: {
          schema: "goppi.baseline_discovery_plan_authoring.v1",
          plan_id: "full-trace",
          approved_draft: value.authored.draft.content_digest,
          backend: "native",
          runner: value.plan.runner,
          verifier: value.plan.verifier,
          resources: value.plan.resources,
          rollout_budget: {
            max_fresh_runner_attempts: value.approved.partition.explore_case_ids.length,
            max_reported_cost_usd: 0,
            reported_cost_is_not_provider_billing_cap: true,
          },
          retention_profile: "full_trace_private",
        },
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_INPUT_INVALID" })
    await expect(stat(join(value.root, ".goppi/baseline-discoveries"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("consumes a bound grant before dispatch and never retries an unknown outcome", async () => {
    const value = await setup("unknown")
    const create = vi.spyOn(nativeExecutor, "createLocalNativeExecutor").mockImplementation(() => {
      throw new Error("fixture dispatch boundary")
    })
    await expect(
      executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
        now: new Date("2026-10-11T01:00:00.000Z"),
      }),
    ).rejects.toThrow("fixture dispatch boundary")
    expect(create).toHaveBeenCalledTimes(1)
    const view = await inspectBaselineDiscovery({ projectRoot: value.root, alias: value.alias })
    expect(view).toMatchObject({
      state: "dispatch_recorded_activity_unknown",
      resume_possible: false,
    })
    create.mockClear()
    await expect(
      executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
        now: new Date("2026-10-11T01:01:00.000Z"),
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_ALREADY_CONSUMED" })
    expect(create).not.toHaveBeenCalled()
  })

  it("surfaces bounded checkpoint metadata when a later runner crashes", async () => {
    const value = await setup("checkpoint-crash", "audit_private")
    const original = nativeExecutor.createLocalNativeExecutor
    let runners = 0
    await expect(
      executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
        now: new Date("2026-10-11T01:00:00.000Z"),
        createExecutor: (options) => {
          const executor = original(options)
          return {
            ...executor,
            execute: async (request, executionOptions) => {
              if (request.operation === "conformance" && ++runners === 2)
                throw new Error("fixture crash after first settled answer")
              return executor.execute(request, executionOptions)
            },
          }
        },
      }),
    ).rejects.toThrow("fixture crash after first settled answer")
    const inspected = await inspectBaselineDiscovery({
      projectRoot: value.root,
      alias: value.alias,
    })
    expect(inspected).toMatchObject({
      state: "dispatch_recorded_activity_unknown",
      pending_answers: {
        authenticity: "content_digest_only",
        scorable: false,
        inventory_complete: true,
        items: [
          {
            case_id: value.approved.partition.explore_case_ids[0],
            answer_availability: "private_object",
            verifier_status: "not_recorded",
            completion_status: "not_published",
          },
        ],
      },
    })
    expect(JSON.stringify(inspected)).not.toContain("answer:aa-case")

    const pending = PendingBaselineAnswerMetadataListSchema.parse(
      (inspected as { pending_answers: unknown }).pending_answers,
    )
    const answerDigest = pending.items[0]?.answer_digest
    if (answerDigest === undefined) throw new Error("expected settled answer metadata")
    await rm(
      join(
        value.root,
        ".goppi/observations/private/objects/sha256",
        `${answerDigest.slice("sha256:".length)}.json`,
      ),
    )
    const afterLoss = await inspectBaselineDiscovery({
      projectRoot: value.root,
      alias: value.alias,
    })
    expect(afterLoss).toMatchObject({
      state: "dispatch_recorded_activity_unknown",
      pending_answers: {
        inventory_complete: false,
        reason_codes: ["invalid_entry"],
        items: [],
      },
    })
  })

  it("allows only one concurrent dispatch for the same grant", async () => {
    const value = await setup("concurrent")
    const original = nativeExecutor.createLocalNativeExecutor
    let runnerDispatches = 0
    const createExecutor: typeof nativeExecutor.createLocalNativeExecutor = (options) => {
      const executor = original(options)
      return {
        ...executor,
        execute: async (request, executionOptions) => {
          if (request.operation === "conformance") runnerDispatches += 1
          return executor.execute(request, executionOptions)
        },
      }
    }
    const execute = (now: string) =>
      executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
        now: new Date(now),
        createExecutor,
      })
    const settled = await Promise.allSettled([
      execute("2026-10-11T01:00:00.000Z"),
      execute("2026-10-11T01:00:01.000Z"),
    ])
    expect(settled.filter((entry) => entry.status === "fulfilled")).toHaveLength(1)
    const rejected = settled.find((entry) => entry.status === "rejected")
    expect(rejected).toMatchObject({
      status: "rejected",
      reason: { code: "BASELINE_DISCOVERY_ALREADY_CONSUMED" },
    })
    expect(runnerDispatches).toBe(value.approved.partition.explore_case_ids.length)
  })

  it("refuses a grant before its authorization time without consuming it", async () => {
    const value = await setup("not-yet-authorized")
    await expect(
      executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
        now: new Date("2026-10-10T23:59:59.000Z"),
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_AUTHORIZATION_INVALID" })
    await expect(
      stat(join(value.root, `.goppi/baseline-discoveries/${value.alias}/grant-consumption.json`)),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("validates the frozen snapshot before consuming a grant", async () => {
    const value = await setup("damaged-prerequisite")
    const file = value.preparation.harness.files[0]
    if (file === undefined) throw new Error("expected frozen harness file")
    const target = join(
      value.root,
      value.preparation.harness.reference.source_leaf_relative,
      file.path.slice("harness/".length),
    )
    await chmod(target, 0o600)
    await writeFile(target, "damaged frozen harness\n")
    await chmod(target, 0o400)
    await expect(
      executeBaselineDiscovery({
        projectRoot: value.root,
        alias: value.alias,
        authorization: value.grant,
        now: new Date("2026-10-11T01:00:00.000Z"),
      }),
    ).rejects.toThrow()
    await expect(
      stat(join(value.root, `.goppi/baseline-discoveries/${value.alias}/grant-consumption.json`)),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses a case cost limit of 0 before it stores a run of a model that has a price", async () => {
    const fixture = await createNativeAaFixture({ maxCostUsd: 0 })
    roots.push(fixture.root)
    await enrollProjectDataIdentity(fixture.root)
    await expect(
      prepareBaselineDiscovery({
        projectRoot: fixture.root,
        alias: "case-limit",
        plan: await pricedPiPlan(fixture),
      }),
    ).rejects.toMatchObject({
      code: "CASE_COST_LIMIT_REQUIRED",
      message: expect.stringContaining("discard every paid answer"),
    })
    await expect(
      stat(join(fixture.root, ".goppi/baseline-discoveries/case-limit")),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("does not consume a valid Pi grant when credentials are unavailable or malformed", async () => {
    const fixture = await createNativeAaFixture({ maxCostUsd: 1 })
    roots.push(fixture.root)
    const alias = "missing-credential"
    const plan = await pricedPiPlan(fixture)
    await enrollProjectDataIdentity(fixture.root)
    const preparation = await prepareBaselineDiscovery({
      projectRoot: fixture.root,
      alias,
      plan,
    })
    expect(await readdir(join(fixture.root, ".goppi/identity/logical-profiles"))).toHaveLength(1)
    expect(JSON.stringify(preparation)).not.toContain("logical_profile")
    let resolutions = 0
    await expect(
      executeBaselineDiscovery({
        projectRoot: fixture.root,
        alias,
        authorization: {
          schema: "goppi.baseline_execution_grant.v1",
          authorization_id: "missing-credential-grant",
          run_alias: alias,
          input_binding_digest: preparation.input_binding_digest,
          authorized_by: "local-operator",
          authorized_at: "2026-10-11T00:00:00.000Z",
          expires_at: "2026-10-12T00:00:00.000Z",
          max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
          max_reported_cost_usd: 0.1,
          reported_cost_is_not_provider_billing_cap: true,
        },
        now: new Date("2026-10-11T01:00:00.000Z"),
        resolvePrivateEnvironment: async () => {
          resolutions += 1
          throw new Error("PROVIDER_CREDENTIAL_MISSING")
        },
      }),
    ).rejects.toThrow("PROVIDER_CREDENTIAL_MISSING")
    expect(resolutions).toBe(1)
    await expect(
      stat(join(fixture.root, `.goppi/baseline-discoveries/${alias}/grant-consumption.json`)),
    ).rejects.toMatchObject({ code: "ENOENT" })

    const grant = {
      schema: "goppi.baseline_execution_grant.v1",
      authorization_id: "missing-credential-grant",
      run_alias: alias,
      input_binding_digest: preparation.input_binding_digest,
      authorized_by: "local-operator",
      authorized_at: new Date(Date.now() - 60_000).toISOString(),
      expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
      max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
      max_reported_cost_usd: 0.1,
      reported_cost_is_not_provider_billing_cap: true,
    }
    await writeFile(join(fixture.root, "malformed-credential-grant.json"), JSON.stringify(grant), {
      mode: 0o600,
    })
    const attemptsPath = join(fixture.root, ".goppi/native-attempts")
    await expect(stat(attemptsPath)).rejects.toMatchObject({ code: "ENOENT" })
    for (const privateEnvironment of [
      { OTHER_API_KEY: "private-wrong-key-canary" },
      { EXAMPLE_PROVIDER_API_KEY: "private-credential-canary", EXTRA: "private-extra-canary" },
    ]) {
      const resolveCredential = vi.fn(async () => privateEnvironment)
      const outcome = await createLocalCommandPort({ resolveCredential })({
        schema: "goppi.command_request.v1",
        command: "baseline",
        args: ["execute", "--run", alias, "--authorization", "malformed-credential-grant.json"],
        format: "json",
        host: { kind: "cli", trusted: true, has_ui: false },
        system: {
          cwd: fixture.root,
          env: {},
          node_version: process.version,
          platform: process.platform,
        },
      })
      expect(outcome).toMatchObject({ status: "refused", code: "COMMAND_FAILED" })
      expect(resolveCredential).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(outcome)).not.toContain("private")
      await expect(
        stat(join(fixture.root, `.goppi/baseline-discoveries/${alias}/grant-consumption.json`)),
      ).rejects.toMatchObject({ code: "ENOENT" })
      await expect(stat(attemptsPath)).rejects.toMatchObject({ code: "ENOENT" })
    }
  })

  it("does not transfer execution authority when prepared state is copied to another root", async () => {
    const value = await setup("copied")
    const copied = await mkdtemp(join(tmpdir(), "goppi-baseline-copy-"))
    roots.push(copied)
    await cp(value.root, copied, { recursive: true })
    await expect(
      executeBaselineDiscovery({
        projectRoot: copied,
        alias: value.alias,
        authorization: value.grant,
        now: new Date("2026-10-11T01:00:00.000Z"),
      }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_AUTHORIZATION_INVALID" })
  })

  it("keeps a routed malformed-answer failure when a later verifier is unavailable", async () => {
    const value = await setup("partial", "audit_private")
    const original = nativeExecutor.createLocalNativeExecutor
    let verifier = 0
    const result = await executeBaselineDiscovery({
      projectRoot: value.root,
      alias: value.alias,
      authorization: value.grant,
      now: new Date("2026-10-11T01:00:00.000Z"),
      createExecutor: (options) => {
        const executor = original(options)
        return {
          ...executor,
          execute: async (request, executionOptions) => {
            if (request.operation === "verifier") {
              verifier += 1
              if (verifier === 1) return verifierMalformedObservation(request)
              if (verifier === 2)
                return { kind: "unavailable", code: "STORAGE_FAILED", retryable: false }
            }
            return executor.execute(request, executionOptions)
          },
        }
      },
    })
    expect(result).toMatchObject({
      status: "partial",
      terminal_reason: "partial",
      planned_cases: 2,
      observed_cases: 1,
      observed_true: 0,
      observed_false: 1,
      missing: 1,
    })
    expect(result.observation_refs).toHaveLength(2)
    const stored = await Promise.all(
      result.observation_refs.map((reference) =>
        readBaselineObservation(value.root, reference.observation_id),
      ),
    )
    expect(stored).toContainEqual(
      expect.objectContaining({
        artifacts: expect.objectContaining({
          answer: expect.any(String),
          verifier_result: expect.objectContaining({ status: "missing" }),
        }),
      }),
    )
  })

  it("scores an agent timeout false and persists its runner observation", async () => {
    const value = await setup("timeout-false")
    const original = nativeExecutor.createLocalNativeExecutor
    let timedOut = false
    const result = await executeBaselineDiscovery({
      projectRoot: value.root,
      alias: value.alias,
      authorization: value.grant,
      now: new Date("2026-10-11T01:00:00.000Z"),
      createExecutor: (options) => {
        const executor = original(options)
        return {
          ...executor,
          execute: async (request, executionOptions) => {
            if (request.operation === "conformance" && !timedOut) {
              timedOut = true
              return timeoutObservation(request)
            }
            return executor.execute(request, executionOptions)
          },
        }
      },
    })
    expect(result).toMatchObject({
      status: "complete",
      observed_true: 1,
      observed_false: 1,
      observed_cases: 2,
      missing: 0,
    })
    expect(result.observation_refs).toHaveLength(2)
  })

  it("refuses a complete view when a referenced observation was deleted", async () => {
    const value = await setup("deleted-observation")
    const result = await executeBaselineDiscovery({
      projectRoot: value.root,
      alias: value.alias,
      authorization: value.grant,
      now: new Date("2026-10-11T01:00:00.000Z"),
    })
    const observationId = result.observation_refs[0]?.observation_id
    if (observationId === undefined) throw new Error("expected observation")
    await rm(
      join(
        value.root,
        ".goppi/observations/private/baseline",
        `${observationId.slice("sha256:".length)}.json`,
      ),
    )
    await expect(
      inspectBaselineDiscovery({ projectRoot: value.root, alias: value.alias }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" })
  })

  it("rejects a self-consistent replacement manifest with the same observation identity", async () => {
    const value = await setup("replaced-observation")
    const result = await executeBaselineDiscovery({
      projectRoot: value.root,
      alias: value.alias,
      authorization: value.grant,
      now: new Date("2026-10-11T01:00:00.000Z"),
    })
    const reference = result.observation_refs[0]
    if (reference === undefined) throw new Error("expected observation reference")
    const original = await readBaselineObservation(value.root, reference.observation_id)
    if (original === undefined) throw new Error("expected stored observation")
    const replacementRoot = await mkdtemp(join(tmpdir(), "goppi-observation-replacement-"))
    roots.push(replacementRoot)
    await saveBaselineObservation(replacementRoot, {
      identity: original.manifest.identity,
      retention_profile: "verdict_only",
      answer: { replacement: true },
      receipt: { replacement: "receipt" },
      verifier_result: { replacement: "verifier" },
    })
    await rm(join(value.root, ".goppi/observations"), { recursive: true })
    await cp(
      join(replacementRoot, ".goppi/observations"),
      join(value.root, ".goppi/observations"),
      { recursive: true },
    )
    await expect(
      inspectBaselineDiscovery({ projectRoot: value.root, alias: value.alias }),
    ).rejects.toMatchObject({ code: "BASELINE_DISCOVERY_ARTIFACT_INVALID" })
  })

  it("routes baseline inspect through the shared application command service", async () => {
    const value = await setup("cli-inspect")
    const service = createApplicationCommandService({
      executeLiveCommand: async () => {
        throw new Error("baseline command must use the local product port")
      },
      executeLocalCommand: createLocalCommandPort({}),
    })
    const result = await service({
      schema: "goppi.command_request.v1",
      command: "baseline",
      args: ["inspect", "--run", value.alias],
      format: "json",
      host: { kind: "cli", trusted: true, has_ui: false },
      system: {
        cwd: value.root,
        env: {},
        node_version: process.version,
        platform: process.platform,
      },
    })
    expect(result).toMatchObject({
      command: "baseline",
      status: "success",
      data: {
        schema: "goppi.baseline_discovery_view.v1",
        state: "prepared",
        fresh_attempts_started_by_inspection: 0,
      },
    })
  })

  it.each(["malformed", "noncanonical", "wrong-authentication"] as const)(
    "reports baseline storage recovery for %s evidence through the command boundary",
    async (kind) => {
      const value = await setup(`damaged-${kind}`)
      const path = join(value.root, `.goppi/baseline-discoveries/${value.alias}/preparation.json`)
      const original = await readFile(path, "utf8")
      const damaged =
        kind === "malformed"
          ? "not-json\n"
          : kind === "noncanonical"
            ? `${original}\n`
            : `${canonicalJson({ ...JSON.parse(original), authentication_tag: `sha256:${"0".repeat(64)}` })}\n`
      await writeFile(path, damaged)
      const execute = vi.spyOn(nativeExecutor, "createLocalNativeExecutor")
      const service = createApplicationCommandService({
        executeLiveCommand: async () => {
          throw new Error("inspection must remain local")
        },
        executeLocalCommand: createLocalCommandPort({}),
      })
      const result = await service({
        ...commandRequest(value.root, ["inspect", "--run", value.alias]),
        command: "baseline",
      })
      expect(result).toMatchObject({
        status: "refused",
        code: "COMMAND_FAILED",
        exit_code: 3,
        data: {
          failure_code: "BASELINE_DISCOVERY_ARTIFACT_INVALID",
          remediation: expect.stringContaining("restore verified original evidence"),
        },
      })
      expect(execute).not.toHaveBeenCalled()
      expect(await readFile(path, "utf8")).toBe(damaged)
      await expect(
        stat(join(value.root, `.goppi/baseline-discoveries/${value.alias}/grant-consumption.json`)),
      ).rejects.toMatchObject({ code: "ENOENT" })
    },
  )

  it("archives a completed product baseline and restores only read-only observations", async () => {
    const value = await setup("archive-flow")
    const completed = await executeBaselineDiscovery({
      projectRoot: value.root,
      alias: value.alias,
      authorization: value.grant,
      now: new Date("2026-10-11T01:00:00.000Z"),
    })
    const archiveParent = await mkdtemp(join(tmpdir(), "goppi-baseline-archive-parent-"))
    const destination = await mkdtemp(join(tmpdir(), "goppi-baseline-restore-"))
    roots.push(archiveParent, destination)
    const archiveRoot = join(archiveParent, "archive")
    const service = createApplicationCommandService({
      executeLiveCommand: async () => {
        throw new Error("observation commands are local read/data operations")
      },
    })
    const archive = await service(
      commandRequest(value.root, ["archive", "--run", value.alias, "--output", archiveRoot]),
    )
    expect(archive).toMatchObject({
      status: "success",
      data: {
        execution_authority: "not_included",
        authenticity: "content_digest_only",
        observations: expect.any(Array),
      },
    })
    const archiveData = archive.data as { archive_id?: string }
    expect((archive.data as { observations?: unknown[] }).observations).toHaveLength(
      completed.observation_refs.length,
    )
    if (archiveData.archive_id === undefined) throw new Error("expected archive ID")
    const restored = await service(
      commandRequest(destination, [
        "restore",
        "--archive-root",
        archiveRoot,
        "--archive",
        archiveData.archive_id,
      ]),
    )
    expect(restored).toMatchObject({
      status: "success",
      data: {
        execution_authority: "not_imported",
        authenticity: "content_digest_only",
        observation_count: completed.observation_refs.length,
      },
    })
    await expect(
      readRestoredBaselineObservation(
        destination,
        archiveData.archive_id,
        completed.observation_refs[0]?.observation_id ?? "",
      ),
    ).resolves.toBeDefined()
  })
})

/** A Pi baseline over six tasks whose second session times out with nothing completed. */
async function piBaselineStoppedByUnknownCost(alias: string) {
  const fixture = await createNativeAaFixture({ maxCostUsd: 0.5, exploreCases: 6 })
  roots.push(fixture.root)
  const identity = await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR)
  const preparation = await prepareBaselineDiscovery({
    projectRoot: fixture.root,
    alias,
    plan: {
      schema: "goppi.baseline_discovery_plan_authoring.v2" as const,
      plan_id: `${alias}-plan`,
      approved_draft: fixture.authored.draft.content_digest,
      backend: "native" as const,
      runner: {
        profile: "pi_1_8_0" as const,
        executable: fixture.plan.runner.executable,
        profile_identity_digest: identity.base_profile_identity_digest,
        provider: "openai_compatible" as const,
        endpoint: "https://models.example.com/v1",
        declared_model: exampleDeclaredModel(),
        model: "example-model-1" as const,
        ordinary_environment_names: [],
        credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"] as ["EXAMPLE_PROVIDER_API_KEY"],
        pi_resources: { extension_entrypoints: [] },
      },
      verifier: fixture.plan.verifier,
      resources: fixture.plan.resources,
      rollout_budget: {
        max_fresh_runner_attempts: 6,
        max_reported_cost_usd: 1,
        reported_cost_is_not_provider_billing_cap: true as const,
      },
      retention_profile: "audit_private" as const,
    },
  })
  expect(preparation.approved.explore_case_ids).toHaveLength(6)
  const operations: string[] = []
  const sessionCaseIds: string[] = []
  const createExecutor: typeof nativeExecutor.createLocalNativeExecutor = (config) => {
    const delegate = nativeExecutor.createLocalNativeExecutor(config)
    return {
      ...delegate,
      execute: async (request, options) => {
        operations.push(request.operation)
        if (request.operation !== "runner") return delegate.execute(request, options)
        // Sessions run in the order of the approved explore cases.
        sessionCaseIds.push(preparation.approved.explore_case_ids[sessionCaseIds.length] ?? "")
        if (sessionCaseIds.length === 2) return timeoutObservation(request)
        const stdout = piSuccessStream(String(JSON.parse(request.stdin.content).answer))
        options?.onStdoutChunk?.(new TextEncoder().encode(stdout), "100")
        return completedObservation(request, stdout)
      },
    }
  }
  const result = await executeBaselineDiscovery({
    projectRoot: fixture.root,
    alias,
    authorization: baselineGrant(alias, preparation.input_binding_digest, 6, 1),
    now: new Date("2026-10-11T01:00:00.000Z"),
    createExecutor,
    resolvePrivateEnvironment: async () => ({ EXAMPLE_PROVIDER_API_KEY: "offline-pi-canary" }),
  })
  return { fixture, alias, result, operations, sessionCaseIds }
}

function commandRequest(cwd: string, args: readonly string[]) {
  return {
    schema: "goppi.command_request.v1" as const,
    command: "run" as const,
    args,
    format: "json" as const,
    host: { kind: "cli" as const, trusted: true, has_ui: false },
    system: { cwd, env: {}, node_version: process.version, platform: process.platform },
  }
}

function timeoutObservation(request: AnyNativeProcessRequest) {
  const digest = `sha256:${"0".repeat(64)}`
  const platform = process.platform === "darwin" ? "darwin" : "linux"
  return {
    kind: "observed" as const,
    process: { kind: "timeout" as const, stdout: "", stderr: "" },
    output: capturedOutput(),
    cleanup: "complete" as const,
    receipt: sealNativeProcessReceipt({
      schema: "goppi.native_process_receipt.v1",
      backend: "native",
      evidence_class: "trusted_local_operator_observation",
      attempt_id: request.attempt_id,
      request_digest: calculateAnyNativeRequestDigest(request),
      executable_digest: request.executable.content_digest,
      executable_source: "verified_host_system_path",
      profile_identity_digest: request.profile_identity_digest,
      snapshot_digest: request.harness_snapshot.source_digest,
      platform,
      architecture: process.arch,
      process_instance_id: null,
      observed_pid: null,
      observed_pgid: null,
      observed_start_token: null,
      termination_reason: "timeout",
      exit_code: null,
      exit_signal: null,
      output_available: true,
      stdout: { bytes: 0, digest, truncated: false },
      stderr: { bytes: 0, digest, truncated: false },
      observed_started_at: "2026-10-11T01:00:00.000Z",
      observed_finished_at: "2026-10-11T01:00:01.000Z",
      duration_ms: 1000,
    }),
  }
}

function verifierMalformedObservation(request: AnyNativeProcessRequest) {
  const protocol = JSON.parse(request.stdin.content)
  const expected = protocol.expected
  const stdout = JSON.stringify({
    schema: "goppi.verifier_response.v2",
    case_id: expected.case_id,
    run_id: expected.run_id,
    variant_id: expected.variant_id,
    config_hash: expected.config_hash,
    trace_digest: expected.trace_digest,
    verifier: expected.verifier,
    verifier_runtime_digest: expected.verifier_runtime_digest,
    outcome: { kind: "indeterminate", reason: "answer_malformed" },
  })
  return completedObservation(request, stdout)
}

function completedObservation(request: AnyNativeProcessRequest, stdout: string) {
  const digest = (value: string) =>
    `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`
  const platform = process.platform === "darwin" ? "darwin" : "linux"
  return {
    kind: "observed" as const,
    process: { kind: "completed" as const, exitCode: 0, stdout, stderr: "" },
    output: capturedOutput(stdout),
    cleanup: "complete" as const,
    receipt: sealNativeProcessReceipt({
      schema: "goppi.native_process_receipt.v1",
      backend: "native",
      evidence_class: "trusted_local_operator_observation",
      attempt_id: request.attempt_id,
      request_digest: calculateAnyNativeRequestDigest(request),
      executable_digest: request.executable.content_digest,
      executable_source: "verified_host_system_path",
      profile_identity_digest: request.profile_identity_digest,
      snapshot_digest: request.harness_snapshot.source_digest,
      platform,
      architecture: process.arch,
      process_instance_id: null,
      observed_pid: null,
      observed_pgid: null,
      observed_start_token: null,
      termination_reason: "completed",
      exit_code: 0,
      exit_signal: null,
      output_available: true,
      stdout: { bytes: Buffer.byteLength(stdout), digest: digest(stdout), truncated: false },
      stderr: { bytes: 0, digest: digest(""), truncated: false },
      observed_started_at: "2026-10-11T01:00:00.000Z",
      observed_finished_at: "2026-10-11T01:00:01.000Z",
      duration_ms: 1000,
    }),
  }
}

function claudeSuccessStream(sessionId: string): string {
  const output = { answer: "yes" }
  const toolUseId = "toolu_product_preview"
  return `${[
    {
      type: "system",
      subtype: "init",
      session_id: sessionId,
      tools: ["StructuredOutput"],
    },
    {
      type: "assistant",
      message: {
        model: EXAMPLE_MODEL,
        content: [
          {
            type: "tool_use",
            id: toolUseId,
            name: "StructuredOutput",
            input: output,
          },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: toolUseId,
            content: "formatter accepted",
          },
        ],
      },
    },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 2,
      session_id: sessionId,
      total_cost_usd: 0.0125,
      usage: {
        input_tokens: 11,
        output_tokens: 7,
        cache_read_input_tokens: 2,
        cache_creation_input_tokens: 3,
      },
      result: "unused prose",
      structured_output: output,
    },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n")}\n`
}

function piSuccessStream(answer: string): string {
  const system = {
    role: "system",
    content: "",
    sections: { fixture: null },
    toolsAdded: [],
    timestamp: 1,
  }
  const user = { role: "user", content: "fixture", timestamp: 2 }
  const message = {
    role: "assistant",
    content: [{ type: "text", text: answer }],
    api: "openai-responses",
    provider: "openai_compatible",
    model: "example-model-1",
    usage: {
      input: 11,
      output: 7,
      cacheRead: 2,
      cacheWrite: 3,
      cacheWrite1h: 0,
      reasoning: 0,
      totalTokens: 23,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
    },
    stopReason: "stop",
    timestamp: 0,
  }
  return `${[
    { type: "session", version: 3, id: "session", timestamp: "now", cwd: "/work" },
    { type: "agent_start" },
    { type: "turn_start" },
    { type: "message_start", message: system },
    { type: "message_end", message: system },
    { type: "message_start", message: user },
    { type: "message_end", message: user },
    { type: "message_start", message: { role: "assistant" } },
    { type: "message_end", message },
    { type: "turn_end", message, toolResults: [] },
    { type: "agent_end", messages: [], willRetry: false },
    { type: "agent_settled" },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n")}\n`
}

function fakeClaudeExecutable(): string {
  return `#!/usr/bin/env node
const args=process.argv.slice(2);const index=args.indexOf("--session-id");const session=index<0?"":args[index+1];
if(args.includes("--bare")&&args.includes("--version")){process.stdout.write("2.1.283 (Claude Code)\\n");process.exit(0)}
if(process.env.ANTHROPIC_API_KEY!=="goppi-offline-canary-not-a-real-key"||process.env.ANTHROPIC_BASE_URL!=="http://127.0.0.1:43123")process.exit(9);
const promptIndex=args.indexOf("--system-prompt-file");const prompt=promptIndex<0?"":require("node:fs").readFileSync(args[promptIndex+1],"utf8");if(!prompt.includes("CLAUDE_HARNESS_SENTINEL_COMMAND"))process.exit(10);
const output={answer:"yes"};const id="toolu_product_preview";
const events=[
{type:"system",subtype:"init",session_id:session,tools:["StructuredOutput"]},
{type:"assistant",message:{model:"${EXAMPLE_MODEL}",content:[{type:"tool_use",id,name:"StructuredOutput",input:output}]}},
{type:"user",message:{content:[{type:"tool_result",tool_use_id:id,content:"formatter accepted"}]}},
{type:"result",subtype:"success",is_error:false,num_turns:2,session_id:session,total_cost_usd:0.0125,usage:{input_tokens:11,output_tokens:7,cache_read_input_tokens:2,cache_creation_input_tokens:3},result:"unused prose",structured_output:output}
];process.stdout.write(events.map((event)=>JSON.stringify(event)).join("\\n")+"\\n");
`
}

async function prepareClaudeHarness(root: string, sentinel: string) {
  await rm(join(root, "harness"), { recursive: true, force: true })
  await mkdir(join(root, "harness", "memory"), { recursive: true, mode: 0o700 })
  await writeFile(join(root, "harness", "system-prompt.md"), `${sentinel}\n`, { mode: 0o600 })
  await writeFile(join(root, "harness", "memory", "context.md"), "memory context\n", {
    mode: 0o600,
  })
}

/** A prepared Claude baseline whose CLI is the fake one on a listed version. */
async function preparedClaudeAccount(
  writeExecutable = writeFakeClaudeAccount,
  resources: Readonly<{ workload_timeout_ms?: number; stdout_bytes?: number }> = {},
  exploreCases?: number,
  verifierCode?: (code: string) => string,
) {
  const created = await createNativeAaFixture({
    ...(exploreCases === undefined ? {} : { exploreCases }),
    maxCostUsd: 0.5,
    attemptTimeoutMs: REAL_CLAUDE_CASE_TIMEOUT_MS,
  })
  const fixture = { ...created, plan: withVerifierCode(created.plan, verifierCode) }
  roots.push(fixture.root)
  await prepareClaudeHarness(fixture.root, "CLAUDE_HARNESS_SENTINEL_COMMAND")
  const runner = createClaudeAccountRunner({
    model: EXAMPLE_MODEL,
    executable: await writeExecutable(fixture.root),
    cliVersion: "2.1.341",
    credentialEnvName: FAKE_CLAUDE_KEY_VARIABLE,
  })
  const alias = "claude-account-baseline"
  const preparation = await prepareBaselineDiscovery({
    projectRoot: fixture.root,
    alias,
    plan: {
      ...claudeBaselinePlan(fixture, alias, previewRunner(fixture)),
      resources: { ...fixture.plan.resources, ...resources },
      runner,
    },
  })
  return { fixture, preparation, alias, runner }
}

/** A baseline of the real CLI. Only the provider that its requests reach is not real. */
async function preparedLoopbackBaseline(
  refusal?: Parameters<typeof createClaudeLoopbackProvider>[1],
  model?: Parameters<typeof createClaudeLoopbackProvider>[2],
) {
  const fixture = await createNativeAaFixture({
    maxCostUsd: 0.5,
    attemptTimeoutMs: REAL_CLAUDE_CASE_TIMEOUT_MS,
  })
  roots.push(fixture.root)
  await prepareClaudeHarness(fixture.root, "CLAUDE_REAL_CLI_LOOPBACK")
  const provider = await createClaudeLoopbackProvider(claudeEnvironment, refusal, model)
  const alias = "claude-loopback-baseline"
  const preparation = await prepareBaselineDiscovery({
    projectRoot: fixture.root,
    alias,
    plan: {
      ...claudeBaselinePlan(fixture, alias, previewRunner(fixture)),
      runner: provider.runner,
    },
  })
  return { fixture, preparation, alias, provider }
}

function executeLoopbackBaseline(
  projectRoot: string,
  alias: string,
  preparation: Awaited<ReturnType<typeof prepareBaselineDiscovery>>,
) {
  return executeBaselineDiscovery({
    projectRoot,
    alias,
    authorization: baselineGrant(
      alias,
      preparation.input_binding_digest,
      preparation.approved.explore_case_ids.length,
      1,
    ),
    environment: { [FAKE_CLAUDE_KEY_VARIABLE]: FAKE_CLAUDE_KEY },
    now: new Date("2026-10-11T01:00:00.000Z"),
  })
}

function previewRunner(fixture: Awaited<ReturnType<typeof createNativeAaFixture>>) {
  return createClaudePreviewRunner({
    model: EXAMPLE_MODEL,
    executable: fixture.plan.runner.executable,
    providerPolicy: createClaudePreviewProviderPolicy({
      selectedBaseUrl: "http://127.0.0.1:43123",
      allowedBaseUrls: ["http://127.0.0.1:43123"],
      endpointClass: "loopback_conformance",
    }),
  })
}

/** Runs a baseline whose CLI fails before its first event, and reads it again on each screen. */
async function failedClaudeStart(startFailure: Readonly<{ variable: string; text: string }>) {
  const { fixture, preparation, alias, runner } = await preparedClaudeAccount()
  const behavior = { run: { startFailure } }
  await setFakeClaudeBehavior(fixture.root, behavior)
  const run = await claudeBaselineCli(fixture.root, {
    alias,
    digest: preparation.input_binding_digest,
    attempts: preparation.approved.explore_case_ids.length,
  })
  const execute = ["execute", "--run", alias, "--authorization", "claude-grant.json"]
  const json = await run([...execute, "--json"])
  expect(json.exitCode).toBe(3)
  const printed = [json]
  for (const args of [
    [...execute, "--human"],
    ["inspect", "--run", alias, "--human"],
  ])
    printed.push(await run(args))
  // This file is the test's own. It holds the text that the fake CLI prints.
  await rm(join(fixture.root, FAKE_CLAUDE_BEHAVIOR_FILE))
  const failed: Readonly<{
    data: Readonly<{ failure_code: string; message: string; remediation: string }>
  }> = JSON.parse(json.stdout)
  return {
    failed,
    screens: JSON.stringify(printed),
    root: fixture.root,
    executable: runner.executable.path,
    behavior,
  }
}

/** Runs `goppi baseline` as a user does, with the test key in the variable that the plan names. */
async function claudeBaselineCli(
  root: string,
  grant: Readonly<{ alias: string; digest: string; attempts: number }>,
) {
  await writeFile(
    join(root, "claude-grant.json"),
    JSON.stringify({
      ...baselineGrant(grant.alias, grant.digest, grant.attempts, 1),
      authorized_at: new Date(Date.now() - 60_000).toISOString(),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    }),
    { mode: 0o600 },
  )
  const environment = { [FAKE_CLAUDE_KEY_VARIABLE]: FAKE_CLAUDE_KEY }
  const service = createApplicationCommandService({
    executeLiveCommand: async () => {
      throw new Error("a baseline is a local command")
    },
    executeLocalCommand: createLocalCommandPort({
      resolveCredential: (input) => resolveLocalProviderCredential({ ...input, environment }),
    }),
  })
  return async (args: readonly string[]) => {
    const printed = { stdout: "", stderr: "" }
    const context = {
      cwd: root,
      env: environment,
      nodeVersion: process.version,
      platform: process.platform,
      stdout: (value: string) => {
        printed.stdout += value
      },
      stderr: (value: string) => {
        printed.stderr += value
      },
    }
    return { exitCode: await runCli(["baseline", ...args], context, service), ...printed }
  }
}

/** Project files, stored records included, that hold a text. */
/** Leaves out Goppi's private copy of the CLI, which holds error texts of its own. */
async function filesContaining(root: string, text: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  const found = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const path = join(entry.parentPath, entry.name)
        return (await readFile(path)).includes(text) ? [path] : []
      }),
  )
  return found.flat()
}

function claudeBaselinePlan(
  fixture: Awaited<ReturnType<typeof createNativeAaFixture>>,
  planId: string,
  runner: ReturnType<typeof createClaudePreviewRunner>,
) {
  return {
    schema: "goppi.baseline_discovery_plan_authoring.v2" as const,
    plan_id: planId,
    approved_draft: fixture.authored.draft.content_digest,
    backend: "native" as const,
    runner,
    verifier: fixture.plan.verifier,
    resources: fixture.plan.resources,
    rollout_budget: {
      max_fresh_runner_attempts: fixture.approved.partition.explore_case_ids.length,
      max_reported_cost_usd: 1,
      reported_cost_is_not_provider_billing_cap: true as const,
    },
    retention_profile: "verdict_only" as const,
  }
}

function baselineGrant(alias: string, binding: string, attempts: number, cost: number) {
  return {
    schema: "goppi.baseline_execution_grant.v1" as const,
    authorization_id: `${alias}-grant`,
    run_alias: alias,
    input_binding_digest: binding,
    authorized_by: "baseline-test-reviewer",
    authorized_at: "2026-10-11T00:00:00.000Z",
    expires_at: "2026-10-12T00:00:00.000Z",
    max_fresh_runner_attempts: attempts,
    max_reported_cost_usd: cost,
    reported_cost_is_not_provider_billing_cap: true as const,
  }
}

function claudePreviewExecutorFactory(
  sentinel: string,
  observedRequests: AnyNativeProcessRequest[] = [],
): typeof nativeExecutor.createLocalNativeExecutor {
  return (config) => {
    const delegate = nativeExecutor.createLocalNativeExecutor(config)
    return {
      ...delegate,
      execute: async (request, options) => {
        observedRequests.push(request)
        if (request.operation === "conformance")
          return completedObservation(request, "2.1.283 (Claude Code)\n")
        if (request.operation !== "runner") return delegate.execute(request, options)
        const sessionIndex = request.argv.indexOf("--session-id")
        const sessionId = request.argv[sessionIndex + 1]
        const promptIndex = request.argv.indexOf("--system-prompt-file")
        const promptPath = request.argv[promptIndex + 1]
        if (
          sessionIndex < 0 ||
          sessionId === undefined ||
          promptIndex < 0 ||
          promptPath === undefined ||
          !(await readFile(promptPath, "utf8")).includes(sentinel)
        )
          throw new Error("missing bound Claude context")
        const stream = claudeSuccessStream(sessionId)
        options?.onStdoutChunk?.(new TextEncoder().encode(stream), "100")
        return completedObservation(request, stream)
      },
    }
  }
}
