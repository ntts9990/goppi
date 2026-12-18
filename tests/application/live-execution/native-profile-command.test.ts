import { execFileSync, fork } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { chmod, lstat, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createLocalCommandPort } from "../../../src/application/live-execution/command.js"
import { ClaudeAccountRunnerSchema } from "../../../src/application/live-execution/native-claude-account.js"
import {
  CLAUDE_CODE_EXPECTED_VERSION_OUTPUT,
  ClaudePreviewRunnerSchema,
  createClaudePreviewProviderPolicy,
  createClaudePreviewRunner,
} from "../../../src/application/live-execution/native-claude-preview.js"
import { readNativePiBaseIdentityForProfile } from "../../../src/application/live-execution/native-pi-identity.js"
import { NativePiRunnerSchema } from "../../../src/application/live-execution/native-plan-profiles.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../../../src/application/live-execution/pi-profile-descriptor.js"
import { createApplicationCommandService } from "../../../src/application/orchestration/command-service.js"
import { runCli } from "../../../src/cli/run.js"
import { EXAMPLE_MODEL } from "../../support/provider-selection.js"

const roots: string[] = []
const CREDENTIAL_CANARY = "C8_CREDENTIAL_CANARY_DO_NOT_PRINT"
const PROFILE_INPUT_REMEDIATION =
  "Use one of the exact profile forms shown by `goppi config --help`. `config plan profile` accepts profile options, not `--spec`; it does not seal a paired plan or prepare a baseline."

