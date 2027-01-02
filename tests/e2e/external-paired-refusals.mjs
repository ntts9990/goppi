/**
 * Causes each refusal of `goppi assessment paired-*` that a person can cause with the built CLI,
 * shows the command and the screen, then does what the screen says and checks that it works.
 *
 *   pnpm run build && node tests/e2e/external-paired-refusals.mjs [--compare <other dist/cli.mjs>]
 *
 * With --compare, an earlier build gets the same files. The refusal codes, the exit codes and the
 * bytes of all stored files must be the same. It runs local verifiers only, and no model.
 */
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const cli = fileURLToPath(new URL("../../dist/cli.mjs", import.meta.url))
const compareAt = process.argv.indexOf("--compare")
const earlier = compareAt === -1 ? undefined : resolve(process.argv[compareAt + 1] ?? "")
const work = mkdtempSync(join(tmpdir(), "goppi-refusals-"))

const write = (path, value) =>
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 })
// With a file named "kill" in the project, the verifier ends the process that watches it.
const verifier = `const fs=require("node:fs");if(fs.existsSync("kill"))process.kill(process.ppid,"SIGKILL")
const r=JSON.parse(fs.readFileSync(0,"utf8"));process.stdout.write(JSON.stringify({schema:"goppi.assessment_verifier_response.v1",request_digest:r.request_digest,verifier_runtime_digest:r.verifier.runtime_digest,outcome:{kind:"binary",value:r.task.assistant_output===r.material.private_material}}))`
const plan = (id) => ({
  schema: "goppi.external_paired_plan.v1",
  id,
  baseline_commit: "a".repeat(40),
  candidate_commit: "b".repeat(40),
  repeats: 2,
  cases: ["one", "two"].map((case_id) => ({
    case_id,
    instruction: "Write the exact answer.",
    private_material: case_id,
    verifier_source: verifier,
    control_pass: case_id,
    control_fail: "wrong",
  })),
})
const provenance = "operator_declared_unverified"
const tool = { provenance, name: "some-cli", version: "1" }
const file = (change = {}) => ({
  schema: "goppi.external_paired_submission.v2",
  case_id: "one",
  arm: "candidate",
  repeat_index: 0,
  artifact: { kind: "final_answer", text: "one" },
  tool,
  ...change,
})
const hostile = "\u001b[31m\u0007\u202eFAKE_KEY\nRemediation: forged"
const store = ".goppi/external-paired/pair-a"
const slotFile = `${store}/submissions/one-candidate-0.json`

const submit = (note, body, code, slot = {}) => {
  const { id = "pair-a", caseId = "one", repeat = "0" } = slot
  const options = ["--assessment", id, "--case", caseId, "--arm", "candidate", "--repeat", repeat]
  return { note, body, code, args: ["paired-submit", ...options, "--input", "submission.json"] }
}
const command = (name) => (note, code, before) => ({
  note,
  code,
  before,
  args: [name, "--assessment", "pair-a"],
})
const grade = command("paired-grade")
const show = command("paired-show")
const newId = [
  {
    note: "Follow the advice: seal the plan with a new ID",
    before: (at) => write(join(at, "new-plan.json"), plan("pair-b")),
    args: ["paired-seal", "--spec", "new-plan.json"],
  },
  submit("and submit there", file(), undefined, { id: "pair-b" }),
  { note: "and grade there", args: ["paired-grade", "--assessment", "pair-b"], observed: 1 },
]
const save = (at, path) => cpSync(join(at, path), join(at, "saved"))
const restore = (path) => (at) => write(join(at, path), readFileSync(join(at, "saved"), "utf8"))
const alter = (path, change) => (at) => {
  save(at, path)
  write(join(at, path), change(readFileSync(join(at, path), "utf8")))
}
const CODE = (name) => `EXTERNAL_PAIRED_${name}`
const FORMAT = CODE("SUBMISSION_FORMAT_INVALID")

