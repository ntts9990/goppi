/**
 * Makes the records in `project/` with the published `@ntts9990/goppi@0.0.5` command, a real Pi and
 * a fake provider on loopback. No current source of Goppi takes part in a record.
 *
 *   npm install --prefix <work-directory>/app @ntts9990/goppi@0.0.5
 *   pnpm exec tsx tests/fixtures/goppi-0.0.5-compatible-endpoint/capture.ts <work-directory> [stdout-limit]
 *
 * Records keep absolute paths. Use a new work directory whose path names no person or computer.
 *
 * The plan sets `thinking_level: "high"`, and each response reports 1.1 million tokens. Goppi 0.0.5
 * stored a cost of 0 and the level. The provider received no level: see `requests.json`.
 *
 * `stdout-limit` writes the one file `../stdout-limit-records/goppi-0.0.5.json` instead. There, each
 * answer is correct, but the old version reasons for so long that its output passes the
 * `stdout_bytes` of the plan. Its work directory was a mounted disk image, `/Volumes/goppi-0.0.5-records`,
 * because the public snapshot refuses a temporary or home directory of macOS.
 */
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { chmod, copyFile, cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"

import {
  installProviderRedirect,
  longReasoning,
  PROVIDER_REDIRECT_EXTENSION,
  startFakeOpenAiProvider,
} from "../../support/fake-openai-provider.js"

const STDOUT_LIMIT = process.argv[3] === "stdout-limit"
const FIXTURE = dirname(fileURLToPath(import.meta.url))
const work = process.argv[2]
if (work === undefined || !isAbsolute(work)) throw new Error("name an absolute work directory")
const WORK = work
const ROOT = join(WORK, "project")
const NODE = join(WORK, "bin/node")
const EXAMPLE = ".goppi/examples/local/better"
const ENDPOINT = "https://models.example.com/v1"
const CREDENTIAL_NAME = "EXAMPLE_PROVIDER_API_KEY"
const CASES = ["synthetic-arithmetic-002", "synthetic-arithmetic-003", "synthetic-arithmetic-001"]
const AUTHORIZED_AT = new Date()
/** The records name the owner of a run. This module keeps the name of the computer out of them. */
const FIXTURE_HOST = `data:text/javascript,${encodeURIComponent(
  [
    'import os from "node:os"',
    'import { syncBuiltinESMExports } from "node:module"',
    'os.hostname = () => "fixture-host"',
    "syncBuiltinESMExports()",
  ].join("\n"),
)}`
/** What only an execution needs: the copied Node.js, workspaces, attempt journals and their key. */
const NOT_READ = [
  "authoring",
  "cache",
  "examples",
  "native-attempts",
  "native-authentication-key.json",
  "native-runtime",
  "workspaces",
].map((name) => join(ROOT, ".goppi", name))

const PACKAGE = join(WORK, "app/node_modules/@ntts9990/goppi")
const published = JSON.parse(await readFile(join(PACKAGE, "package.json"), "utf8"))
if (published.name !== "@ntts9990/goppi" || published.version !== "0.0.5")
  throw new Error("the records must come from the published 0.0.5 package")

await mkdir(ROOT, { mode: 0o700 })
await mkdir(join(WORK, "bin"), { recursive: true })
await mkdir(join(WORK, "home"), { recursive: true })
await copyFile(process.execPath, NODE)
await chmod(NODE, 0o755)

const provider = await startFakeOpenAiProvider(
  STDOUT_LIMIT
    ? {
        usage: () => ({ prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 }),
        ...longReasoning("baseline", 300),
      }
    : {
        usage: () => ({
          prompt_tokens: 1_000_000,
          completion_tokens: 100_000,
          total_tokens: 1_100_000,
        }),
      },
)
try {
  // The key of the records is public, so it protects nothing outside this fixture.
  await writePrivate(
    ".goppi/local-integrity/key.json",
    JSON.stringify({ key_hex: "22".repeat(32), schema: "goppi.local_integrity_key.v1" }),
  )
  await goppi("init", "example", "--scenario", "better")
  await goppi("init", "--target", "./harness")
  await goppi("config", "identity", "enroll")
  await installProviderRedirect(ROOT, { endpoint: ENDPOINT, baseUrl: provider.baseUrl })
  await edit("evalset-authoring.json", (value) => ({
    ...value,
    cases: value["cases"]
      .filter(({ case_id }: { case_id: string }) => CASES.includes(case_id))
      .map((item: { budget: object }) => ({
        ...item,
        budget: { ...item.budget, max_cost_usd: 1, max_steps: 4, timeout_ms: 120_000 },
      })),
  }))
  await goppi("evalset", "draft", "--spec", `${EXAMPLE}/evalset-authoring.json`)
  await edit("evalset-approval.json", (value) => ({
    ...value,
    case_ids: [...CASES].sort(),
    decided_at: "2026-12-22T00:00:00Z",
    leakage_checklist: {
      no_hidden_verifier_in_authoring: true,
      no_solution_diffs: true,
      private_confirm_separated: true,
      split_fixed_before_candidate_results: true,
    },
    reviewer_id: "goppi-0.0.5-record-fixture",
  }))
  await goppi(
    "evalset",
    "approve",
    "--draft",
    "synthetic-local-better-v1",
    "--spec",
    `${EXAMPLE}/evalset-approval.json`,
  )
  const identity = await goppi("config", "plan", "profile")
  const plan = JSON.parse(await readFile(join(ROOT, EXAMPLE, "native-plan-authoring.json"), "utf8"))
  const runner = {
    profile: "pi_1_8_0",
    executable: identity["executable"],
    profile_identity_digest: identity["pi"].base_profile_identity_digest,
    provider: "openai_compatible",
    endpoint: ENDPOINT,
    model: "example-model-1",
    thinking_level: "high",
    ordinary_environment_names: [],
    credential_environment_names: [CREDENTIAL_NAME],
    pi_resources: { extension_entrypoints: [PROVIDER_REDIRECT_EXTENSION] },
  }
  const resources = { ...plan.resources, workload_timeout_ms: 120_000 }

  await writePrivate(
    ".goppi/authoring/baseline-plan.json",
    JSON.stringify({
      schema: "goppi.baseline_discovery_plan_authoring.v2",
      plan_id: "stored-baseline",
      approved_draft: "synthetic-local-better-v1",
      backend: "native",
      runner,
      verifier: plan.verifier,
      resources,
      rollout_budget: {
        max_fresh_runner_attempts: 2,
        max_reported_cost_usd: 0.01,
        reported_cost_is_not_provider_billing_cap: true,
      },
      retention_profile: "verdict_only",
    }),
  )
  const prepared = await goppi(
    "baseline",
    "prepare",
    "--spec",
    ".goppi/authoring/baseline-plan.json",
    "--run",
    "stored-baseline",
  )
  await writePrivate(
    ".goppi/authoring/baseline-grant.json",
    JSON.stringify({
      ...prepared["authorization_template"],
      authorization_id: "stored-baseline-grant",
      authorized_by: "goppi-0.0.5-record-fixture",
      authorized_at: AUTHORIZED_AT.toISOString(),
      expires_at: new Date(AUTHORIZED_AT.getTime() + 3_600_000).toISOString(),
      max_reported_cost_usd: 0.01,
    }),
  )
  await goppi(
    "baseline",
    "execute",
    "--run",
    "stored-baseline",
    "--authorization",
    ".goppi/authoring/baseline-grant.json",
  )

  await edit("proposal-import.json", (value) => ({
    ...value,
    rollout_budget: { max_cost_usd: 0.01, max_runs: 12 },
  }))
  await goppi("propose", "import", "--spec", `${EXAMPLE}/proposal-import.json`)
  await edit("native-plan-authoring.json", (value) => ({ ...value, runner, resources }))
  await goppi("config", "plan", "seal", "--spec", `${EXAMPLE}/native-plan-authoring.json`)
  await goppi(
    "cycle",
    "--plan",
    "synthetic-local-better-proposal-v1-native-plan",
    "--run",
    "stored-paired",
    ...(STDOUT_LIMIT ? [] : ["--pause-after", "same_batch"]),
  )
} finally {
  await provider.close()
}

if (STDOUT_LIMIT) {
  await writeStdoutLimitRecords()
  process.exit(0)
}

await rm(join(FIXTURE, "project"), { recursive: true, force: true })
await cp(ROOT, join(FIXTURE, "project"), {
  recursive: true,
  filter: (path) => !NOT_READ.includes(path),
})
await writeFile(
  join(FIXTURE, "requests.json"),
  `${JSON.stringify(
    provider.requests.map(({ body }) => ({
      ...body,
      messages: undefined,
      tools: undefined,
    })),
    null,
    2,
  )}\n`,
)
const files = (await readdir(join(FIXTURE, "project"), { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile())
  .map((entry) => join(entry.parentPath, entry.name).slice(join(FIXTURE, "project").length + 1))
  .sort()
await writeFile(
  join(FIXTURE, "manifest.json"),
  `${JSON.stringify(
    {
      schema: "goppi.published_record_fixture_manifest.v1",
      producer: { package: "@ntts9990/goppi", version: "0.0.5" },
      files: await Promise.all(
        files.map(async (path) => ({
          path,
          sha256: createHash("sha256")
            .update(await readFile(join(FIXTURE, "project", path)))
            .digest("hex"),
        })),
      ),
    },
    null,
    2,
  )}\n`,
)

async function writeStdoutLimitRecords(): Promise<void> {
  const read = (await readdir(ROOT, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => path.startsWith(join(ROOT, ".goppi/")))
    .filter((path) => !NOT_READ.some((name) => path === name || path.startsWith(`${name}/`)))
    .sort()
  const files = await Promise.all(
    read.map(async (path) => [path.slice(ROOT.length + 1), await readFile(path, "utf8")] as const),
  )
  const target = join(FIXTURE, "../stdout-limit-records/goppi-0.0.5.json")
  await mkdir(dirname(target), { recursive: true })
  await writeFile(
    target,
    `${JSON.stringify({ producer: { package: "@ntts9990/goppi", version: "0.0.5" }, files: Object.fromEntries(files) }, null, 2)}\n`,
  )
}

// biome-ignore lint/suspicious/noExplicitAny: The output of the published command has no local type.
async function goppi(...args: string[]): Promise<Record<string, any>> {
  const child = spawn(
    NODE,
    ["--import", FIXTURE_HOST, join(PACKAGE, "dist/cli.mjs"), ...args, "--json"],
    {
      cwd: ROOT,
      // Only these values exist in the command's environment. The key is synthetic.
      env: {
        HOME: join(WORK, "home"),
        PATH: `${join(WORK, "bin")}:/usr/bin:/bin`,
        [CREDENTIAL_NAME]: "fake-provider-key-000000",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  )
  const output = { stdout: "", stderr: "" }
  child.stdout.on("data", (chunk) => {
    output.stdout += chunk
  })
  child.stderr.on("data", (chunk) => {
    output.stderr += chunk
  })
  const code = await new Promise((resolve) => child.once("close", resolve))
  process.stderr.write(`goppi ${args.slice(0, 2).join(" ")}: exit ${code}\n`)
  // Exit 2 reports a run that completed and is paused or has missing evidence.
  if (code !== 0 && code !== 2) throw new Error(output.stdout + output.stderr)
  const result = JSON.parse(output.stdout)
  return result.schema === "goppi.command_result.v1" ? result.data : result
}

async function writePrivate(path: string, text: string): Promise<void> {
  await mkdir(dirname(join(ROOT, path)), { recursive: true, mode: 0o700 })
  await writeFile(join(ROOT, path), text, { mode: 0o600 })
}

async function edit(
  name: string,
  // biome-ignore lint/suspicious/noExplicitAny: The example's authoring files have no local type.
  change: (value: Record<string, any>) => unknown,
): Promise<void> {
  const path = join(ROOT, EXAMPLE, name)
  await writeFile(path, JSON.stringify(change(JSON.parse(await readFile(path, "utf8")))))
}
