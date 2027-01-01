import { chmod, link, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"

import type { AgentResult } from "../../src/application/agent-result.js"
import type { ApplicationCommandResult } from "../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../src/application/command-presentation.js"
import { createLocalCommandPort } from "../../src/application/live-execution/command.js"
import { readNativePiBaseIdentityForProfile } from "../../src/application/live-execution/native-pi-identity.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../../src/application/live-execution/pi-profile-descriptor.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import { canonicalProjectRoot } from "../../src/project/private-filesystem.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { writePi180, writePiPackage } from "../support/pi-packages.js"
import { storeNativePiPlans } from "./l1-fixtures.js"
import { allToolNames, expectInvariants, type ToolCall, withServer } from "./l1-harness.js"

/** Runs after each stable read of a file and before its last check. */
const afterRead = vi.hoisted(() => vi.fn<(path: string) => Promise<void> | undefined>())
vi.mock("../../src/project/file-descriptors.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/project/file-descriptors.js")>()
  return {
    ...original,
    readStableRegularFile: (path: string, maxBytes: bigint) =>
      original.readStableRegularFile(path, maxBytes, { afterRead: () => afterRead(path) }),
  }
})

const OTHER_DIGEST = `sha256:${"0".repeat(64)}`
let project = ""
let packages = ""
let plan = ""
let otherIdentityPlan = ""
let wrongPlan = ""
/** Each unusable Pi: its code and the command that `GOPPI_PI_EXECUTABLE` names. */
let unusable: readonly (readonly [code: string, command: string])[] = []

beforeAll(async () => {
  project = await canonicalProjectRoot(await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-pi-plan-")))
  packages = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-pi-packages-"))
  const pi = await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR)
  const store = await storeNativePiPlans(project, pi.base_profile_identity_digest)
  plan = await store("pi-plan")
  otherIdentityPlan = await store("other-identity-plan", { profile_identity_digest: OTHER_DIGEST })
  wrongPlan = await store("wrong-plan", { pi_resources: { extension_entrypoints: [] } })

  const old = join(packages, "old")
  await writePiPackage(old, "pi-coding-agent", "old", "1.7.0")
  const incomplete = await writePi180(join(packages, "incomplete"))
  await rm(join(incomplete, "../pi-ai"), { recursive: true })
  const damaged = await writePi180(join(packages, "damaged"))
  await writeFile(join(damaged, "../pi-ai/package.json"), "{")
  unusable = [
    ["NATIVE_PI_NOT_FOUND", join(packages, "absent/pi")],
    ["NATIVE_PI_VERSION_UNSUPPORTED", await commandOf(old)],
    ["NATIVE_PI_INSTALLATION_INVALID", await commandOf(incomplete)],
    ["NATIVE_PI_INSTALLATION_INVALID", await commandOf(damaged)],
  ]
}, 60_000)
afterAll(() =>
  Promise.all([project, packages].map((root) => rm(root, { recursive: true, force: true }))),
)
afterEach(() => {
  afterRead.mockReset()
  vi.unstubAllEnvs()
})

async function commandOf(piPackage: string): Promise<string> {
  const command = join(piPackage, "dist/cli.js")
  await writeFile(command, "#!/usr/bin/env node\n")
  await chmod(command, 0o755)
  return command
}

/** What `goppi cycle` answers for a plan, before it starts any work. */
const cycle = (planDigest: string, runAlias: string) =>
  createApplicationCommandService({
    executeLiveCommand: async () => {
      throw new Error("no live execution")
    },
    executeLocalCommand: createLocalCommandPort({}),
  })({
    schema: "goppi.command_request.v1",
    command: "cycle",
    args: ["--plan", planDigest, "--for-self-improvement-gate", "--run", runAlias],
    format: "json",
    host: { kind: "cli", trusted: true, has_ui: false },
    system: {
      cwd: project,
      env: {},
      node_version: process.versions.node,
      platform: process.platform,
    },
  })
const refusalOf = async (planDigest: string) =>
  (await cycle(planDigest, "refused")).data as { failure_code: string; remediation: string }

/** One call's envelope, which holds the result requirements of every tool. */
async function envelopeOf(
  name: string,
  args: Readonly<Record<string, unknown>>,
  allowExecution = false,
): Promise<AgentResult> {
  const allTools = await allToolNames(project)
  return withServer(
    project,
    allowExecution,
    async (call: ToolCall, tools) =>
      expectInvariants(name, await call(name, args), tools, allTools),
    { evaluate: ({ plan: planDigest, run_alias: runAlias }) => cycle(planDigest, runAlias) },
  )
}

const INSTALL_PI = {
  action: "install_pi",
  by: "person",
  via: [{ kind: "none", reason: "human_judgment" }],
  requires_user_decision: true,
  effects: "read_only",
  irreversible: false,
}

