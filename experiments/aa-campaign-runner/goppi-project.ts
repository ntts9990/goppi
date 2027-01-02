import { access, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { z } from "zod"

import { assignSplit } from "../../src/evalset/split.js"
import type { SplitPolicy } from "../../src/evalset/types.js"
import { digestOf } from "./digest.js"
import { CampaignError } from "./journal.js"
import type { RequestRule } from "./model-gate.js"
import { runGoppi, type Sandbox } from "./sandbox.js"

export type Task = Readonly<{
  id: string
  /** Where the text comes from. */
  source: string
  /** The text that the model gets. */
  instruction: string
  /** What the grader compares the answer with. */
  expected: string
}>

/** What the goppi project of the study is made of. The same input gives the same harness. */
export type ProjectInput = Readonly<{
  tasks: readonly Task[]
  /** The text of an ES module without imports that has the function `grade(output, expected)`. */
  graderSource: string
  systemPrompt: string
  rule: RequestRule
  /** The port at which Pi finds the model server on 127.0.0.1. */
  port: number
  outputTokens: number
  /** The context length of the model server, for the model definition of Pi. */
  contextLength: number
  sessionTimeoutMs: number
  /** When the study fixed this input. */
  createdAt: string
}>

export const EXTENSION_PATH = "harness/middleware/local-model.mjs"
/** Pi never reads this file. The paired cycle of goppi needs a change, and this one does nothing. */
export const NULL_CHANGE_PATH = "harness/middleware/null-change.txt"
/** Goppi keeps at least one task for its confirm split. It shows this one to no session. */
const UNUSED_TASK_ID = "unused-confirm-task"
const APPROVER = "aa-campaign-runner"
export const CREDENTIAL = { LOCAL_MODEL_KEY: "local-model-has-no-secret" }

const TemplateSchema = z
  .strictObject({
    draft_digest: z.string(),
    runner: z.record(z.string(), z.unknown()),
    verifier: z.looseObject({ profile_identity_digest: z.string() }),
    resources: z.record(z.string(), z.unknown()),
  })
  .readonly()
/** A goppi project with the approved tasks, and the parts of a run plan that every run shares. */
export type Template = z.infer<typeof TemplateSchema> & Readonly<{ project: string }>

/**
 * Builds the project one time in `directory`, and finds it there later. Every arm run gets a copy
 * of it, so all of them start from the same bytes.
 */
export async function openTemplate(
  directory: string,
  input: ProjectInput,
  sandbox: Omit<Sandbox, "project">,
  signal: AbortSignal,
): Promise<Template> {
  const project = join(directory, "project")
  try {
    const text = await readFile(join(directory, "plan.json"), "utf8")
    return { project, ...TemplateSchema.parse(JSON.parse(text)) }
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause
  }
  await mkdir(dirname(directory), { recursive: true, mode: 0o700 })
  const work = await mkdtemp(`${directory}.`)
  try {
    const plan = await buildProject(join(work, "project"), input, sandbox, signal)
    await writeFile(join(work, "plan.json"), JSON.stringify(plan), { mode: 0o600 })
    // The name appears only when everything is there.
    await rename(work, directory)
    return { project, ...plan }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

/**
 * Copies the project for one arm run. A failed preparation can have left an older copy. But a copy
 * that holds an attempt of goppi belongs to an arm run that started, and it must stay.
 */
export async function copyProject(template: Template, project: string): Promise<void> {
  if (await exists(join(project, ".goppi/native-attempts")))
    throw new CampaignError("CAMPAIGN_RECORD_INVALID", `${project} holds sessions that started`)
  await rm(project, { recursive: true, force: true })
  await mkdir(dirname(project), { recursive: true, mode: 0o700 })
  await cp(template.project, project, { recursive: true, preserveTimestamps: true })
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    (cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return false
      throw cause
    },
  )
}

export async function writeProjectFile(
  project: string,
  path: string,
  content: unknown,
  mode = 0o600,
): Promise<void> {
  await mkdir(dirname(join(project, path)), { recursive: true, mode: 0o700 })
  const text = typeof content === "string" ? content : JSON.stringify(content)
  await writeFile(join(project, path), text, { mode })
}

const DraftSchema = z.object({ draft_digest: z.string(), approval_spec_path: z.string() })
const InspectSchema = z.object({ explore_case_ids: z.array(z.string()) })
const ProfileSchema = z.object({
  executable: z.object({ path: z.string(), content_digest: z.string() }),
  pi: z.object({ runner_profile: z.string(), base_profile_identity_digest: z.string() }),
})

async function buildProject(
  project: string,
  input: ProjectInput,
  outside: Omit<Sandbox, "project">,
  signal: AbortSignal,
): Promise<z.infer<typeof TemplateSchema>> {
  await mkdir(project, { mode: 0o700 })
  const goppi = (...command: string[]) => runGoppi({ ...outside, project }, command, signal)
  await goppi("init", "--target", "harness")
  await writeProjectFile(project, "harness/system-prompt.md", input.systemPrompt, 0o644)
  await writeProjectFile(project, EXTENSION_PATH, extensionSource(input), 0o644)
  await writeProjectFile(project, NULL_CHANGE_PATH, nullChange("A"), 0o644)

  const specPath = ".goppi/authoring/evalset.json"
  await writeProjectFile(project, specPath, evalsetSpec(input))
  const draft = DraftSchema.parse(await goppi("evalset", "draft", "--spec", specPath))
  const approval = JSON.parse(await readFile(join(project, draft.approval_spec_path), "utf8"))
  await writeProjectFile(project, draft.approval_spec_path, {
    ...approval,
    decision: "approved",
    // A tool approves, and it says so. The study needs no opinion of a person about the tasks.
    reviewer_id: APPROVER,
    decided_at: input.createdAt,
    leakage_checklist: {
      no_solution_diffs: true,
      no_hidden_verifier_in_authoring: true,
      split_fixed_before_candidate_results: true,
      private_confirm_separated: true,
    },
  })
  const { draft_digest } = draft
  await goppi("evalset", "approve", "--draft", draft_digest, "--spec", draft.approval_spec_path)
  const shown = InspectSchema.parse(await goppi("evalset", "inspect", "--draft", draft_digest))
  // Goppi runs the explore tasks in this order, and the assignment table has the same order.
  if (shown.explore_case_ids.join("\n") !== input.tasks.map(({ id }) => id).join("\n"))
    throw new Error("GOPPI_TASK_ORDER: goppi does not run the tasks of the study in their order")

  const { executable, pi } = ProfileSchema.parse(await goppi("config", "plan", "profile"))
  const verifier = verifierSource(input.graderSource)
  return {
    draft_digest,
    runner: {
      profile: pi.runner_profile,
      executable,
      profile_identity_digest: pi.base_profile_identity_digest,
      provider: "openai_compatible",
      // Goppi wants an https address of a provider. The extension replaces it, and the sandbox
      // has no way to reach it.
      endpoint: "https://local-model.invalid/v1",
      model: input.rule.model,
      ...modelFacts(await goppiVersion(outside.goppi)),
      ordinary_environment_names: [],
      credential_environment_names: Object.keys(CREDENTIAL),
      pi_resources: { extension_entrypoints: [EXTENSION_PATH] },
      transport_wait_seconds: 0,
    },
    verifier: {
      executable,
      profile_identity_digest: digestOf(verifier),
      argv: ["--input-type=module", "-e", verifier],
      protocol: "json_stdio_v2",
    },
    resources: {
      workload_timeout_ms: input.sessionTimeoutMs,
      termination_grace_ms: 1_000,
      stdout_bytes: 1_048_576,
      stderr_bytes: 1_048_576,
    },
  }
}

async function goppiVersion(goppi: string): Promise<string> {
  const program = JSON.parse(await readFile(join(goppi, "package.json"), "utf8"))
  return z.object({ version: z.string() }).parse(program).version
}

/**
 * What the plan says about the model. Goppi 0.0.5, which the study pins, refuses a plan with
 * `declared_model`. A later goppi refuses one without token prices, and one with a reasoning level
 * that no request would carry. The request to the model is the same for both: the extension
 * decides it.
 */
export function modelFacts(version: string) {
  if (version === "0.0.5") return { thinking_level: "low" }
  return {
    declared_model: {
      schema: "goppi.pi_declared_model.v1",
      // Nobody charges for a model on this machine.
      token_prices_usd_per_million: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
    },
  }
}

export function nullChange(value: string): string {
  return `null-change:start\n${value}\nnull-change:end\n`
}

function evalsetSpec(input: ProjectInput): unknown {
  const unused: Task = {
    id: UNUSED_TASK_ID,
    source: APPROVER,
    instruction: "No session gets this task.",
    expected: "",
  }
  return {
    schema: "goppi.evalset_authoring_spec.v1",
    evalset_id: "aa-rate-tasks",
    created_at: input.createdAt,
    // The tasks are public, and so is their split. Only such a set may fix its salt.
    classification: "synthetic_fixture",
    split_policy: splitPolicy(input.tasks.map(({ id }) => id)),
    cases: [...input.tasks, unused].map(({ id, source, instruction, expected }) => ({
      case_id: id,
      family: "text-answer",
      instruction,
      verifier: { verifier_id: "aa-rate-grader", outcome: "binary" },
      verifier_body: JSON.stringify(expected),
      budget: {
        max_steps: input.rule.requestsPerSession,
        max_tokens: input.outputTokens,
        max_cost_usd: 1,
        timeout_ms: input.sessionTimeoutMs,
      },
      source: { kind: "synthetic", reference: source },
    })),
  }
}

/**
 * Looks for a salt that puts every task of the study into the explore split. About one salt in 110
 * does it for 40 tasks. The case set of the project holds the salt.
 */
export function splitPolicy(taskIds: readonly string[]): SplitPolicy {
  for (let count = 1; count <= 100_000; count += 1) {
    const policy: SplitPolicy = {
      schema: "goppi.split_policy.v1",
      algorithm: "sha256_threshold_v1",
      confirm_fraction: 1 / (taskIds.length + 1),
      salt: `aa-rate-${count}`,
    }
    if (
      assignSplit(UNUSED_TASK_ID, policy) === "confirm" &&
      taskIds.every((id) => assignSplit(id, policy) === "explore")
    )
      return policy
  }
  throw new Error("GOPPI_SPLIT_NOT_FOUND: no salt puts every task into the explore split")
}

/** The verifier program: the grader of the study, and the protocol of goppi around it. */
export function verifierSource(graderSource: string): string {
  return `${graderSource}
{
  const request = JSON.parse(process.getBuiltinModule("node:fs").readFileSync(0, "utf8"))
  const { case_id, run_id, variant_id, config_hash, trace_digest, verifier, verifier_runtime_digest } =
    request.expected
  const expected = JSON.parse(request.material.verifierBody)
  // An empty answer would pass an empty expected answer.
  if (typeof expected !== "string" || expected.trim() === "") throw new TypeError("no expected answer")
  const value = grade(request.task.assistant_output, expected)
  if (typeof value !== "boolean") throw new TypeError("grade must return true or false")
  process.stdout.write(
    JSON.stringify({
      schema: "goppi.verifier_response.v2",
      case_id, run_id, variant_id, config_hash, trace_digest, verifier, verifier_runtime_digest,
      outcome: { kind: "binary", value },
    }),
  )
}
`
}

/** The Pi extension that sends each request to the local model, without tools. */
export function extensionSource(input: ProjectInput): string {
  const { rule, port, outputTokens, contextLength } = input
  const baseUrl = `http://127.0.0.1:${port}/v1`
  // Pi writes this one itself, from the model definition.
  const { max_tokens: _written, ...settings } = rule.settings
  const model = {
    id: rule.model,
    name: "Local model",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: contextLength,
    maxTokens: outputTokens,
    compat: { supportsStore: false, maxTokensField: "max_tokens" },
  }
  return `const model = ${JSON.stringify(model, null, 2)}
const baseUrl = ${JSON.stringify(baseUrl)}
const settings = ${JSON.stringify(settings, null, 2)}

export default function (pi) {
  pi.registerProvider("openai_compatible", {
    baseUrl,
    api: "openai-completions",
    apiKey: "$LOCAL_MODEL_KEY",
    models: [model],
  })
  pi.on("session_start", async (_event, context) => {
    await context.modelRegistry.refresh({ allowNetwork: false })
    const local = context.modelRegistry.find("openai_compatible", model.id)
    if (local?.baseUrl !== baseUrl || !(await pi.setModel(local)))
      throw new Error("LOCAL_MODEL_NOT_SELECTED")
    pi.setActiveTools([])
  })
  pi.on("before_provider_request", (event) => ({ ...event.payload, ...settings }))
}
`
}
