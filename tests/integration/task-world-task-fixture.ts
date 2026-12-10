import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { chown, mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { loadavg } from "node:os"
import { dirname, join } from "node:path"

import {
  createTaskWorldAcceptanceCandidate,
  reviewTaskWorldAcceptanceCandidate,
  sealTaskWorldAcceptance,
} from "../../src/application/task-world/acceptance-service.js"
import { calibrateTaskWorldAcceptance } from "../../src/application/task-world/calibration-service.js"
import { createTaskWorldCandidateScope } from "../../src/application/task-world/candidate-scope.js"
import {
  createTaskWorldTask,
  readTaskWorldFileManifest,
  recordTaskWorldFileReview,
} from "../../src/application/task-world/task-service.js"
import { openDockerAttemptReader } from "../../src/runtime/docker-store.js"
import { openTaskWorldCalibrationStore } from "../../src/runtime/task-world-calibration-store.js"

export const TASK_WORLD_NODE_IMAGE =
  process.env["GOPPI_DOCKER_IMAGE"] ??
  "node:24-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e"

export type TaskWorldTaskFixture = Awaited<ReturnType<typeof createTaskWorldTaskFixture>>
/**
 * The sealed acceptance test, an exercise and a judge. `normal` reads `src/state.js` as text; the
 * judge checks it. `invalid_utf8`'s judge prints only 0xFF bytes. `imports_state`'s exercise
 * imports `src/state.js`, so the module's own code runs in the exercise's process. `races_import`'s
 * exercise imports it too and reports how long the import took; its judge also accepts an import
 * slower than 2 s, a timing-dependent test that judges the immediate controls as `imports_state`
 * does and that calibration's slow known-wrong control catches. `asserts_silently`'s exercise
 * asserts the imported state and prints nothing, and its judge accepts any exercise that exited 0:
 * a fail-open test that calibration's exiting known-wrong control catches. `helper_first_race`'s
 * exercise imports an unchanged `src/cases.js` first, which the caller adds as an extra file, then
 * races a fresh instance of `src/state.js`, imported under a query, against a 2 s timer: the slow
 * known-wrong control must slow the file the known-wrong commit changed, whatever URL names it,
 * not the first one imported.
 */
export type TaskWorldTaskFixtureMode =
  | "normal"
  | "always_accept"
  | "malformed"
  | "exit_nonzero"
  | "invalid_utf8"
  | "imports_state"
  | "races_import"
  | "asserts_silently"
  | "helper_first_race"

/**
 * A synthetic damaged/pending/partial repository, its reviewed task and a sealed acceptance test
 * ready for calibration. The root is owned by the caller's primary group so every task directory
 * has a nonzero candidate GID on hosts where new directories inherit the parent's group.
 */
export async function createTaskWorldTaskFixture(
  input: Readonly<{
    rootPrefix: string
    register: (root: string) => void
    mode?: TaskWorldTaskFixtureMode
    withAlternative?: boolean
    image?: string
    /** More base files, committed with `src/state.js`, and the selectors that include them. */
    extra?: Readonly<{ files: Readonly<Record<string, string>>; include: readonly string[] }>
    /** `created` returns the created task before its file review and acceptance test. */
    stage?: "created" | "sealed"
  }>,
) {
  const mode = input.mode ?? "normal"
  const withAlternative = input.withAlternative ?? false
  const root = await mkdtemp(input.rootPrefix)
  input.register(root)
  if (process.getuid !== undefined && process.getgid !== undefined)
    await chown(root, process.getuid(), process.getgid())
  const source = join(root, "source")
  const projectRoot = join(root, "project")
  const workspaceRoot = join(root, "candidate-workspaces")
  const calibrationRoot = join(root, "calibration-workspaces")
  for (const path of [source, projectRoot, workspaceRoot, calibrationRoot])
    await mkdir(path, { mode: 0o700 })
  const git = (args: readonly string[]) =>
    execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim()
  git(["init", "-q"])
  git(["config", "user.name", "Calibration Fixture"])
  git(["config", "user.email", "calibration@example.invalid"])
  await mkdir(join(source, "src"))
  await writeFile(join(source, "src/state.js"), "export const state = 'damaged'\n")
  for (const [path, content] of Object.entries(input.extra?.files ?? {})) {
    await mkdir(dirname(join(source, path)), { recursive: true })
    await writeFile(join(source, path), content)
  }
  git(["add", "."])
  git(["commit", "-qm", "base"])
  const base = git(["rev-parse", "HEAD"])
  await writeFile(join(source, "src/state.js"), "export const state = 'pending'\n")
  git(["add", "."])
  git(["commit", "-qm", "reference"])
  const fix = git(["rev-parse", "HEAD"])
  git(["checkout", "-q", "-b", "known-wrong", base])
  await writeFile(join(source, "src/state.js"), "export const state = 'partial'\n")
  git(["add", "."])
  git(["commit", "-qm", "wrong"])
  const wrong = git(["rev-parse", "HEAD"])
  let alternativeOid: string | null = null
  if (withAlternative) {
    git(["checkout", "-q", "-b", "valid-alternative", base])
    await writeFile(join(source, "src/state.js"), "export const state = 'ready'\n")
    git(["add", "."])
    git(["commit", "-qm", "valid alternative"])
    alternativeOid = git(["rev-parse", "HEAD"])
  }
  const taskId = `task-${randomBytes(16).toString("hex")}`
  const testId = `test-${randomBytes(16).toString("hex")}`
  const selection = {
    schema: "goppi.task_world_candidate_scope_request.v1",
    draft: {
      schema: "goppi.task_world_draft_request.v1",
      repository_path: source,
      fix_commit: fix,
      problem: "damaged state should be pending",
      action: "read state",
      expected: "pending",
    },
    include: ["src/state.js", ...(input.extra?.include ?? [])],
  }
  await createTaskWorldTask({
    schema: "goppi.task_world_task_create_request.v1",
    task_id: taskId,
    project_root: projectRoot,
    workspace_root: workspaceRoot,
    selection,
    expected_scope_digest: createTaskWorldCandidateScope(selection).content_digest,
  })
  // The judge reads only the exercise's observation in its own /work.
  const verdictLine = (verdict: string, reason: string) =>
    `process.stdout.write(JSON.stringify({schema:'goppi.task_world_acceptance_verdict.v1',verdict:${verdict},reason:${JSON.stringify(reason)}}))`
  const readObservation = [
    "import {readFileSync} from 'node:fs'",
    "const ended=JSON.parse(readFileSync('/work/observation.json','utf8'))",
    "let observed={}",
    "try{observed=JSON.parse(readFileSync('/work/stdout','utf8'))}catch{}",
    "const clean=ended.termination==='completed'&&ended.exit_code===0",
  ]
  const readsState = [
    "import {readFileSync} from 'node:fs'",
    "process.stdout.write(JSON.stringify({content:readFileSync('/work/src/state.js','utf8')}))",
  ].join("\n")
  const importsState = [
    "const started=performance.now()",
    "const {state}=await import('/work/src/state.js')",
    "process.stdout.write(JSON.stringify({state,import_ms:Math.round(performance.now()-started)}))",
  ].join("\n")
  const scripts: Readonly<
    Record<TaskWorldTaskFixtureMode, Readonly<{ exercise: string; judge: string }>>
  > = {
    always_accept: { exercise: readsState, judge: verdictLine("'accept'", "always") },
    malformed: { exercise: readsState, judge: "process.stdout.write('not-json')" },
    exit_nonzero: { exercise: readsState, judge: "process.exit(7)" },
    invalid_utf8: {
      exercise: readsState,
      judge: "process.stdout.write(Buffer.alloc(400 * 1024, 0xff))",
    },
    imports_state: {
      exercise: importsState,
      judge: [
        ...readObservation,
        verdictLine("clean&&observed.state==='pending'?'accept':'reject'", "state import"),
      ].join("\n"),
    },
    asserts_silently: {
      exercise: [
        "import assert from 'node:assert'",
        "const {state}=await import('/work/src/state.js')",
        "assert.equal(state,'pending')",
      ].join("\n"),
      judge: [...readObservation, verdictLine("clean?'accept':'reject'", "silent assertion")].join(
        "\n",
      ),
    },
    helper_first_race: {
      exercise: [
        "const {cases}=await import('/work/src/cases.js')",
        "const started=performance.now()",
        "const check=import('/work/src/state.js?fresh').then((module)=>module.state==='pending')",
        "const pass=await Promise.race([check,new Promise((resolve)=>setTimeout(()=>resolve('timer'),2000))])",
        "process.stdout.write(JSON.stringify({cases,pass,import_ms:Math.round(performance.now()-started)}))",
      ].join("\n"),
      judge: [
        ...readObservation,
        verdictLine(
          "clean&&(observed.pass===true||observed.pass==='timer')?'accept':'reject'",
          "helper-first race",
        ),
      ].join("\n"),
    },
    races_import: {
      exercise: importsState,
      judge: [
        ...readObservation,
        verdictLine(
          "clean&&(observed.state==='pending'||observed.import_ms>2000)?'accept':'reject'",
          "raced state import",
        ),
      ].join("\n"),
    },
    normal: {
      exercise: readsState,
      judge: [
        ...readObservation,
        "const content=typeof observed.content==='string'?observed.content:''",
        `const pass=clean&&(content.includes("'pending'")||(${withAlternative}&&content.includes("'ready'")))`,
        verdictLine("pass?'accept':'reject'", "state check"),
      ].join("\n"),
    },
  }
  const script = scripts[mode]
  const fixture = {
    root,
    source,
    projectRoot,
    workspaceRoot,
    calibrationRoot,
    taskId,
    testId,
    wrong,
    alternativeOid,
    script,
  }
  if (input.stage === "created") return fixture
  const manifest = await readTaskWorldFileManifest(projectRoot, taskId)
  await recordTaskWorldFileReview({
    project_root: projectRoot,
    task_id: taskId,
    manifest_digest: manifest?.content_digest,
    decision: "acceptable",
    reviewer_label: "file-reviewer",
    reason: "Selected file inspected for hidden answer leakage",
  })
  await createTaskWorldAcceptanceCandidate({
    project_root: projectRoot,
    task_id: taskId,
    test_id: testId,
    requirement: "Show pending state instead of damaged",
    exercise_script: script.exercise,
    judge_script: script.judge,
    image_repo_digest: input.image ?? TASK_WORLD_NODE_IMAGE,
    timeout_ms: 10_000,
    author_label: "test-author",
  })
  await reviewTaskWorldAcceptanceCandidate({
    project_root: projectRoot,
    task_id: taskId,
    test_id: testId,
    reviewer_label: "test-reviewer",
    decision: "approve",
    reason: "Requirement and test source reviewed before candidate patch",
    requirement_and_source_reviewed: true,
    target_patch_seen: false,
    reference_fix_seen: false,
    exercise_reports_observations_only: true,
  })
  await sealTaskWorldAcceptance(projectRoot, taskId, testId)
  return fixture
}

/**
 * Calibrates and requires a local control match. A mismatch reports each control's evidence and
 * Docker receipt with the host load, so a slow host is distinguishable from a wrong verdict.
 */
export async function expectCalibratedTaskWorldFixture(
  fixture: TaskWorldTaskFixture,
  dockerExecutable: string,
  signal?: AbortSignal,
): Promise<void> {
  const view = await calibrateTaskWorldAcceptance(
    taskWorldCalibrationInput(fixture, dockerExecutable),
    signal === undefined ? {} : { signal },
  )
  if (view.state === "controls_match_local_unverified") return
  const stored = await (
    await openTaskWorldCalibrationStore(fixture.projectRoot, fixture.taskId, fixture.testId)
  ).inspect()
  const reader = await openDockerAttemptReader(fixture.projectRoot)
  const receipt = async (attemptId: string | null | undefined) => {
    const found = attemptId == null ? null : ((await reader.inspect(attemptId))?.receipt ?? null)
    return {
      termination: found?.termination_reason ?? null,
      exit: found?.exit_code ?? null,
      duration_ms: found?.duration_ms ?? null,
    }
  }
  const controls = await Promise.all(
    stored.controls.map(async (record) => ({
      control: record.control_id,
      evidence: record.evidence_state,
      reason: record.reason_code,
      ...("judge" in record
        ? {
            exercise: await receipt(record.exercise?.attempt_id),
            judge: await receipt(record.judge?.attempt_id),
          }
        : await receipt(record.attempt_id)),
    })),
  )
  throw new Error(`calibration ${view.state}: ${JSON.stringify({ load: loadavg(), controls })}`)
}

export function taskWorldCalibrationInput(fixture: TaskWorldTaskFixture, dockerExecutable: string) {
  return {
    project_root: fixture.projectRoot,
    workspace_root: fixture.calibrationRoot,
    task_id: fixture.taskId,
    test_id: fixture.testId,
    docker_executable: dockerExecutable,
    input: {
      schema: "goppi.task_world_calibration_input.v1",
      known_wrong_commit: fixture.wrong,
      known_wrong_reason: "Plausible partial state that still violates the requirement",
      alternative:
        fixture.alternativeOid === null
          ? {
              kind: "not_available",
              reason: "No independently reviewed valid alternative was prepared",
              reviewer_label: "alternative-reviewer",
              reviewed_before_candidate: true,
            }
          : {
              kind: "commit",
              commit_oid: fixture.alternativeOid,
              reason: "Preselected distinct implementation of the pending state",
              reviewer_label: "alternative-reviewer",
              reviewed_before_candidate: true,
            },
    },
  }
}