describe("a native Pi plan on the agent surface", () => {
  it("finds a plan valid when its Pi is installed", async () => {
    expect(await envelopeOf("goppi_validate_plan", { plan })).toMatchObject({
      status: "complete",
      verdict: { value: "valid", reason_codes: ["plan_valid"] },
      next_actions: [{ action: "evaluate" }],
    })
  })

  it("asks a person to install Pi and does not judge the plan when no usable Pi is installed", async () => {
    for (const [code, command] of unusable) {
      vi.stubEnv("GOPPI_PI_EXECUTABLE", command)
      const refused = await refusalOf(plan)
      expect(refused.failure_code).toBe(code)

      const checked = await envelopeOf("goppi_validate_plan", { plan })
      expect(checked).toMatchObject({
        status: "blocked",
        verdict: null,
        error: { code, category: "precondition_unmet", retryable: "after_change" },
        summary: `Plan ${plan}: not checked, because Goppi cannot use a Pi installation (${code}). A person must install Pi.`,
        next_actions: [INSTALL_PI],
        subject: {
          data: {
            assessment_status: "unavailable",
            valid: false,
            execution_readiness: "not_ready",
            reason_codes: [code],
            next_actions: [{ action: "install_pi", arguments: {} }],
            requires_user_decision: true,
            // The agent and the person read the same instructions.
            remediation: refused.remediation,
          },
        },
      })
      const subject = checked.subject as unknown as ApplicationCommandResult & {
        data: { checks: unknown[]; remediation: string }
      }
      expect(subject.data.remediation).toContain(
        "npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.8.0",
      )
      expect(subject.data.checks).toContainEqual({ code: "pi_installation", status: "fail" })
      expect(subject.data.checks).not.toContainEqual({ code: "harness_resources", status: "fail" })
      const human = renderApplicationCommand(subject)
      expect(human.split("\n", 1)[0]).toBe(checked.summary)
      expect(human).toContain(`Remediation: ${refused.remediation}`)

      // The evaluation of the same plan ends in the same error and next step.
      expect(
        await envelopeOf("goppi_evaluate_plan", { plan, run_alias: "no-pi" }, true),
      ).toMatchObject({ status: "blocked", error: { code }, next_actions: [INSTALL_PI] })
    }
  })

  it("repeats the same call when a Pi file changed during the read", async () => {
    const pi = await realpath(await writePi180(join(packages, "changing")))
    vi.stubEnv("GOPPI_PI_EXECUTABLE", await commandOf(pi))
    const changing = join(pi, "../pi-ai/dist/index.js")
    let links = 0
    afterRead.mockImplementation((path) =>
      path === changing ? link(path, join(packages, `linked-${links++}`)) : undefined,
    )
    const code = "NATIVE_PI_RUNTIME_CHANGED"
    const error = { code, category: "precondition_unmet", retryable: "after_wait" }

    const checked = await envelopeOf("goppi_validate_plan", { plan })
    expect(checked).toMatchObject({
      status: "blocked",
      verdict: null,
      error,
      next_actions: [
        {
          action: "validate_plan",
          by: "agent",
          via: [{ kind: "mcp_tool", tool: "goppi_validate_plan", arguments: { plan } }],
          requires_user_decision: false,
        },
      ],
      subject: {
        data: {
          assessment_status: "unavailable",
          reason_codes: [code],
          next_actions: [{ action: "validate_plan", arguments: { plan } }],
          requires_user_decision: false,
          remediation: expect.stringContaining("then run the command again"),
        },
      },
    })
    expect(checked.summary).toBe(
      `Plan ${plan}: not checked, because a Pi file changed while Goppi read it (${code}). Wait until other package installations are complete, then make the same call again.`,
    )
    expect(checked.summary).not.toMatch(/install Pi/iu)

    const call = { plan, run_alias: "changing-pi" }
    expect(await envelopeOf("goppi_evaluate_plan", call, true)).toMatchObject({
      status: "blocked",
      error,
      next_actions: [
        {
          action: "evaluate",
          by: "operator",
          via: [{ kind: "mcp_tool", tool: "goppi_evaluate_plan", arguments: call }],
          requires_user_decision: true,
        },
      ],
    })
  })

  it("finds the plan itself invalid when the plan is wrong", async () => {
    const wrong = await envelopeOf("goppi_validate_plan", { plan: wrongPlan })
    expect(wrong).toMatchObject({
      status: "complete",
      verdict: { value: "invalid", reason_codes: ["plan_resource_invalid"] },
      next_actions: [{ action: "edit_input", by: "agent" }],
      subject: { data: { assessment_status: "rejected", valid: false } },
    })
    expect(wrong.subject).not.toHaveProperty("data.remediation")
  })

  it("tells how to replace a plan that names another Pi identity", async () => {
    const refused = await refusalOf(otherIdentityPlan)
    expect(refused.failure_code).toBe("NATIVE_PI_PROFILE_IDENTITY_MISMATCH")
    expect(refused.remediation).toContain("goppi config plan profile")
    // Damaged Pi files also change the identity, so a new plan is the last step.
    expect(refused.remediation).toMatch(
      /To install Pi again, run npm install -g --ignore-scripts \S+@1\.8\.0\. .+ Seal a new plan only if this message stays/u,
    )
    expect(refused.remediation).not.toContain("retry")
    expect(await envelopeOf("goppi_validate_plan", { plan: otherIdentityPlan })).toMatchObject({
      status: "complete",
      verdict: {
        value: "invalid",
        reason_codes: ["NATIVE_PI_PROFILE_IDENTITY_MISMATCH", "plan_resource_invalid"],
      },
      next_actions: [{ action: "edit_input", by: "agent" }],
      subject: { data: { remediation: refused.remediation } },
    })
    expect(
      await envelopeOf(
        "goppi_evaluate_plan",
        { plan: otherIdentityPlan, run_alias: "other-identity" },
        true,
      ),
    ).toMatchObject({
      status: "refused",
      error: { code: "NATIVE_PI_PROFILE_IDENTITY_MISMATCH", category: "input_invalid" },
      next_actions: [{ action: "edit_input", by: "agent" }],
      subject: { data: { remediation: refused.remediation } },
    })
  })
})