const scenarios = {
  "1 a format error": [
    submit("tool.model is empty", file({ tool: { ...tool, model: "" } }), FORMAT),
    submit("The corrected file for the same slot", file(), "IMMUTABLE_CONFLICT"),
    submit("Follow the advice: a different, empty slot", file({ repeat_index: 1 }), undefined, {
      repeat: "1",
    }),
    ...newId,
  ],
  "2 a slot that has a submission": [
    submit("The first file", file()),
    submit("The same file again is not refused", file()),
    submit(
      "A different answer",
      file({ artifact: { kind: "patch", text: "x" } }),
      "IMMUTABLE_CONFLICT",
    ),
    submit("A file with a format error", file({ tool: 5 }), "IMMUTABLE_CONFLICT"),
    ...newId,
  ],
  "3 a file for another slot": [
    submit(
      "Two fields differ",
      file({ case_id: "two", repeat_index: 1 }),
      CODE("SUBMISSION_SLOT_MISMATCH"),
    ),
    submit("Follow the advice: correct the file", file()),
  ],
  "4 a slot that is not in the plan": [
    submit("A different case", file(), CODE("SLOT_INVALID"), { caseId: "three" }),
    submit("A repeat that is too high", file(), CODE("SLOT_INVALID"), { repeat: "2" }),
    submit("Follow the advice: correct the options", file()),
  ],
  "5 a repo_head artifact": [
    submit(
      "A valid repo_head file",
      file({
        artifact: {
          kind: "repo_head",
          commit: "a".repeat(40),
          bundle_digest: `sha256:${"a".repeat(64)}`,
          build_script: "build.sh",
        },
      }),
      CODE("ARTIFACT_KIND_MISMATCH"),
    ),
    submit("Follow the advice: a final answer", file()),
  ],
  "6 a graded assessment": [
    submit("The first file", file()),
    { ...grade("Grade with 7 empty slots"), observed: 1 },
    submit("An empty slot after the grading", file({ repeat_index: 1 }), CODE("ALREADY_GRADED"), {
      repeat: "1",
    }),
    ...newId,
  ],
  "7 a grading that stopped before its report": [
    submit("The first file", file()),
    grade("Grade"),
    {
      ...submit("An empty slot", file({ repeat_index: 1 }), CODE("GRADING_STARTED"), {
        repeat: "1",
      }),
      before: (at) => {
        for (const name of ["report", "common-input", "pair-binary-input"])
          rmSync(join(at, store, `${name}.json`))
      },
    },
    grade(
      "A stored submission changed",
      CODE("CHANGED_DURING_GRADING"),
      alter(slotFile, (text) => text.replace('"answer":"one"', '"answer":"two"')),
    ),
    {
      ...grade("Follow the advice: restore it and grade", undefined, restore(slotFile)),
      observed: 1,
    },
    ...newId,
  ],
  "8 a stored submission in the wrong slot": [
    submit("The first file", file()),
    grade("Its record is copied to repeat 1", CODE("CAPTURE_INVALID"), (at) =>
      cpSync(join(at, slotFile), join(at, slotFile.replace("-0.", "-1."))),
    ),
    {
      ...submit(
        "Follow the advice: restore, then use the slots",
        file({ repeat_index: 1 }),
        undefined,
        {
          repeat: "1",
        },
      ),
      before: (at) => rmSync(join(at, slotFile.replace("-0.", "-1."))),
    },
    { ...grade("and grade"), observed: 2 },
  ],
  "9 files of another grading": [
    submit("The first file", file()),
    grade("A different eosa input is stored, but no report", CODE("OTHER_GRADING"), (at) =>
      write(join(at, store, "common-input.json"), "{}"),
    ),
    {
      ...grade("Follow the advice: remove the files and grade", undefined, (at) =>
        rmSync(join(at, store, "common-input.json")),
      ),
      observed: 1,
    },
  ],
  "10 a verifier that did not stop correctly": [
    submit("The first file", file()),
    grade("The verifier ends its supervisor", CODE("CLEANUP_UNRESOLVED"), (at) =>
      write(join(at, "kill"), ""),
    ),
    {
      ...grade("Follow the advice: grade again", undefined, (at) => rmSync(join(at, "kill"))),
      observed: 1,
    },
  ],
  "11 a changed eosa input": [
    grade("Grade"),
    show(
      "common-input.json changed",
      CODE("EXPORT_INVALID"),
      alter(`${store}/common-input.json`, () => "{}"),
    ),
    grade("paired-grade reads the same report", CODE("EXPORT_INVALID")),
    show("Follow the advice: restore it", undefined, restore(`${store}/common-input.json`)),
  ],
  "12 a report of another plan": [
    ...newId,
    grade("Grade"),
    show("The report of pair-b is copied here", CODE("REPORT_INVALID"), (at) => {
      save(at, `${store}/report.json`)
      cpSync(
        join(at, store.replace("pair-a", "pair-b"), "report.json"),
        join(at, store, "report.json"),
      )
    }),
    show("Follow the advice: restore it", undefined, restore(`${store}/report.json`)),
  ],
  "13 a moved project": [
    grade("Grade"),
    {
      ...show("The project directory was moved", CODE("REPORT_INVALID"), (at) =>
        renameSync(at, `${at}-moved`),
      ),
      at: "-moved",
    },
    show("Follow the advice: move it back", undefined, (at) => renameSync(`${at}-moved`, at)),
  ],
  "14 hostile text in the file": [
    submit(
      "Control characters and forged keys in values and in unknown names",
      file({
        [hostile]: 1,
        arm: hostile,
        tool: { provenance: hostile, name: hostile, version: "1", [hostile]: hostile },
        execution: {
          provenance,
          [hostile]: 1,
          cost: { currency: hostile, amount: 1, [hostile]: 1 },
        },
      }),
      FORMAT,
    ),
    submit("An unknown schema", { schema: hostile, [hostile]: 1 }, FORMAT, { repeat: "1" }),
    submit("Not JSON", hostile, FORMAT, { caseId: "two" }),
  ],
}

