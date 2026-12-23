import assert from "node:assert/strict"
import { test } from "node:test"

import { assertNoFailureTurnedGreen } from "./ci-workflow.mjs"

// A small workflow with every construct the real workflows use: a step condition on
// cancellation, a job condition on the event, a one-line `&&` command, a whole `name=$(...)`
// assignment in a block scalar, a quoted command and step environment variables.
const base = [
  "name: CI",
  "on:",
  "  pull_request:",
  "permissions:",
  "  contents: read",
  "jobs:",
  "  checks:",
  "    name: Quality / Linux",
  "    runs-on: ubuntu-26.04",
  "    steps:",
  "      - uses: actions/checkout@v0",
  "      - run: pnpm run test:e2e",
  "      - name: Quick gate",
  "        run: pnpm run quality:quick",
  "      - name: Native runtime tests",
  "        run: pnpm run test:native:runtime",
  "      - name: Upload the report",
  "        if: ${{ !cancelled() }}",
  '        run: "pnpm run upload"',
  "      - name: List the stages",
  "        run: |",
  "          stages=$(node scripts/quality.mjs acceptance --ci-stages)",
  '          echo "stages=$stages" >> "$GITHUB_OUTPUT"',
  "  report:",
  "    name: Full / Linux",
  "    needs: [checks]",
  "    if: ${{ !cancelled() && (github.event_name != 'workflow_dispatch') }}",
  "    runs-on: ubuntu-26.04",
  "    steps:",
  "      - name: Require the checks",
  "        env:",
  "          CHECKS: ${{ needs.checks.result }}",
  '        run: test "$CHECKS" = success && pnpm run build',
  "",
].join("\n")

const E2E = "      - run: pnpm run test:e2e\n"
const NATIVE = "      - name: Native runtime tests\n        run: pnpm run test:native:runtime\n"
const QUICK = "        run: pnpm run quality:quick\n"
const JOB = "    name: Quality / Linux\n"
const STEP = "      - name: Quick gate\n"
const REPORT = "    if: ${{ !cancelled() && (github.event_name"
const replaceIn = (from, to) => (workflow) => {
  assert.ok(workflow.includes(from), `the base workflow contains ${JSON.stringify(from)}`)
  return workflow.replace(from, to)
}
const run = (command) => replaceIn(E2E, `      - run: ${command}\n`)
const block = (...lines) =>
  replaceIn(E2E, `      - run: |\n${lines.map((line) => `          ${line}\n`).join("")}`)

/** Each way a check could pass after its command failed; every one must be refused. */
const mutations = [
  ["job continue-on-error", replaceIn(JOB, `${JOB}    continue-on-error: true\n`)],
  [
    "step continue-on-error",
    replaceIn(NATIVE, `${NATIVE.replace("run:", "continue-on-error: true\n        run:")}`),
  ],
  ["quoted continue-on-error key", replaceIn(JOB, `${JOB}    "continue-on-error": true\n`)],
  [
    "continue-on-error in a flow mapping",
    replaceIn(E2E, `      - { name: x, continue-on-error: true, run: pnpm run test:e2e }\n`),
  ],
  [
    "step shell without -e",
    replaceIn(NATIVE, NATIVE.replace("run:", "shell: bash {0}\n        run:")),
  ],
  ["job default shell", replaceIn(JOB, `${JOB}    defaults:\n      run:\n        shell: sh {0}\n`)],
  ["BASH_ENV", replaceIn(JOB, `${JOB}    env:\n      BASH_ENV: ./quiet.sh\n`)],
  ["SHELLOPTS", replaceIn(JOB, `${JOB}    env:\n      SHELLOPTS: braceexpand\n`)],
  ["run in a flow sequence mapping", replaceIn(E2E, `      - {run: "pnpm run test:e2e"}\n`)],
  ["job if: false", replaceIn(JOB, `${JOB}    if: false\n`)],
  ["step if: ${{ false }}", replaceIn(STEP, `${STEP}        if: \${{ false }}\n`)],
  ["step if: always()", replaceIn(STEP, `${STEP}        if: always()\n`)],
  ["folded if: always()", replaceIn(STEP, `${STEP}        if: >-\n          always()\n`)],
  ["quoted if key", replaceIn(STEP, `${STEP}        'if': always() && github.event_name\n`)],
  [
    "job if: always() under the removal step's name",
    replaceIn(JOB, "    name: Remove job temporary directory\n    if: always()\n"),
  ],
  ["always() &&", replaceIn(REPORT, "    if: ${{ always() && (github.event_name")],
  [
    "success() || failure()",
    replaceIn(REPORT, "    if: ${{ success() || failure() && (github.event_name"),
  ],
  [
    "... || failure()",
    replaceIn(REPORT, "    if: ${{ github.event_name != 'x' || failure() || (github.event_name"),
  ],
  ["|| true", run("pnpm run test:e2e || true")],
  ["|| :", run("pnpm run test:e2e || :")],
  ["|| exit 0", run("pnpm run test:e2e || exit 0")],
  ["|| printf", run("pnpm run test:e2e || printf x")],
  ["folded || true", replaceIn(QUICK, `${QUICK}          || true\n`)],
  ["cmd; true", run("pnpm run test:e2e; true")],
  ['quoted "cmd; true"', run('"pnpm run test:e2e; true"')],
  ["pipe to tee", run("pnpm run test:e2e | tee e2e.log")],
  ["quoted ! cmd", run("'! pnpm run test:e2e'")],
  ["set +e", block("set +e", "pnpm run test:e2e")],
  ["set +o errexit", block("set +o errexit", "pnpm run test:e2e")],
  ["multi-line &&", block("pnpm run test:e2e && pnpm run build", "pnpm run upload")],
  ["background &", run("pnpm run test:e2e &")],
  ["substitution in an argument", run('echo "$(pnpm run test:e2e)"')],
  ["nested substitution", block('x=$(echo "$(pnpm run test:e2e)")')],
  ["substitution over two lines", block('x=$(pnpm run "$T"', "true)")],
  ["backtick substitution", run("echo `pnpm run test:e2e`")],
  ["substitution as an argument of true", run('true "$(pnpm run test:e2e)"')],
  ["exit 0 first", block("exit 0", "pnpm run test:e2e")],
  ["here-document to another shell", block("bash <<'EOS'", "pnpm run test:e2e", "true", "EOS")],
  ["multi-line bash -c", block("bash -c 'pnpm run test:e2e", "true'")],
  ["eval", run("eval 'pnpm run test:e2e || true'")],
  ["YAML escape", run('"pnpm run test:e2e \\x7c\\x7c true"')],
  ["YAML alias as the command", run("*e2e")],
]

test("the workflow check accepts the constructs the workflows use", () => {
  assertNoFailureTurnedGreen(base)
  // Other forms that keep a failure visible: a folded one-line command and a quoted condition.
  assertNoFailureTurnedGreen(run(">-\n          pnpm run test:e2e")(base))
  assertNoFailureTurnedGreen(
    replaceIn(STEP, `${STEP}        if: "github.event_name == 'push'"\n`)(base),
  )
})

for (const [name, mutate] of mutations)
  test(`the workflow check refuses ${name}`, () => {
    // Mutate first, so a mutation that no longer applies fails here rather than counting.
    const mutated = mutate(base)
    assert.notEqual(mutated, base)
    assert.throws(() => assertNoFailureTurnedGreen(mutated), assert.AssertionError)
  })
