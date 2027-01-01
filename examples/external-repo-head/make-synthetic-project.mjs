// Makes a small trial for repo_head cases: a private Goppi project with a plan, and four
// repositories with a bundle file and a submission file for each.
// Usage: node make-synthetic-project.mjs <new-directory> --image <image@sha256:digest>
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

const usage = "Usage: node make-synthetic-project.mjs <new-directory> --image <image@sha256:digest>"
const [target, option, image] = process.argv.slice(2)
if (target === undefined || option !== "--image" || !/^[^@\s]+@sha256:[a-f0-9]{64}$/u.test(image))
  throw new Error(usage)
const root = resolve(target)
const project = join(root, "project")
const repositories = join(root, "repositories")
// mkdir without `recursive` refuses a directory that exists.
for (const directory of [root, project, repositories]) mkdirSync(directory, { mode: 0o700 })

// The build script and the program are the same in each repository. Only the calculation differs.
const BUILD = "#!/bin/sh\nset -eu\nmkdir out\ncp src/answer.sh out/answer\nchmod 755 out/answer\n"
const program = (calculation) => `#!/bin/sh\nread a b\necho $((${calculation}))\n`
const cases = [
  {
    case_id: "sum",
    instruction: "Make out/answer. It reads two integers from stdin and prints their sum.",
    right: "a + b",
    wrong: "a - b",
    expected: ["5\n", "-3\n"],
  },
  {
    case_id: "product",
    instruction: "Make out/answer. It reads two integers from stdin and prints their product.",
    right: "a * b",
    wrong: "a + b",
    expected: ["6\n", "-4\n"],
  },
]
// The hidden test: each exercise runs the built program in a new container with this stdin.
const exercises = [
  { id: "small", argv: ["./out/answer"], stdin: "2 3\n" },
  { id: "negative", argv: ["./out/answer"], stdin: "-4 1\n" },
]

// The verifier is trusted code. It runs on this computer, not in a container. It gets one
// observation of the exercises as `task.assistant_output`. No submitted program can read this
// source or `private_material`.
const verifier_source = `
const request = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
let value = false
try {
  const expected = JSON.parse(request.material.private_material)
  const seen = JSON.parse(request.task.assistant_output)
  value =
    seen.schema === "goppi.repo_head_observation.v1" &&
    seen.exercises.length === expected.length &&
    seen.exercises.every(
      (exercise, index) =>
        exercise.exit_code === 0 &&
        Buffer.from(exercise.stdout_base64, "base64").toString("utf8") === expected[index],
    )
} catch {}
process.stdout.write(JSON.stringify({
  schema: "goppi.assessment_verifier_response.v1",
  request_digest: request.request_digest,
  verifier_runtime_digest: request.verifier.runtime_digest,
  outcome: { kind: "binary", value },
}))`
// An observation that the verifier must fail: each program printed 0.
const control_fail_observation = JSON.stringify({
  schema: "goppi.repo_head_observation.v1",
  exercises: exercises.map(({ id }) => ({
    id,
    exit_code: 0,
    signal: null,
    stdout_base64: Buffer.from("0\n").toString("base64"),
    stderr_base64: "",
  })),
})

const plan = {
  schema: "goppi.external_paired_plan.v2",
  id: "repo-head-example",
  // A plan names the two versions of the harness that you compare. This trial has no harness.
  baseline_commit: "1".repeat(40),
  candidate_commit: "2".repeat(40),
  repeats: 2,
  cases: cases.map(({ case_id, instruction, right, expected }) => ({
    case_id,
    grader: "repo_head",
    instruction,
    private_material: JSON.stringify(expected),
    verifier_source,
    image,
    exercises,
    limits: { build_timeout_ms: 120_000, exercise_timeout_ms: 30_000 },
    // Goppi builds and runs this repository before each submission. It must pass.
    control_submission: {
      build_script: "build.sh",
      files: [
        { path: "build.sh", text: BUILD, executable: true },
        { path: "src/answer.sh", text: program(right) },
      ],
    },
    control_fail_observation,
  })),
}
writeFileSync(join(project, "plan.json"), `${JSON.stringify(plan, null, 2)}\n`, { mode: 0o600 })

/** Makes one repository with one commit, its bundle file and its submission file. */
function submit(case_id, arm, calculation) {
  const slot = `${case_id}-${arm}-0`
  const repository = join(repositories, `${case_id}-${arm}`)
  mkdirSync(join(repository, "src"), { recursive: true })
  writeFileSync(join(repository, "build.sh"), BUILD, { mode: 0o755 })
  writeFileSync(join(repository, "src/answer.sh"), program(calculation))
  const git = (...args) =>
    execFileSync("git", ["-C", repository, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim()
  // Goppi reads a bundle of a SHA-1 repository only.
  git("init", "--quiet", "--object-format=sha1")
  git("add", "--all")
  // The build script must be executable in the tree, also where the file system has no such bit.
  git("update-index", "--chmod=+x", "build.sh")
  const identity = ["-c", "user.name=Example", "-c", "user.email=example@example.invalid"]
  git(
    ...identity,
    "-c",
    "commit.gpgSign=false",
    "commit",
    "--quiet",
    "--message",
    "Add the program",
  )
  const bundle = join(project, `${slot}.bundle`)
  git("bundle", "create", bundle, "HEAD")
  // Goppi reads the bundle only when no other user has access to it.
  chmodSync(bundle, 0o600)
  const submission = {
    schema: "goppi.external_paired_submission.v2",
    case_id,
    arm,
    repeat_index: 0,
    artifact: {
      kind: "repo_head",
      commit: git("rev-parse", "HEAD"),
      bundle_digest: `sha256:${createHash("sha256").update(readFileSync(bundle)).digest("hex")}`,
      build_script: "build.sh",
    },
    tool: { provenance: "operator_declared_unverified", name: "synthetic-example", version: "1" },
  }
  writeFileSync(join(project, `${slot}.json`), `${JSON.stringify(submission, null, 2)}\n`, {
    mode: 0o600,
  })
  return `goppi assessment paired-submit --assessment ${plan.id} --case ${case_id} --arm ${arm} --repeat 0 --input ${slot}.json --bundle ${slot}.bundle --human`
}
// The baseline repository has the incorrect calculation. The candidate has the correct one.
const submissions = cases.flatMap(({ case_id, right, wrong }) => [
  submit(case_id, "baseline", wrong),
  submit(case_id, "candidate", right),
])

console.log(
  [
    `Repositories: ${repositories}`,
    `Goppi project: ${project}`,
    "Run these commands in the Goppi project:",
    "goppi assessment paired-seal --spec plan.json --human",
    ...submissions,
    `goppi assessment paired-grade --assessment ${plan.id} --human`,
  ].join("\n"),
)