function run(program, cwd, args) {
  return new Promise((done) =>
    execFile(process.execPath, [program, "assessment", ...args], { cwd }, (error, stdout, stderr) =>
      done({ exit: error === null ? 0 : error.code, text: stdout + stderr, stdout }),
    ),
  )
}
const storedFiles = (at) =>
  readdirSync(join(at, ".goppi"), { recursive: true })
    .sort()
    .map((name) => join(at, ".goppi", name))
    .filter((path) => statSync(path).isFile())
    .map((path) => [path, createHash("sha256").update(readFileSync(path)).digest("hex")])

/** Does all steps in one directory. The path is the same for each build, because reports hold it. */
async function play(program, at, steps, onStep) {
  rmSync(at, { recursive: true, force: true })
  cpSync(join(work, "sealed"), at, { recursive: true })
  const outcomes = []
  for (const step of steps) {
    step.before?.(at)
    if (step.body !== undefined) write(join(at, "submission.json"), step.body)
    const cwd = at + (step.at ?? "")
    const json = await run(program, cwd, [...step.args, "--json"])
    const { data } = JSON.parse(json.stdout)
    outcomes.push([step.note, json.exit, data.failure_code ?? null])
    if (onStep !== undefined) await onStep(step, cwd, json, data)
  }
  const stored = storedFiles(at)
  rmSync(at, { recursive: true })
  return { outcomes, stored }
}

async function check(name, steps) {
  const at = join(work, name.replaceAll(" ", "-"))
  const lines = [`\n=== ${name}`]
  const now = await play(cli, at, steps, async (step, cwd, json, data) => {
    lines.push(`\n# ${step.note}`, `$ goppi assessment ${step.args.join(" ")} --human`)
    assert.equal(data.failure_code, step.code, `${name}: ${step.note}`)
    assert.equal(json.exit, step.code === undefined ? 0 : 3, `${name}: ${step.note}`)
    if (step.observed !== undefined) assert.equal(data.counts.observed, step.observed, step.note)
    if (step.code === undefined) {
      lines.push(`(accepted${data.counts ? `: ${JSON.stringify(data.counts)}` : ""})`)
      return
    }
    // A refused command gives the same refusal again, so the screen can be read in a second run.
    const screen = await run(cli, cwd, [...step.args, "--human"])
    assert.ok(screen.text.includes(data.remediation), `${name}: the screen shows the advice`)
    assert.doesNotMatch(json.text + screen.text, /FAKE_KEY|forged|\\u001b|\\u202e|\\x1b/u)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: this looks for control characters.
    assert.doesNotMatch(json.text + screen.text, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/u)
    lines.push(screen.text.trimEnd())
  })
  if (earlier !== undefined) {
    assert.deepEqual(await play(earlier, at, steps), now, `${name}: the earlier build differs`)
    lines.push(
      `\n(same codes, exit codes and ${now.stored.length} stored files as the earlier build)`,
    )
  }
  return lines.join("\n")
}

try {
  assert.ok(existsSync(cli), "run pnpm run build first")
  const sealed = join(work, "sealed")
  cpSync(mkdtempSync(join(work, "empty-")), sealed, { recursive: true })
  write(join(sealed, "plan.json"), plan("pair-a"))
  assert.equal((await run(cli, sealed, ["paired-seal", "--spec", "plan.json"])).exit, 0)
  const entries = Object.entries(scenarios)
  const results = entries.map(() => "")
  let next = 0
  const worker = async () => {
    while (next < entries.length) {
      const index = next++
      results[index] = await check(...entries[index])
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker))
  console.log(results.join("\n"))
  console.log(`\nAll ${entries.length} scenarios agree with their advice.`)
  console.log(
    "Not caused here: SEAL_INVALID needs the local key (a CLI test covers it). CAPTURE_TOO_LARGE and PRIMARY_SLOT_MISSING have no known input.",
  )
} finally {
  rmSync(work, { recursive: true, force: true })
}