async function probeClaudeProfile(executable: string): Promise<unknown> {
  const child = fork(
    fileURLToPath(new URL("./fixtures/native-profile-reader.ts", import.meta.url)),
    [executable],
    {
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: { ...process.env, OMX_ROOT: undefined, OMX_STATE_ROOT: undefined },
    },
  )
  const exited = once(child, "exit")
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("native profile reader startup timed out")), 5000)
      child.on("message", (message: { kind: string }) => {
        if (message.kind === "ready") {
          clearTimeout(timeout)
          timeout = setTimeout(() => resolve({ status: "hung" }), 1500)
        } else if (message.kind === "result") resolve(message)
      })
      child.once("error", reject)
      child.once("exit", () => reject(new Error("native profile reader exited without result")))
    })
  } finally {
    clearTimeout(timeout)
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    await exited
  }
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "native-profile-command-"))
  roots.push(root)
  const credential = vi.fn(async () => {
    throw new Error("credential access")
  })
  const live = vi.fn(async () => {
    throw new Error("live execution")
  })
  const service = createApplicationCommandService({
    executeLiveCommand: live,
    executeLocalCommand: createLocalCommandPort({
      resolveCredential: credential,
      dockerExecutable: "/no-docker",
    }),
  })
  const invoke = async (args: readonly string[]) => {
    let stdout = ""
    let stderr = ""
    const exit = await runCli(
      args,
      {
        cwd: root,
        env: { EXAMPLE_PROVIDER_API_KEY: CREDENTIAL_CANARY },
        platform: process.platform,
        nodeVersion: process.versions.node,
        stdout: (text) => {
          stdout += text
        },
        stderr: (text) => {
          stderr += text
        },
      },
      service,
    )
    return { exit, stdout, stderr }
  }
  return { root, credential, live, invoke }
}
describe("native authoring profile command", () => {
  it("authors a separate Claude account profile without reading account files", async () => {
    const test = await fixture()
    const executable = join(test.root, "claude-fixture")
    await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 })
    await chmod(executable, 0o700)
    const json = await test.invoke([
      "config",
      "plan",
      "profile",
      "--agent",
      "claude-account",
      "--executable",
      executable,
      "--config-dir",
      test.root,
      "--model",
      "claude-sonnet-4-20250514",
      "--json-envelope",
    ])
    expect(json.exit).toBe(0)
    const data = JSON.parse(json.stdout).data
    expect(data.action).toBe("native_claude_account_plan_profile")
    expect(ClaudeAccountRunnerSchema.parse(data.runner)).toMatchObject({
      profile: "claude_code_2_1_341_native",
      model: "claude-sonnet-4-20250514",
      config_directory: await realpath(test.root),
    })
    expect(json.stdout).not.toContain(CREDENTIAL_CANARY)
    expect(test.credential).not.toHaveBeenCalled()
    expect(test.live).not.toHaveBeenCalled()
  })
  it("reads real identities in JSON and human formats without project writes or execution", async () => {
    const test = await fixture()
    const json = await test.invoke(["config", "plan", "profile", "--json-envelope"])
    expect(json.exit).toBe(0)
    const output = JSON.parse(json.stdout)
    expect(output).toMatchObject({
      schema: "goppi.command_result.v1",
      command: "config",
      status: "success",
      code: "COMMAND_COMPLETED",
      exit_code: 0,
      merge_authorized: false,
      revert_authorized: false,
    })
    const identity = await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR, {
      launcherPath: fileURLToPath(
        new URL("../../../src/runtime/native-pi-launcher-v3.ts", import.meta.url),
      ),
    })
    const expectedData = {
      schema: "goppi.local_command_output.v1",
      action: "native_plan_profile",
      backend: "native",
      executable: {
        path: process.execPath,
        content_digest: `sha256:${createHash("sha256")
          .update(await readFile(process.execPath))
          .digest("hex")}`,
      },
      pi: {
        version: "1.8.0",
        runner_profile: "pi_1_8_0",
        native_profile: "native_pi_1_8_0",
        base_profile_identity_digest: identity.base_profile_identity_digest,
      },
      next_command: "goppi config plan seal --spec <plan-spec>",
    }
    expect(output.data).toEqual(expectedData)
    const plain = await test.invoke(["config", "plan", "profile", "--json"])
    expect(plain.exit).toBe(0)
    expect(plain.stdout).toBe(`${JSON.stringify(expectedData)}\n`)
    const human = await test.invoke(["config", "plan", "profile", "--human"])
    expect(human.exit).toBe(0)
    expect(human.stdout).toBe(
      [
        "goppi config plan profile: success (read-only)",
        `Node executable: ${expectedData.executable.path}`,
        `Node executable digest: ${expectedData.executable.content_digest}`,
        "Pi version: 1.8.0; runner profile: pi_1_8_0; native profile: native_pi_1_8_0",
        `Pi base profile digest: ${identity.base_profile_identity_digest}`,
        "Copy executable into runner.executable and Pi base profile digest into runner.profile_identity_digest.",
        "Next: goppi config plan seal --spec <plan-spec>",
        "",
      ].join("\n"),
    )
    expect(json.stdout).not.toContain(CREDENTIAL_CANARY)
    expect(human.stdout).not.toContain(CREDENTIAL_CANARY)
    expect(await readdir(test.root)).toEqual([])
    expect(test.credential).not.toHaveBeenCalled()
    expect(test.live).not.toHaveBeenCalled()
  })

  it.each(["example-model-1", "example-model-2"])(
    "authors a baseline no-extensions Pi runner for %s without credentials or writes",
    async (model) => {
      const test = await fixture()
      const generic = await test.invoke(["config", "plan", "profile", "--json"])
      const result = await test.invoke([
        "config",
        "plan",
        "profile",
        "--context",
        "baseline-no-extensions",
        "--provider",
        "openai_compatible",
        "--endpoint",
        "https://models.example.com/v1",
        "--model",
        model,
        "--credential-env",
        "EXAMPLE_PROVIDER_API_KEY",
        "--json-envelope",
      ])
      expect(result.exit, result.stdout || result.stderr).toBe(0)
      const output = JSON.parse(result.stdout)
      expect(output).toMatchObject({
        human_review: "required",
        merge_authorized: false,
        revert_authorized: false,
        data: {
          schema: "goppi.local_command_output.v1",
          action: "native_baseline_profile",
          backend: "native",
          context: "baseline_no_extensions",
          support_limits: {
            support_scope: "no_explicit_extension_entrypoints",
            credential_loaded: false,
            model_contacted: false,
          },
          next_command: "goppi baseline prepare --spec <baseline-v2-spec> --run <alias>",
        },
      })
      const runner = NativePiRunnerSchema.parse(output.data.runner)
      expect(runner).toEqual({
        profile: "pi_1_8_0",
        executable: JSON.parse(generic.stdout).executable,
        profile_identity_digest: JSON.parse(generic.stdout).pi.base_profile_identity_digest,
        provider: "openai_compatible",
        endpoint: "https://models.example.com/v1",
        model,
        ordinary_environment_names: [],
        credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
        pi_resources: { extension_entrypoints: [] },
      })
      const human = await test.invoke([
        "config",
        "plan",
        "profile",
        "--provider",
        "openai_compatible",
        "--endpoint",
        "https://models.example.com/v1",
        "--model",
        model,
        "--credential-env",
        "EXAMPLE_PROVIDER_API_KEY",
        "--context",
        "baseline-no-extensions",
        "--human",
      ])
      expect(human.exit).toBe(0)
      expect(human.stdout).toContain("No explicit extension entrypoints")
      expect(human.stdout).toContain("Next: goppi baseline prepare")
      expect(result.stdout).not.toContain(CREDENTIAL_CANARY)
      expect(human.stdout).not.toContain(CREDENTIAL_CANARY)
      expect(await readdir(test.root)).toEqual([])
      expect(test.credential).not.toHaveBeenCalled()
      expect(test.live).not.toHaveBeenCalled()
    },
  )
  it("authors a bound Claude preview runner without credentials, version claims, or model calls", async () => {
    const test = await fixture()
    const executable = join(test.root, "claude-fixture")
    const bytes = "#!/bin/sh\nexit 0\n"
    await writeFile(executable, bytes, { mode: 0o700 })
    await chmod(executable, 0o700)
    const json = await test.invoke([
      "config",
      "plan",
      "profile",
      "--agent",
      "claude",
      "--executable",
      executable,
      "--provider",
      "http://127.0.0.1:43123",
      "--model",
      EXAMPLE_MODEL,
      "--json-envelope",
    ])
    expect(json.exit).toBe(0)
    const output = JSON.parse(json.stdout)
    const data = output.data
    const expectedRunner = createClaudePreviewRunner({
      model: EXAMPLE_MODEL,
      executable: {
        path: await realpath(executable),
        content_digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      },
      providerPolicy: createClaudePreviewProviderPolicy({
        selectedBaseUrl: "http://127.0.0.1:43123",
        allowedBaseUrls: ["http://127.0.0.1:43123"],
        endpointClass: "loopback_conformance",
      }),
    })
    const expectedData = {
      schema: "goppi.local_command_output.v1",
      action: "native_claude_plan_profile",
      backend: "native",
      agent: "claude",
      runner: expectedRunner,
      expected_version_output: CLAUDE_CODE_EXPECTED_VERSION_OUTPUT,
      support_limits: {
        support_scope: "offline_protocol_only",
        supported_harness_components: ["system_prompt", "memory"],
        environment_tools: [],
        provider_authentication_verified: false,
        provider_billing_verified: false,
        real_provider_execution_verified: false,
      },
      credential_loaded: false,
      model_contacted: false,
      next_command: "goppi baseline prepare --spec <baseline-v2-spec> --run <alias>",
    }
    expect(data).toEqual(expectedData)
    expect(ClaudePreviewRunnerSchema.parse(data.runner)).toMatchObject({
      executable: {
        path: await realpath(executable),
        content_digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      },
      model: EXAMPLE_MODEL,
      provider_policy: {
        selected_base_url: "http://127.0.0.1:43123",
        allowed_base_urls: ["http://127.0.0.1:43123"],
        endpoint_class: "loopback_conformance",
      },
    })
    const human = await test.invoke([
      "config",
      "plan",
      "profile",
      "--agent",
      "claude",
      "--executable",
      executable,
      "--provider",
      "http://127.0.0.1:43123",
      "--model",
      EXAMPLE_MODEL,
      "--human",
    ])
    expect(human.exit).toBe(0)
    expect(human.stdout).toBe(
      [
        "goppi config plan profile --agent claude: success (read-only)",
        `Claude executable: ${expectedRunner.executable.path}`,
        `Claude executable digest: ${expectedRunner.executable.content_digest}`,
        'Expected prepare-time version: "2.1.283 (Claude Code)"',
        `Pinned model: ${expectedRunner.model}; support: offline_protocol_only`,
        "Provider endpoint: http://127.0.0.1:43123",
        "Credentials loaded: false; model contacted: false; provider auth/billing unverified.",
        "Next: goppi baseline prepare --spec <baseline-v2-spec> --run <alias>",
        "",
      ].join("\n"),
    )
    const plain = await test.invoke([
      "config",
      "plan",
      "profile",
      "--agent",
      "claude",
      "--executable",
      executable,
      "--provider",
      "http://127.0.0.1:43123",
      "--model",
      EXAMPLE_MODEL,
      "--json",
    ])
    expect(plain.stdout).toBe(`${JSON.stringify(expectedData)}\n`)
    expect(json.stdout).not.toContain(CREDENTIAL_CANARY)
    expect(human.stdout).not.toContain(CREDENTIAL_CANARY)
    const provider = await test.invoke([
      "config",
      "plan",
      "profile",
      "--agent",
      "claude",
      "--executable",
      executable,
      "--provider",
      "https://api.anthropic.com",
      "--model",
      EXAMPLE_MODEL,
      "--json",
    ])
    expect(provider.exit).toBe(0)
    expect(JSON.parse(provider.stdout).runner.provider_policy).toMatchObject({
      selected_base_url: "https://api.anthropic.com",
      allowed_base_urls: ["https://api.anthropic.com"],
      endpoint_class: "provider_https",
    })
    expect(await readdir(test.root)).toEqual(["claude-fixture"])
    expect(test.credential).not.toHaveBeenCalled()
    expect(test.live).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform === "win32")(
    "refuses an operator-supplied executable FIFO before profile dispatch",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "native-profile-fifo-"))
      roots.push(root)
      const executable = join(root, "claude-fifo")
      execFileSync("mkfifo", ["-m", "700", executable])
      const before = await lstat(executable)

      expect(await probeClaudeProfile(executable)).toMatchObject({
        status: "rejected",
        code: "EXECUTABLE_IDENTITY_MISMATCH",
      })
      const after = await lstat(executable)
      expect(after.isFIFO()).toBe(true)
      expect(after.ino).toBe(before.ino)
    },
  )

  it.each([
    ["http://api.anthropic.com"],
    ["https://127.0.0.1:43123"],
    ["https://user:secret@api.anthropic.com"],
  ])("refuses unsafe Claude provider URL %s without execution", async (provider) => {
    const test = await fixture()
    const executable = join(test.root, "claude-fixture")
    await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 })
    await chmod(executable, 0o700)
    const result = await test.invoke([
      "config",
      "plan",
      "profile",
      "--agent",
      "claude",
      "--executable",
      executable,
      "--provider",
      provider,
      "--model",
      EXAMPLE_MODEL,
      "--json-envelope",
    ])
    expect(result.exit).toBe(3)
    const refusal = JSON.parse(result.stdout)
    expect(refusal).toMatchObject({ status: "refused", code: "COMMAND_INPUT_INVALID" })
    expect(refusal.data.remediation).not.toBe(PROFILE_INPUT_REMEDIATION)
    expect(test.credential).not.toHaveBeenCalled()
    expect(test.live).not.toHaveBeenCalled()
  })
  it.each(
    [
      ["--spec", "plan.json"],
      ["--model", "example-model-2"],
      ["--backend", "docker"],
      ["extra"],
      ["profile"],
    ].map((extra) => ({ extra })),
  )("refuses irrelevant arguments $extra before touching a project", async ({ extra }) => {
    const test = await fixture()
    const outcome = await test.invoke(["config", "plan", "profile", ...extra, "--json-envelope"])
    expect(outcome.exit).toBe(3)
    expect(JSON.parse(outcome.stdout)).toMatchObject({
      status: "refused",
      data: {
        failure_code: "LOCAL_COMMAND_INPUT_INVALID",
        remediation: PROFILE_INPUT_REMEDIATION,
      },
    })
    expect(await readdir(test.root)).toEqual([])
    expect(test.credential).not.toHaveBeenCalled()
    expect(test.live).not.toHaveBeenCalled()
  })

  it.each([
    ["--context", "baseline-no-extensions"],
    ["--context", "baseline-no-extensions", "--model", "unsupported"],
    ["--context", "baseline-prompt-only", "--model", "example-model-2"],
    [
      "--context",
      "baseline-no-extensions",
      "--context",
      "baseline-no-extensions",
      "--model",
      "example-model-2",
    ],
    [
      "--context",
      "baseline-no-extensions",
      "--model",
      "example-model-2",
      "--model",
      "example-model-2",
    ],
    ["--context", "baseline-no-extensions", "--model", "example-model-2", "--agent", "claude"],
    [
      "--context",
      "baseline-no-extensions",
      "--model",
      "example-model-2",
      "--thinking-level",
      "max",
    ],
    [
      "--context",
      "baseline-no-extensions",
      "--model",
      "example-model-2",
      "--extension",
      "harness/ext.ts",
    ],
  ])("refuses invalid baseline profile arguments %j before effects", async (...extra) => {
    const test = await fixture()
    const outcome = await test.invoke(["config", "plan", "profile", ...extra, "--json-envelope"])
    expect(outcome.exit).toBe(3)
    expect(JSON.parse(outcome.stdout)).toMatchObject({
      status: "refused",
      code: "COMMAND_INPUT_INVALID",
      exit_code: 3,
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
      data: {
        failure_code: "LOCAL_COMMAND_INPUT_INVALID",
        remediation: PROFILE_INPUT_REMEDIATION,
      },
    })
    expect(outcome.stdout).not.toContain(CREDENTIAL_CANARY)
    expect(await readdir(test.root)).toEqual([])
    expect(test.credential).not.toHaveBeenCalled()
    expect(test.live).not.toHaveBeenCalled()
  })

  it.each([
    ["--agent", "claude", "--executable", "/missing"],
    ["--executable", "/missing", "--provider", "https://example.com"],
    ["--agent", "other", "--executable", "/missing", "--provider", "https://example.com"],
    ["--agent", "claude", "--provider", "https://example.com"],
    [
      "--agent",
      "claude",
      "--executable",
      "/missing",
      "--provider",
      "https://example.com",
      "--provider",
      "https://example.com",
    ],
  ])("gives Claude profile syntax errors the profile remediation %j", async (...extra) => {
    const test = await fixture()
    const outcome = await test.invoke(["config", "plan", "profile", ...extra, "--json-envelope"])
    expect(outcome.exit).toBe(3)
    expect(JSON.parse(outcome.stdout)).toMatchObject({
      status: "refused",
      code: "COMMAND_INPUT_INVALID",
      exit_code: 3,
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
      data: {
        failure_code: "LOCAL_COMMAND_INPUT_INVALID",
        remediation: PROFILE_INPUT_REMEDIATION,
      },
    })
    expect(await readdir(test.root)).toEqual([])
    expect(test.credential).not.toHaveBeenCalled()
    expect(test.live).not.toHaveBeenCalled()
  })

  it("renders the same profile remediation for human output", async () => {
    const test = await fixture()
    const outcome = await test.invoke([
      "config",
      "plan",
      "profile",
      "--context",
      "baseline-no-extensions",
      "--model",
      "unsupported",
      "--human",
    ])
    expect(outcome.exit).toBe(3)
    expect(outcome.stdout).toContain(PROFILE_INPUT_REMEDIATION)
    expect(await readdir(test.root)).toEqual([])
  })

  it("keeps an unreadable Claude executable outside profile syntax remediation", async () => {
    const test = await fixture()
    const outcome = await test.invoke([
      "config",
      "plan",
      "profile",
      "--agent",
      "claude",
      "--executable",
      join(test.root, "missing-claude"),
      "--provider",
      "https://api.anthropic.com",
      "--model",
      EXAMPLE_MODEL,
      "--json-envelope",
    ])
    expect(outcome.exit).toBe(3)
    const refusal = JSON.parse(outcome.stdout)
    expect(refusal).toMatchObject({
      status: "refused",
      code: "COMMAND_FAILED",
      exit_code: 3,
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    })
    expect(refusal.data.remediation).not.toBe(PROFILE_INPUT_REMEDIATION)
    expect(await readdir(test.root)).toEqual([])
    expect(test.credential).not.toHaveBeenCalled()
    expect(test.live).not.toHaveBeenCalled()
  })
})
