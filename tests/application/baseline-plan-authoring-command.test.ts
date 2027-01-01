import { createHash } from "node:crypto"
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { BASELINE_PLAN_INLINE_VERIFIER_BYTE_LIMIT } from "../../src/application/baseline-discovery/authoring.js"
import { BaselineDiscoveryPlanAuthoringV2Schema } from "../../src/application/baseline-discovery/contracts.js"
import { commandUsage } from "../../src/application/command-usage.js"
import { createLocalCommandPort } from "../../src/application/live-execution/command.js"
import { PI_THINKING_LEVELS } from "../../src/application/live-execution/pi-declared-model.js"
import { isLocalCommand } from "../../src/application/local-command.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import { runCli } from "../../src/cli/run.js"

const roots: string[] = []
const PRIVATE_CANARY = "C21_PRIVATE_VERIFIER_CANARY"
const PATH_CANARY = "c21-private-path-canary.cjs"
const CREDENTIAL_CANARY = "C21_CREDENTIAL_CANARY"
const REMEDIATION =
  "Use the exact `goppi config baseline-plan draft` syntax with an explicit --provider, --model, --credential-env (and --endpoint <https-url> for openai_compatible), safe aliases or digest, attempts from 1 through 400, a positive plain decimal cost, and a nonempty private project-relative verifier file of at most 65,536 UTF-8 bytes. Model facts for openai_compatible: --token-prices input=<usd>,output=<usd>,cache_read=<usd>,cache_write=<usd> (US dollars for one million tokens), --request-api <chat_completions|responses>, --reasoning-field reasoning_effort, --output-limit-field <max_tokens|max_completion_tokens>, --input-types text,image, and --thinking-level <none|minimal|low|medium|high|xhigh|max>."
const TOKEN_PRICES = "input=0.6,output=2.2,cache_read=0.11,cache_write=0.6"

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture(source = `\uFEFF// ${PRIVATE_CANARY} 한글\nprocess.stdout.write("ok")\n`) {
  const root = await mkdtemp(join(tmpdir(), "baseline-plan-authoring-"))
  roots.push(root)
  await mkdir(join(root, ".goppi"), { mode: 0o700 })
  await mkdir(join(root, ".goppi/authoring"), { mode: 0o700 })
  const verifierPath = `.goppi/authoring/${PATH_CANARY}`
  await writeFile(join(root, verifierPath), source, { mode: 0o600 })
  await chmod(join(root, verifierPath), 0o600)
  const credential = vi.fn(async () => {
    throw new Error("credential access")
  })
  const live = vi.fn(async () => {
    throw new Error("live execution")
  })
  const service = createApplicationCommandService({
    executeLiveCommand: live,
    executeLocalCommand: createLocalCommandPort({ resolveCredential: credential }),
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
        stdout: (value) => {
          stdout += value
        },
        stderr: (value) => {
          stderr += value
        },
      },
      service,
    )
    return { exit, stdout, stderr }
  }
  return { root, source, verifierPath, credential, live, invoke }
}

function draftArgs(verifierPath: string): string[] {
  return [
    "config",
    "baseline-plan",
    "draft",
    "--plan-id",
    "baseline-plan-1",
    "--approved-draft",
    "approved-evalset-1",
    "--provider",
    "openai_compatible",
    "--endpoint",
    "https://models.example.com/v1",
    "--model",
    "example-model-1",
    "--credential-env",
    "EXAMPLE_PROVIDER_API_KEY",
    "--token-prices",
    TOKEN_PRICES,
    "--verifier",
    verifierPath,
    "--max-fresh-runner-attempts",
    "20",
    "--max-reported-cost-usd",
    "0.25",
  ]
}

