// Makes a small trial: a harness repository with two commits, and a private Goppi project that
// compares them. Usage: node make-synthetic-project.mjs <new-directory>
import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

const [target] = process.argv.slice(2)
if (target === undefined) throw new Error("Usage: node make-synthetic-project.mjs <new-directory>")
const root = resolve(target)
const harness = join(root, "harness")
const project = join(root, "project")
// mkdir without `recursive` refuses a directory that exists.
for (const directory of [root, harness, project]) mkdirSync(directory, { mode: 0o700 })

const git = (...args) => execFileSync("git", ["-C", harness, ...args], { encoding: "utf8" }).trim()
function commit(rules) {
  // Codex reads AGENTS.md. Claude Code reads CLAUDE.md.
  for (const file of ["AGENTS.md", "CLAUDE.md"]) writeFileSync(join(harness, file), rules)
  git("add", "--all")
  const identity = ["-c", "user.name=Example", "-c", "user.email=example@example.invalid"]
  git(...identity, "-c", "commit.gpgSign=false", "commit", "--quiet", "--message", "Set the rules")
  return git("rev-parse", "HEAD")
}
git("init", "--quiet")
writeFileSync(join(harness, "orders.txt"), "12\n7\n41\n3\n28\n19\n5\n")
const rules = "Read the file before you answer.\n"
const baseline_commit = commit(rules)
const candidate_commit = commit(
  `${rules}End each answer with the line \`RESULT: <value>\`. Write nothing after that line.\n`,
)

// The verifier is trusted code. The agent does not get this source or `private_material`.
const verifier_source = `
const request = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
const lastLine = request.task.assistant_output.trimEnd().split("\\n").at(-1)
process.stdout.write(JSON.stringify({
  schema: "goppi.assessment_verifier_response.v1",
  request_digest: request.request_digest,
  verifier_runtime_digest: request.verifier.runtime_digest,
  outcome: { kind: "binary", value: lastLine === "RESULT: " + request.material.private_material },
}))`
const makeCase = (case_id, instruction, value) => ({
  case_id,
  instruction,
  private_material: value,
  verifier_source,
  control_pass: `I read the file.\nRESULT: ${value}`,
  control_fail: `The value is ${value}.`,
})
const plan = {
  schema: "goppi.external_paired_plan.v1",
  id: "external-example",
  baseline_commit,
  candidate_commit,
  repeats: 2,
  cases: [
    makeCase("count-orders", "How many lines does orders.txt have?", "7"),
    makeCase("largest-order", "What is the largest number in orders.txt?", "41"),
  ],
}
// For `eosa pair-binary`. The assumptions hold for this trial only. Review them for your own cases.
const policy = {
  schema: "paired_binary_policy.v1",
  seed: 1,
  permutation_iterations: 10_000,
  bootstrap_iterations: 1_000,
  confidence: 0.95,
  max_work: 2_000_000,
  assumptions: { independent_units: true, sign_flip_invariance: true, fixed_sample: true },
}
for (const [file, value] of Object.entries({ "plan.json": plan, "eosa-policy.json": policy }))
  writeFileSync(join(project, file), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
console.log(`Harness repository: ${harness}\nGoppi project: ${project}`)
