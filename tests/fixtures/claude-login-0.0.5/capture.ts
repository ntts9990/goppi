/**
 * Makes `records.json` with the published `@ntts9990/goppi@0.0.5` command and a fake Claude Code
 * CLI. No current source of Goppi takes part in a record, no login is read and no model is called.
 * See README.md for the commands.
 *
 * Records keep absolute paths. Use a new work directory whose path names no person or computer.
 */
import { spawn } from "node:child_process"
import { chmod, copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"

const work = process.argv[2]
if (work === undefined || !isAbsolute(work)) throw new Error("name an absolute work directory")
const WORK = work
const ROOT = join(WORK, "project")
const NODE = join(WORK, "bin/node")
const CLAUDE = join(WORK, "bin/claude")
/** The CLI reports this directory as its login. It holds no login. */
const LOGIN = join(WORK, "claude-login")
const EXAMPLE = ".goppi/examples/local/better"
const REVIEWER = "goppi-0.0.5-record-fixture"
/** One case of each split. */
const CASES = ["synthetic-arithmetic-001", "synthetic-arithmetic-002"]
const MARKER = "// GOPPI:EVOLVE:arithmetic-operation"
/** The records name the owner of a run. This module keeps the name of the computer out of them. */
const FIXTURE_HOST = `data:text/javascript,${encodeURIComponent(
  [
    'import os from "node:os"',
    'import { syncBuiltinESMExports } from "node:module"',
    'os.hostname = () => "fixture-host"',
    "syncBuiltinESMExports()",
  ].join("\n"),
)}`
/** What only an execution needs: private copies of programs, attempt journals and their key. */
const NOT_READ = [
  "cache",
  "examples",
  "native-attempts",
  "native-authentication-key.json",
  "native-runtime",
].map((name) => `.goppi/${name}/`)

/** Claude Code 2.1.341 with a claude.ai login, as far as Goppi 0.0.5 looks at it. */
const FAKE_CLAUDE = `#!${NODE}
const args=process.argv.slice(2);const directory=process.env.CLAUDE_CONFIG_DIR;
if(args.includes("--version")){process.stdout.write("2.1.341 (Claude Code)\\n");process.exit(0)}
if(args[0]==="auth"&&args[1]==="status"){process.stdout.write(JSON.stringify({loggedIn:true,authMethod:"claude.ai",configDirectory:directory})+"\\n");process.exit(0)}
if(!directory||process.env.ANTHROPIC_API_KEY)process.exit(9);
const session=args[args.indexOf("--session-id")+1];const model=args[args.indexOf("--model")+1];
const output={answer:"yes"};const id="toolu_claude_native";
const events=[
{type:"system",subtype:"init",session_id:session,tools:["StructuredOutput"]},
{type:"assistant",message:{model,content:[{type:"tool_use",id,name:"StructuredOutput",input:output}]}},
{type:"user",message:{content:[{type:"tool_result",tool_use_id:id,content:"formatter accepted"}]}},
{type:"result",subtype:"success",is_error:false,num_turns:2,session_id:session,total_cost_usd:0.0125,usage:{input_tokens:11,output_tokens:7,cache_read_input_tokens:2,cache_creation_input_tokens:3},structured_output:output}
];
process.stdout.write(events.map((event)=>JSON.stringify(event)).join("\\n")+"\\n");
`

const PACKAGE = join(WORK, "app/node_modules/@ntts9990/goppi")
const published = JSON.parse(await readFile(join(PACKAGE, "package.json"), "utf8"))
if (published.name !== "@ntts9990/goppi" || published.version !== "0.0.5")
  throw new Error("the records must come from the published 0.0.5 package")

await mkdir(ROOT, { mode: 0o700 })
await mkdir(LOGIN, { mode: 0o700 })
await mkdir(join(WORK, "bin"), { recursive: true })
await mkdir(join(WORK, "home"), { recursive: true })
await copyFile(process.execPath, NODE)
await chmod(NODE, 0o755)
await writeFile(CLAUDE, FAKE_CLAUDE, { mode: 0o755 })

// The key of the records is public, so it protects nothing outside this fixture.
await writePrivate(
  ".goppi/local-integrity/key.json",
  JSON.stringify({ key_hex: "22".repeat(32), schema: "goppi.local_integrity_key.v1" }),
)
await goppi("init", "example", "--scenario", "better")
await goppi("init", "--target", "./harness")
await goppi("config", "identity", "enroll")
// 0.0.5 runs Claude Code with a system prompt and without tools.
await rm(join(ROOT, "harness/tools"), { recursive: true })
await writeFile(
  join(ROOT, "harness/system-prompt.md"),
  `Arithmetic task.\n${MARKER}:START\nUse subtraction.\n${MARKER}:END\n`,
)
await edit("evalset-authoring.json", (value) => ({
  ...value,
  cases: value["cases"]
    .filter(({ case_id }: { case_id: string }) => CASES.includes(case_id))
    .map((item: { budget: object }) => ({
      ...item,
      budget: { ...item.budget, max_cost_usd: 0.5, max_steps: 4, timeout_ms: 120_000 },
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
  reviewer_id: REVIEWER,
}))
await goppi(
  "evalset",
  "approve",
  "--draft",
  "synthetic-local-better-v1",
  "--spec",
  `${EXAMPLE}/evalset-approval.json`,
)
const { runner } = await goppi(
  "config",
  "plan",
  "profile",
  "--agent",
  "claude-account",
  "--executable",
  CLAUDE,
  "--config-dir",
  LOGIN,
  "--model",
  "claude-sonnet-4-20250514",
)
const plan = JSON.parse(await readFile(join(ROOT, EXAMPLE, "native-plan-authoring.json"), "utf8"))
const resources = { ...plan.resources, workload_timeout_ms: 120_000 }

await writePrivate(
  ".goppi/authoring/claude-baseline-plan.json",
  JSON.stringify({
    schema: "goppi.baseline_discovery_plan_authoring.v2",
    plan_id: "claude-baseline",
    approved_draft: "synthetic-local-better-v1",
    backend: "native",
    runner,
    verifier: plan.verifier,
    resources,
    rollout_budget: {
      max_fresh_runner_attempts: 1,
      max_reported_cost_usd: 1,
      reported_cost_is_not_provider_billing_cap: true,
    },
    retention_profile: "verdict_only",
  }),
)
const prepared = await goppi(
  "baseline",
  "prepare",
  "--spec",
  ".goppi/authoring/claude-baseline-plan.json",
  "--run",
  "claude-baseline",
)
await writePrivate(
  ".goppi/authoring/claude-baseline-grant.json",
  JSON.stringify({
    ...prepared["authorization_template"],
    authorization_id: "claude-baseline-grant",
    authorized_by: REVIEWER,
    authorized_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    max_reported_cost_usd: 1,
  }),
)
await goppi(
  "baseline",
  "execute",
  "--run",
  "claude-baseline",
  "--authorization",
  ".goppi/authoring/claude-baseline-grant.json",
)

await edit("proposal-import.json", (value) => ({
  ...value,
  target: {
    component: "system_prompt",
    path: "harness/system-prompt.md",
    evolve_block: {
      id: "arithmetic-operation",
      start_marker: `${MARKER}:START`,
      end_marker: `${MARKER}:END`,
    },
    replacement: "Use addition.",
  },
  rollout_budget: { ...value["rollout_budget"], max_cost_usd: 1, max_runs: 6 },
}))
await goppi("propose", "import", "--spec", `${EXAMPLE}/proposal-import.json`)
await edit("native-plan-authoring.json", (value) => ({
  ...value,
  runner,
  resources,
  measurement_policy: {
    ...value["measurement_policy"],
    fixed_horizon: {
      ...value["measurement_policy"].fixed_horizon,
      minimum_pairs: 1,
      alpha: 0.49,
    },
  },
}))
await goppi("config", "plan", "seal", "--spec", `${EXAMPLE}/native-plan-authoring.json`)
await goppi(
  "cycle",
  "--plan",
  "synthetic-local-better-proposal-v1-native-plan",
  "--run",
  "claude-paired",
)

const paths = (await readdir(ROOT, { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile())
  .map((entry) => join(entry.parentPath, entry.name).slice(ROOT.length + 1))
  .filter((path) => !NOT_READ.some((prefix) => `${path}/`.startsWith(prefix)))
  .sort()
const records: Record<string, string> = {}
for (const path of paths) records[path] = await readFile(join(ROOT, path), "utf8")
await writeFile(
  join(dirname(fileURLToPath(import.meta.url)), "records.json"),
  `${JSON.stringify(records, null, 2)}\n`,
)

// biome-ignore lint/suspicious/noExplicitAny: The output of the published command has no local type.
async function goppi(...args: string[]): Promise<Record<string, any>> {
  const child = spawn(
    NODE,
    ["--import", FIXTURE_HOST, join(PACKAGE, "dist/cli.mjs"), ...args, "--json"],
    {
      cwd: ROOT,
      // Only these values exist in the command's environment.
      env: { HOME: join(WORK, "home"), PATH: `${join(WORK, "bin")}:/usr/bin:/bin` },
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