describe("baseline plan authoring command", () => {
  it("emits the existing v2 plan deterministically without writes, credentials, or execution", async () => {
    const test = await fixture()
    const before = await inventory(test.root)
    const raw = await test.invoke([...draftArgs(test.verifierPath), "--json"])
    const repeated = await test.invoke([
      "config",
      "baseline-plan",
      "draft",
      "--credential-env",
      "EXAMPLE_PROVIDER_API_KEY",
      "--model",
      "example-model-1",
      "--provider",
      "openai_compatible",
      "--endpoint",
      "https://models.example.com/v1",
      "--token-prices",
      "cache_write=0.6,cache_read=0.11,output=2.2,input=0.6",
      "--max-reported-cost-usd",
      "0.25",
      "--verifier",
      test.verifierPath,
      "--approved-draft",
      "approved-evalset-1",
      "--max-fresh-runner-attempts",
      "20",
      "--plan-id",
      "baseline-plan-1",
      "--json",
    ])
    expect(raw.exit).toBe(0)
    expect(repeated).toEqual(raw)
    const plan = BaselineDiscoveryPlanAuthoringV2Schema.parse(JSON.parse(raw.stdout))
    expect(plan).toMatchObject({
      schema: "goppi.baseline_discovery_plan_authoring.v2",
      plan_id: "baseline-plan-1",
      approved_draft: "approved-evalset-1",
      backend: "native",
      runner: {
        profile: "pi_1_8_0",
        provider: "openai_compatible",
        endpoint: "https://models.example.com/v1",
        model: "example-model-1",
        ordinary_environment_names: [],
        credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
        pi_resources: { extension_entrypoints: [] },
        declared_model: {
          schema: "goppi.pi_declared_model.v1",
          token_prices_usd_per_million: {
            input: 0.6,
            output: 2.2,
            cache_read: 0.11,
            cache_write: 0.6,
          },
        },
      },
      verifier: {
        executable: plan.runner.executable,
        argv: ["--input-type=commonjs", "-e", test.source],
        protocol: "json_stdio_v2",
      },
      resources: {
        workload_timeout_ms: 120_000,
        termination_grace_ms: 1_000,
        stdout_bytes: 67_108_864,
        stderr_bytes: 1_048_576,
      },
      rollout_budget: {
        max_fresh_runner_attempts: 20,
        max_reported_cost_usd: 0.25,
        reported_cost_is_not_provider_billing_cap: true,
      },
      retention_profile: "audit_private",
    })
    expect(plan.verifier.profile_identity_digest).toBe(
      `sha256:${createHash("sha256").update(test.source, "utf8").digest("hex")}`,
    )
    const envelope = await test.invoke([...draftArgs(test.verifierPath), "--json-envelope"])
    expect(envelope.exit).toBe(0)
    expect(JSON.parse(envelope.stdout).data).toEqual(plan)
    expect(await inventory(test.root)).toEqual(before)
    expect(test.credential).not.toHaveBeenCalled()
    expect(test.live).not.toHaveBeenCalled()
  })

  it("renders a source-free human review with budgets, resources, retention, and no-effect boundaries", async () => {
    const test = await fixture()
    const human = await test.invoke([...draftArgs(test.verifierPath), "--human"])
    expect(human.exit).toBe(0)
    expect(human.stdout).toContain(
      "Plan: baseline-plan-1; approved draft reference: approved-evalset-1",
    )
    expect(human.stdout).toContain("Model: example-model-1; verifier digest: sha256:")
    expect(human.stdout).toContain(
      "Declared token prices (US dollars for one million tokens): input 0.6; output 2.2; cache read 0.11; cache write 0.6",
    )
    expect(human.stdout).toContain("Reasoning level in the model requests: not sent")
    expect(human.stdout).toContain("Runner attempts: 20; Pi-reported cost limit: $0.25")
    expect(human.stdout).toContain("timeout 120000 ms")
    expect(human.stdout).toContain("Retention: audit_private; explicit extension entrypoints: 0")
    expect(human.stdout).toContain("did not inspect the harness")
    expect(human.stdout).toContain("did not")
    for (const canary of [PRIVATE_CANARY, PATH_CANARY, CREDENTIAL_CANARY]) {
      expect(human.stdout).not.toContain(canary)
      expect(human.stderr).not.toContain(canary)
    }
  })

  it("accepts the exact byte ceiling and preserves BOM and Unicode bytes", async () => {
    const prefix = "\uFEFF// 한글\n"
    const source =
      prefix + "x".repeat(BASELINE_PLAN_INLINE_VERIFIER_BYTE_LIMIT - Buffer.byteLength(prefix))
    expect(Buffer.byteLength(source)).toBe(BASELINE_PLAN_INLINE_VERIFIER_BYTE_LIMIT)
    const test = await fixture(source)
    const result = await test.invoke([...draftArgs(test.verifierPath), "--json"])
    expect(result.exit).toBe(0)
    const plan = JSON.parse(result.stdout)
    expect(plan.verifier.argv[2]).toBe(source)
    expect(plan.verifier.profile_identity_digest).toBe(
      `sha256:${createHash("sha256").update(Buffer.from(source)).digest("hex")}`,
    )
  })

  it("limits content, model, and budget changes to their owned plan fields", async () => {
    const test = await fixture("// first\n")
    const initial = JSON.parse(
      (await test.invoke([...draftArgs(test.verifierPath), "--json"])).stdout,
    )

    const modelArgs = draftArgs(test.verifierPath)
    modelArgs[modelArgs.indexOf("--model") + 1] = "example-model-2"
    const changedModel = JSON.parse((await test.invoke([...modelArgs, "--json"])).stdout)
    expect({ ...changedModel.runner, model: initial.runner.model }).toEqual(initial.runner)
    expect({ ...changedModel, runner: initial.runner }).toEqual(initial)

    const budgetArgs = draftArgs(test.verifierPath)
    budgetArgs[budgetArgs.indexOf("--max-fresh-runner-attempts") + 1] = "21"
    budgetArgs[budgetArgs.indexOf("--max-reported-cost-usd") + 1] = "0.5"
    const changedBudget = JSON.parse((await test.invoke([...budgetArgs, "--json"])).stdout)
    expect({ ...changedBudget, rollout_budget: initial.rollout_budget }).toEqual(initial)

    await writeFile(join(test.root, test.verifierPath), "// second 한글\n", { mode: 0o600 })
    const changedVerifier = JSON.parse(
      (await test.invoke([...draftArgs(test.verifierPath), "--json"])).stdout,
    )
    expect({
      ...changedVerifier.verifier,
      argv: initial.verifier.argv,
      profile_identity_digest: initial.verifier.profile_identity_digest,
    }).toEqual(initial.verifier)
    expect({ ...changedVerifier, verifier: initial.verifier }).toEqual(initial)
    expect(changedVerifier.verifier.argv[2]).toBe("// second 한글\n")
    expect(changedVerifier.verifier.profile_identity_digest).not.toBe(
      initial.verifier.profile_identity_digest,
    )
  })

  it("refuses a one-byte overflow before producing a plan", async () => {
    const test = await fixture(`${"x".repeat(BASELINE_PLAN_INLINE_VERIFIER_BYTE_LIMIT - 1)}é`)
    expect(Buffer.byteLength(test.source)).toBe(BASELINE_PLAN_INLINE_VERIFIER_BYTE_LIMIT + 1)
    const result = await test.invoke([...draftArgs(test.verifierPath), "--json"])
    expectRedactedRawRefusal(result)
  })

  it.each([
    ["attempts zero", "--max-fresh-runner-attempts", "0"],
    ["attempts fraction", "--max-fresh-runner-attempts", "1.5"],
    ["attempts exponent", "--max-fresh-runner-attempts", "1e2"],
    ["attempts sign", "--max-fresh-runner-attempts", "+1"],
    ["attempts leading zero", "--max-fresh-runner-attempts", "01"],
    ["attempts above bound", "--max-fresh-runner-attempts", "401"],
    ["attempts overflow", "--max-fresh-runner-attempts", "999999999999999999999"],
    ["cost empty", "--max-reported-cost-usd", ""],
    ["cost zero", "--max-reported-cost-usd", "0"],
    ["cost negative", "--max-reported-cost-usd", "-1"],
    ["cost exponent", "--max-reported-cost-usd", "1e2"],
    ["cost sign", "--max-reported-cost-usd", "+1"],
    ["cost leading zero", "--max-reported-cost-usd", "00.1"],
    ["cost NaN", "--max-reported-cost-usd", "NaN"],
    ["cost Infinity", "--max-reported-cost-usd", "Infinity"],
    ["cost overflow", "--max-reported-cost-usd", "9".repeat(400)],
    ["invalid model", "--model", "bad model!"],
    ["invalid plan alias", "--plan-id", "unsafe alias"],
    ["invalid draft reference", "--approved-draft", "unsafe reference"],
    ["prices without cache prices", "--token-prices", "input=1,output=2"],
    ["price negative", "--token-prices", "input=-1,output=2,cache_read=1,cache_write=1"],
    ["price repeated", "--token-prices", "input=1,input=1,output=2,cache_read=1,cache_write=1"],
    ["price unknown name", "--token-prices", "input=1,output=2,cache_read=1,cache_write=1,x=1"],
    ["price not a number", "--token-prices", "input=free,output=2,cache_read=1,cache_write=1"],
  ])("refuses invalid scalar: %s", async (_name, flag, value) => {
    const test = await fixture()
    const args = draftArgs(test.verifierPath)
    args[args.indexOf(flag) + 1] = value
    expectRedactedRawRefusal(await test.invoke([...args, "--json"]))
    expect(test.credential).not.toHaveBeenCalled()
    expect(test.live).not.toHaveBeenCalled()
  })

  it("refuses a model without token prices, and says why and how to correct it", async () => {
    const test = await fixture()
    const args = draftArgs(test.verifierPath)
    args.splice(args.indexOf("--token-prices"), 2)
    const json = await test.invoke([...args, "--json-envelope"])
    expect(json.exit).toBe(3)
    expect(JSON.parse(json.stdout)).toMatchObject({
      status: "refused",
      data: {
        failure_code: "TOKEN_PRICES_REQUIRED",
        message: expect.stringContaining("cannot keep the cost cap"),
        remediation: expect.stringContaining("--token-prices"),
      },
    })
    const human = await test.invoke([...args, "--human"])
    expect(`${human.stdout}${human.stderr}`).toMatch(/^ERROR: Goppi cannot keep the cost cap/u)
  })

  it("sends a selected reasoning level only when the model is declared to accept it", async () => {
    const test = await fixture()
    const args = [...draftArgs(test.verifierPath), "--thinking-level", "high"]
    const refused = await test.invoke([...args, "--json-envelope"])
    expect(refused.exit).toBe(3)
    expect(JSON.parse(refused.stdout).data).toMatchObject({
      failure_code: "REASONING_FIELD_REQUIRED",
      message: expect.stringContaining("would not send the level"),
    })
    const accepted = await test.invoke([
      ...args,
      "--reasoning-field",
      "reasoning_effort",
      "--human",
    ])
    expect(accepted.stdout).toContain("Reasoning level in the model requests: high")
    const unknownField = await test.invoke([...args, "--reasoning-field", "thinking", "--json"])
    expectRedactedRawRefusal(unknownField)
  })

  it.each(PI_THINKING_LEVELS)(
    "writes the Responses API and the level %s into the plan as they are given",
    async (level) => {
      const test = await fixture()
      const args = [
        ...draftArgs(test.verifierPath),
        "--request-api",
        "responses",
        "--thinking-level",
        level,
      ]
      const drafted = await test.invoke([...args, "--json"])
      expect(drafted.exit).toBe(0)
      const plan = JSON.parse(drafted.stdout)
      expect(plan.runner).toMatchObject({
        thinking_level: level,
        declared_model: { request_api: "responses" },
      })
      expect(plan.runner.declared_model).not.toHaveProperty("reasoning_request_field")
      const human = await test.invoke([...args, "--human"])
      expect(human.stdout).toContain("API of the model requests: Responses\n")
      expect(human.stdout).toContain(`Reasoning level in the model requests: ${level}\n`)
    },
  )

  it("refuses an unknown API or level, and names no API when the options name none", async () => {
    const test = await fixture()
    const args = draftArgs(test.verifierPath)
    for (const extra of [
      ["--request-api", "completions"],
      ["--request-api", "responses", "--thinking-level", "ultra"],
    ])
      expectRedactedRawRefusal(await test.invoke([...args, ...extra, "--json"]))
    expect((await test.invoke([...args, "--json"])).stdout).not.toContain("request_api")
  })

  it("writes the request field of the output limit into the plan", async () => {
    const test = await fixture()
    const args = draftArgs(test.verifierPath)
    const plan = async (extra: readonly string[]) => {
      const result = await test.invoke([...args, ...extra, "--json"])
      expect(result.exit).toBe(0)
      return JSON.parse(result.stdout)
    }
    const field = ["--output-limit-field", "max_completion_tokens"]
    expect(JSON.stringify(await plan(field))).toContain(
      '"output_limit_request_field":"max_completion_tokens"',
    )
    expect(JSON.stringify(await plan([]))).not.toContain("output_limit_request_field")
    expectRedactedRawRefusal(
      await test.invoke([...args, "--output-limit-field", "max_output_tokens", "--json"]),
    )
  })

  it("writes the input types into the plan, and shows them only for such a plan", async () => {
    const test = await fixture()
    const args = draftArgs(test.verifierPath)
    const plan = async (extra: readonly string[]) => {
      const result = await test.invoke([...args, ...extra, "--json"])
      expect(result.exit).toBe(0)
      return JSON.parse(result.stdout)
    }
    const [text, images] = [await plan([]), await plan(["--input-types", "text,image"])]
    expect(JSON.stringify(text)).not.toContain("input_types")
    expect(images.runner.declared_model.input_types).toEqual(["text", "image"])
    delete images.runner.declared_model.input_types
    expect(images).toEqual(text)
    const shown = "Input types that the plan declares for the model: text, image\n"
    const human = await test.invoke([...args, "--input-types", "text,image", "--human"])
    expect(human.stdout).toContain(shown)
    expect((await test.invoke([...args, "--human"])).stdout).not.toContain("Input types")
  })

  it.each([
    ...["image", "text", "image,text", "text, image", "text,image,audio", "text,image,"],
    ...["text,text", "TEXT,IMAGE", "text;image", '["text","image"]', " ", ""],
    `text,${PRIVATE_CANARY}`,
  ])("refuses the input types %j of an option, and names the correct value", async (value) => {
    const test = await fixture()
    const profile = ["config", "plan", "profile", "--context", "baseline-no-extensions"]
    const selection = [
      ...["--provider", "openai_compatible", "--endpoint", "https://provider.invalid/v1"],
      ...["--model", "m", "--credential-env", "A_KEY"],
    ]
    for (const command of [draftArgs(test.verifierPath), [...profile, ...selection]]) {
      const refused = await test.invoke([...command, "--input-types", value, "--json-envelope"])
      expectInputTypesRefusal(
        refused,
        "INPUT_TYPES_NOT_VALID",
        "The only valid value of --input-types is text,image.",
      )
      expect(refused.stdout + refused.stderr).not.toContain(PRIVATE_CANARY)
    }
    expect(test.credential).not.toHaveBeenCalled()
    expect(test.live).not.toHaveBeenCalled()
  })

  it("keeps the general refusal for another wrong option", async () => {
    const test = await fixture()
    const args = [...draftArgs(test.verifierPath), "--input-types", "text,image"]
    for (const wrong of [
      ["--request-api", "other"],
      ["--thinking-level", "other"],
    ])
      expectRedactedRawRefusal(await test.invoke([...args, ...wrong, "--json"]))
    // No value at all is a wrong command, not a wrong value.
    expect((await test.invoke([...args.slice(0, -1), "--json-envelope"])).stdout).toContain(
      "LOCAL_COMMAND_INPUT_INVALID",
    )
  })

  it("refuses input types for a built-in provider, and says why and how to correct it", async () => {
    const test = await fixture()
    const args = draftArgs(test.verifierPath)
    args[args.indexOf("--provider") + 1] = "openrouter"
    args.splice(args.indexOf("--endpoint"), 2)
    args.splice(args.indexOf("--token-prices"), 2)
    const profile = ["config", "plan", "profile", "--context", "baseline-no-extensions"]
    const selection = ["--provider", "openrouter", "--model", "m", "--credential-env", "A_KEY"]
    for (const command of [args, [...profile, ...selection]])
      expectInputTypesRefusal(
        await test.invoke([...command, "--input-types", "text,image", "--json-envelope"]),
        "INPUT_TYPES_NOT_SUPPORTED",
        "provider is not openai_compatible",
      )
    expectInputTypesRefusal(
      await test.invoke([
        ...["config", "plan", "profile", "--agent", "claude-account", "--executable", "/x"],
        ...["--credential-env", "A_KEY", "--model", "m", "--input-types", "text,image"],
        "--json-envelope",
      ]),
      "INPUT_TYPES_NOT_SUPPORTED",
      "runner is Claude Code",
    )
    // Only `--context` is missing, so this is not a plan for Claude Code.
    const incomplete = await test.invoke([
      ...["config", "plan", "profile", ...selection, "--input-types", "text,image", "--json"],
    ])
    expect(JSON.parse(incomplete.stdout).failure_code).toBe("LOCAL_COMMAND_INPUT_INVALID")
  })

  it.each([
    ["baseline", "prepare", "--run", "input-types"],
    ["config", "plan", "seal"],
    ["config", "docker-plan", "seal"],
  ])("refuses input types that a written plan cannot use: %s %s", async (...command) => {
    const test = await fixture()
    const compatible = { profile: "pi_1_8_0", provider: "openai_compatible" }
    const input_types = ["text", "image"]
    for (const [runner, code, reason] of [
      [
        { profile: "claude_code_2_1_341_native", declared_model: { input_types } },
        "INPUT_TYPES_NOT_SUPPORTED",
        "runner is Claude Code",
      ],
      [
        { profile: "pi_1_8_0", provider: "openrouter", declared_model: { input_types } },
        "INPUT_TYPES_NOT_SUPPORTED",
        "provider is not openai_compatible",
      ],
      [{ ...compatible, input_types }, "INPUT_TYPES_NOT_VALID", "in runner.declared_model"],
      [
        { ...compatible, declared_model: { input_types: ["image"] } },
        "INPUT_TYPES_NOT_VALID",
        "The only valid form",
      ],
    ] as const) {
      const spec = ".goppi/authoring/input-types.json"
      await writeFile(join(test.root, spec), JSON.stringify({ runner }), { mode: 0o600 })
      expectInputTypesRefusal(
        await test.invoke([...command, "--spec", spec, "--json-envelope"]),
        code,
        reason,
      )
    }
    expect(test.credential).not.toHaveBeenCalled()
    expect(test.live).not.toHaveBeenCalled()
  })

  it.each([
    ["missing flag", (args: string[]) => args.filter((value) => value !== "--model")],
    ["duplicate flag", (args: string[]) => [...args, "--model", "example-model-2"]],
    ["unknown flag", (args: string[]) => [...args, "--unknown", "value"]],
    ["missing value", (args: string[]) => [...args.slice(0, args.indexOf("--model") + 1)]],
  ])("refuses %s with the exact private-safe syntax remediation", async (_name, mutate) => {
    const test = await fixture()
    const result = await test.invoke([...mutate(draftArgs(test.verifierPath)), "--json-envelope"])
    expect(result.exit).toBe(3)
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: "refused",
      code: "COMMAND_INPUT_INVALID",
      exit_code: 3,
      data: { failure_code: "LOCAL_COMMAND_INPUT_INVALID", remediation: REMEDIATION },
    })
    expect(result.stdout).not.toContain(PRIVATE_CANARY)
    expect(result.stdout).not.toContain(CREDENTIAL_CANARY)
  })

  it.each([
    "missing",
    "empty",
    "whitespace",
    "nul",
    "invalid-utf8",
    "absolute",
    "outside",
    "symlink",
    "wrong-mode",
    "wrong-parent-mode",
  ])("refuses unsafe verifier material (%s) without disclosing path or content", async (kind) => {
    const test = await fixture()
    let selected = test.verifierPath
    const absolute = join(test.root, ".goppi/authoring", PATH_CANARY)
    if (kind === "missing") selected = `.goppi/authoring/missing-${PATH_CANARY}`
    if (kind === "empty") await writeFile(absolute, "", { mode: 0o600 })
    if (kind === "whitespace") await writeFile(absolute, " \n\t", { mode: 0o600 })
    if (kind === "nul") await writeFile(absolute, `// ${PRIVATE_CANARY}\0`, { mode: 0o600 })
    if (kind === "invalid-utf8") await writeFile(absolute, Buffer.from([0xff]), { mode: 0o600 })
    if (kind === "absolute") selected = absolute
    if (kind === "outside") selected = `../${PATH_CANARY}`
    if (kind === "symlink") {
      const link = join(test.root, ".goppi/authoring/link-canary.cjs")
      await symlink(absolute, link)
      selected = ".goppi/authoring/link-canary.cjs"
    }
    if (kind === "wrong-mode") await chmod(absolute, 0o644)
    if (kind === "wrong-parent-mode") await chmod(join(test.root, ".goppi/authoring"), 0o755)
    expectRedactedRawRefusal(await test.invoke([...draftArgs(selected), "--json"]))
    const result = await test.invoke([...draftArgs(selected), "--human"])
    expect(result.exit).toBe(3)
    expect(result.stdout).toContain("LOCAL_COMMAND_INPUT_INVALID")
    expect(result.stdout).toContain(REMEDIATION)
    for (const canary of [PRIVATE_CANARY, PATH_CANARY, CREDENTIAL_CANARY, absolute]) {
      expect(result.stdout).not.toContain(canary)
      expect(result.stderr).not.toContain(canary)
    }
  })

  it("routes only the baseline-plan draft action locally and documents the exact syntax", async () => {
    const test = await fixture()
    const base = {
      schema: "goppi.command_request.v1" as const,
      command: "config" as const,
      format: "json" as const,
      host: { kind: "cli" as const, trusted: true, has_ui: false },
      system: {
        cwd: test.root,
        env: {},
        node_version: process.version,
        platform: process.platform,
      },
    }
    expect(isLocalCommand({ ...base, args: ["baseline-plan", "draft"] })).toBe(true)
    expect(isLocalCommand({ ...base, args: ["baseline-plan", "prepare"] })).toBe(false)
    expect(commandUsage("config")).toContain(
      "goppi config baseline-plan draft --plan-id <safe-alias> --approved-draft <alias-or-digest>",
    )
    expect(commandUsage("config")).toContain(
      "goppi config plan profile --agent claude-account --executable <absolute-path>",
    )
    expect(commandUsage("config")).toContain(
      "Historical Claude preview model calls remain refused.",
    )
  })
})

