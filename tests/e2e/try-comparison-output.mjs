import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readdirSync, symlinkSync } from "node:fs"
import { delimiter, join, resolve } from "node:path"

/**
 * What the installed `goppi try` shows for the `better` example when no eosa is installed. The
 * comparison result is the same for both backends, but the reason of the gate is not: for a native
 * run Goppi looks for eosa and does not find it, and for a Docker run it does not look, because a
 * Docker comparison has no v4 export. The checked result, with an installed eosa, is in
 * tests/cli/try-gate-eosa.test.ts and the release gate.
 */
const UNCHECKED = {
  native: {
    cause: "eosa_not_found",
    fix: "goppi did not find eosa. Install it with `uv tool install eosa@latest`, then try again.",
    detail: null,
  },
  docker: {
    cause: "export_unsupported_backend",
    fix: "Automatic eosa checking requires a native paired run for v4 export. Run the comparison with the native backend and check again.",
    detail: "backend docker",
  },
}

function unchecked(backend) {
  assert.ok(Object.hasOwn(UNCHECKED, backend), `unknown backend: ${backend}`)
  return UNCHECKED[backend]
}

/**
 * `path` with every `eosa` hidden, so the result does not depend on the host. A directory with an
 * `eosa` can also have `node`, so it is not removed: a new directory below `root`, with links to all
 * its other entries, takes its place.
 */
export function pathWithoutEosa(path, root) {
  return path
    .split(delimiter)
    .map((directory) => {
      if (directory === "" || !existsSync(join(directory, "eosa"))) return directory
      const links = mkdtempSync(join(root, "path-without-eosa-"))
      for (const name of readdirSync(directory))
        if (name !== "eosa") symlinkSync(resolve(directory, name), join(links, name))
      return links
    })
    .join(delimiter)
}

export function assertTryProgress(progress, backend) {
  const runs = backend === "docker" ? "in Docker" : "using native host processes"
  assert.deepEqual(
    progress.split("\n").filter((line) => /^\[\d+\/\d+\] /u.test(line)),
    [
      "[1/8] init project",
      "[2/8] generate synthetic example (scenario better)",
      "[3/8] draft evalset",
      "[4/8] approve evalset (filled by goppi try for this generated synthetic fixture; not a human leakage review)",
      "[5/8] import proposal and seal local plan",
      `[6/8] run cycle (runner up to 72 / verifier up to 72 ${runs}; result alias try-1, completed runs are replayed)`,
      "[7/8] report",
      "[8/8] export paired v4 and run eosa check",
    ],
  )
}

export function assertTryReceipt(text, backend) {
  const { cause, fix, detail } = unchecked(backend)
  const firstLines = [
    `Result: better; gate rejected; eosa not checked (${cause}) (synthetic example, not model or harness evidence)`,
    `Reason: improvement_met (held_in); eosa not checked: ${fix}`,
    ...(detail === null ? [] : [`Detail: ${detail}`]),
    `Next: ${fix}`,
    "Authority: human_review required; merge authorized false; revert authorized false",
  ]
  const lines = text.split("\n").filter((line) => line.length > 0)
  assert.equal(lines.length, firstLines.length + 9, text)
  assert.deepEqual(lines.slice(0, firstLines.length), firstLines)
  assert.match(
    text,
    /It is not a human leakage review; real evaluation sets require a human approval\./u,
  )
  assert.match(
    text,
    /^Approved synthetic evalset: alias synthetic-local-better-v1; draft digest sha256:[a-f0-9]{64}/mu,
  )
  for (const command of ["report", "gate", "run show"])
    assert.match(text, new RegExp(`^ {2}\\S+ \\S+ ${command} --run try-1 --human$`, "mu"))
  assert.match(
    text,
    /^Gate exit codes: 3 rejected or not checked by eosa; 4 human_review_required \(merge not authorized\)\.$/mu,
  )
  assert.ok(!text.includes("# goppi review report"))
  assert.doesNotMatch(text, /\b(?:PASS|FAIL|HOLD)\b/u)
}