function expectInputTypesRefusal(
  result: { exit: number; stdout: string },
  code: string,
  reason: string,
): void {
  expect(result.exit).toBe(3)
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "refused",
    data: {
      failure_code: code,
      message: expect.stringContaining(reason),
      remediation: expect.stringMatching(
        /input_types.*No model was called, and no grant was used/u,
      ),
    },
  })
}

function expectRedactedRawRefusal(result: { exit: number; stdout: string; stderr: string }): void {
  expect(result.exit).toBe(3)
  expect(JSON.parse(result.stdout)).toEqual({
    failure_code: "LOCAL_COMMAND_INPUT_INVALID",
    remediation: REMEDIATION,
  })
  for (const canary of [PRIVATE_CANARY, PATH_CANARY, CREDENTIAL_CANARY]) {
    expect(result.stdout).not.toContain(canary)
    expect(result.stderr).not.toContain(canary)
  }
}

async function inventory(root: string): Promise<readonly string[]> {
  const values: string[] = []
  async function visit(relative: string): Promise<void> {
    const entries = await readdir(join(root, relative), { withFileTypes: true })
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const child = relative === "" ? entry.name : `${relative}/${entry.name}`
      const stats = await lstat(join(root, child))
      if (entry.isDirectory()) {
        values.push(`d:${child}:${stats.mode & 0o777}`)
        await visit(child)
      } else {
        values.push(
          `f:${child}:${stats.mode & 0o777}:${createHash("sha256")
            .update(await readFile(join(root, child)))
            .digest("hex")}`,
        )
      }
    }
  }
  await visit("")
  return values
}