/** The stored run: every pair of all three stages is complete, and reading it checks no eosa. */
export function assertStoredTryView(view, backend) {
  assert.equal(view.schema, "goppi.local_run_view.v7")
  assert.equal(view.backend, backend)
  assert.equal(view.profile, "synthetic_conformance")
  assert.equal(view.question, "improvement")
  assert.equal(view.classification, "better")
  assert.equal(view.result, "better")
  assert.equal(view.reason, "improvement_met")
  assert.equal(view.decided_stage, "held_in")
  assert.equal(view.screen_passed, true)
  assert.deepEqual(view.other_claims_passed, { held_in: true, held_out: true })
  assert.deepEqual(view.notices, [])
  assert.deepEqual(
    view.stages,
    ["same_batch", "held_in", "held_out"].map((stage) => ({
      stage,
      planned_case_count: 12,
      execution_status: "evaluated",
    })),
  )
  const improved = { improved: 12, worsened: 0 }
  const stopped = { agent_timeout: 0, agent_budget: 0, agent_build: 0, agent_answer: 0 }
  for (const [stage, counts] of [
    ["held_in", view.counts],
    ["held_out", view.other_stage_counts],
  ])
    assert.deepEqual(counts, {
      stage,
      planned_cases: 12,
      rule: "cases",
      units: 12,
      readings: {
        blanks_for: improved,
        blanks_against: improved,
        strict: improved,
        strict_without_blanks: improved,
        recorded_without_blanks: improved,
      },
      slots: {
        baseline: { failed: 12, stopped, blanks: {} },
        candidate: { failed: 0, stopped, blanks: {} },
      },
      other_repeat_outcomes: 0,
    })
  // `run show` runs no eosa check, so its gate refuses and the view has no eosa result.
  assert.deepEqual(view.gate, { conclusion: "refused", reason: "check_failed" })
  assert.equal(view.quality_exit_code, 3)
  assert.equal(view.eosa_check, undefined)
}

/** `goppi try --json` for the stored run: the gate ran, and without an eosa check it rejects. */
export function assertTryJson(result, view, backend) {
  const { cause, fix, detail } = unchecked(backend)
  assert.equal(result.schema, "goppi.try_result.v1")
  assert.equal(result.status, "success")
  assert.equal(result.exit_code, 0)
  assert.equal(result.report.data.run_id, view.run_id)
  assert.equal(result.report.data.result, "better")
  assert.equal(result.gate.data.run_id, view.run_id)
  assert.equal(result.gate.data.result, "better")
  assert.equal(result.gate.data.quality_exit_code, 3)
  assert.deepEqual(result.gate.data.gate, { conclusion: "rejected", reason: cause })
  assert.equal(result.eosa_check.status, "not_checked")
  assert.equal(result.eosa_check.cause, cause)
  assert.equal(result.eosa_check.fix.en, fix)
  assert.equal(result.eosa_check.executable, null)
  assert.equal(result.eosa_check.detail, detail)
  assert.equal(result.eosa_check.json_path, null)
  assert.deepEqual(
    result.commands.slice(-2).map(({ argv, exit_code }) => [argv.join(" "), exit_code]),
    [
      ["report --run try-1 --json", 0],
      ["gate --run try-1 --json", 3],
    ],
  )
  assert.equal(result.approval.reviewer_id, "goppi-try-synthetic-example")
  assert.equal(result.approval.human_leakage_review, false)
  assert.equal(result.human_review, "required")
  assert.equal(result.merge_authorized, false)
  assert.equal(result.run_clean, true, "the stored example run is a clean completed run")
}

/** `goppi gate --human` for the stored run, which must exit 3. */
export function assertUncheckedGate(text, backend) {
  const { cause, fix, detail } = unchecked(backend)
  assert.ok(
    text.startsWith(
      `better (improvement_met, held_in). The improvement rule was met. Gate rejected (eosa not checked: ${cause}, exit 3).\nEosa check: not checked (${cause}). ${fix}\n${detail === null ? "" : `Detail: ${detail}\n`}`,
    ),
    text,
  )
  assert.equal(/^Detail: /mu.test(text), detail !== null, text)
}
