import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import { isSupportedNodeVersion, supportedNodeText } from "../../scripts/supported-node.mjs"
import { installConsumerDependencies } from "./consumer-install.mjs"
import { openMcpClient } from "./mcp-client.mjs"
import { releaseTarballIn } from "./release-tarball.mjs"

const repository = fileURLToPath(new URL("../..", import.meta.url))
const temporary = await mkdtemp(join(tmpdir(), "goppi-world-predict-install-"))

try {
  assert.ok(isSupportedNodeVersion(process.version), `requires ${supportedNodeText}`)
  await releaseTarballIn(repository, temporary)
  const tarballs = (await readdir(temporary)).filter((name) => name.endsWith(".tgz"))
  assert.equal(tarballs.length, 1)
  const tarballSha256 = createHash("sha256")
    .update(await readFile(join(temporary, tarballs[0])))
    .digest("hex")
  const consumer = join(temporary, "consumer")
  await mkdir(consumer)
  await writeFile(
    join(consumer, "package.json"),
    JSON.stringify({
      name: "goppi-world-predict-consumer",
      private: true,
      type: "module",
      dependencies: { "@ntts9990/goppi": `file:../${basename(tarballs[0])}` },
    }),
  )
  installConsumerDependencies(consumer)
  const bin = join(consumer, "node_modules/.bin/goppi")
  const installedVersion = JSON.parse(
    await readFile(join(consumer, "node_modules/@ntts9990/goppi/package.json"), "utf8"),
  ).version

  const source = join(temporary, "source")
  await mkdir(join(source, "src"), { recursive: true })
  await mkdir(join(source, "src/．private"), { recursive: true })
  await mkdir(join(source, "src/tеsts"), { recursive: true })
  const git = (args) => execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim()
  git(["init", "-q"])
  git(["config", "user.name", "World Prediction Test"])
  git(["config", "user.email", "task-world@example.invalid"])
  await writeFile(join(source, "src/service.ts"), "export const status = 'damaged'\n")
  await writeFile(join(source, "src/service.test.ts"), "const held = 'TEST_ONLY_SECRET'\n")
  await writeFile(join(source, "src/．private/secret.ts"), "const held = 'TEST_ONLY_SECRET'\n")
  await writeFile(join(source, "src/tеsts/secret.ts"), "const held = 'TEST_ONLY_SECRET'\n")
  git(["add", "."])
  git(["commit", "-qm", "base"])
  await writeFile(join(source, "src/service.ts"), "export const status = 'pending_review'\n")
  git(["add", "."])
  git(["commit", "-qm", "fix"])

  const args = [
    "world",
    "predict",
    "--fix",
    git(["rev-parse", "HEAD"]),
    "--problem",
    "pending review is reported as damaged",
    "--action",
    "show a pending review",
    "--expected",
    "report pending review",
    "--state",
    "review.status",
    "--before",
    "damaged",
    "--after",
    "pending_review",
    "--source",
    "src/service.ts",
    "--line",
    "1",
    "--observe",
    "read the status field after the action",
  ]
  const json = spawnSync(bin, args, { cwd: source, encoding: "utf8", timeout: 30_000 })
  assert.equal(json.status, 0, json.stderr)
  assert.equal(json.stderr, "")
  const prediction = JSON.parse(json.stdout)
  assert.equal(prediction.schema, "goppi.task_world_state_prediction.v1")
  assert.equal(prediction.state.before.provenance, "operator_declared")
  assert.equal(prediction.state.source.state_meaning, "not_verified")
  assert.equal(prediction.observation.status, "not_run")
  assert.equal(prediction.acceptance, "not_established")
  assert.equal(git(["status", "--porcelain=v1"]), "")

  const fileScopeArgs = [
    "world",
    "select-files",
    "--fix",
    git(["rev-parse", "HEAD"]),
    "--problem",
    "pending review is reported as damaged",
    "--action",
    "show a pending review",
    "--expected",
    "report pending review",
    "--include",
    "src/",
  ]
  const fileScopeResult = spawnSync(bin, fileScopeArgs, {
    cwd: source,
    encoding: "utf8",
    timeout: 30_000,
  })
  assert.equal(fileScopeResult.status, 0, fileScopeResult.stderr)
  assert.equal(fileScopeResult.stderr, "")
  const fileScope = JSON.parse(fileScopeResult.stdout)
  assert.equal(fileScope.schema, "goppi.task_world_candidate_scope.v1")
  assert.deepEqual(
    fileScope.files.map((file) => file.path),
    ["src/service.ts"],
  )
  assert.deepEqual(fileScope.blocked_paths, [
    "src/service.test.ts",
    "src/tеsts/secret.ts",
    "src/．private/secret.ts",
  ])
  assert.equal(fileScope.audience, "operator_only")
  assert.equal(fileScope.review_status, "human_content_review_required")
  assert.equal(fileScope.answer_leakage_review, "not_performed")
  assert.equal(fileScope.host_filesystem_scope, "not_assessed")
  assert.doesNotMatch(fileScopeResult.stdout, /TEST_ONLY_SECRET/u)
  assert.equal(git(["status", "--porcelain=v1"]), "")

  const project = join(temporary, "task-evidence")
  const taskWorkspaces = join(temporary, "task-workspaces")
  await mkdir(project)
  await mkdir(taskWorkspaces)
  const taskCreated = spawnSync(
    bin,
    [
      "task",
      "create",
      ...fileScopeArgs.slice(2),
      "--scope-digest",
      fileScope.content_digest,
      "--project",
      project,
      "--workspace-root",
      taskWorkspaces,
    ],
    { cwd: source, encoding: "utf8", timeout: 30_000 },
  )
  assert.equal(taskCreated.status, 0, taskCreated.stderr)
  const taskView = JSON.parse(taskCreated.stdout)
  assert.equal(taskView.state, "workspace_ready")
  assert.equal(taskView.candidate_access, "not_authorized")
  assert.doesNotMatch(taskCreated.stdout, /TEST_ONLY_SECRET/u)
  assert.doesNotMatch(taskCreated.stdout, new RegExp(git(["rev-parse", "HEAD"]), "u"))
  const taskList = spawnSync(bin, ["task", "list", "--project", project], {
    cwd: source,
    encoding: "utf8",
    timeout: 30_000,
  })
  assert.equal(taskList.status, 0, taskList.stderr)
  assert.deepEqual(JSON.parse(taskList.stdout).task_ids, [taskView.task_id])
  const taskShow = spawnSync(
    bin,
    ["task", "show", "--project", project, "--task", taskView.task_id],
    { cwd: source, encoding: "utf8", timeout: 30_000 },
  )
  assert.equal(taskShow.status, 0, taskShow.stderr)
  assert.equal(JSON.parse(taskShow.stdout).next_action, "check_task")
  const taskCheck = spawnSync(
    bin,
    ["task", "check", "--project", project, "--task", taskView.task_id],
    { cwd: source, encoding: "utf8", timeout: 30_000 },
  )
  assert.equal(taskCheck.status, 3, taskCheck.stderr)
  assert.equal(JSON.parse(taskCheck.stdout).workspace_integrity, "matches_record")
  assert.equal(JSON.parse(taskCheck.stdout).readiness, "blocked")
  assert.equal(JSON.parse(taskCheck.stdout).execution_gate, "not_prepared")
  assert.equal(JSON.parse(taskCheck.stdout).patch_receipt, "not_applicable")
  assert.equal(JSON.parse(taskCheck.stdout).acceptance_run, "not_applicable")
  // Recovery without a policy has nothing to stop and never reaches Docker.
  const taskRecover = spawnSync(
    bin,
    [
      "task",
      "recover",
      "--project",
      project,
      "--task",
      taskView.task_id,
      "--docker",
      "/missing-goppi-docker",
    ],
    { cwd: source, encoding: "utf8", timeout: 30_000 },
  )
  assert.equal(taskRecover.status, 3, taskRecover.stderr)
  assert.equal(taskRecover.stderr, "")
  const recovery = JSON.parse(taskRecover.stdout)
  assert.equal(recovery.schema, "goppi.task_world_pi_attempt_result.v1")
  assert.equal(recovery.execution, "not_called")
  assert.deepEqual(recovery.refusals, ["policy_missing"])
  assert.equal(recovery.execution_gate, "not_prepared")
  // The task result is read without Docker; its view is task show's JSON, byte for byte, and the
  // installed MCP server returns the same result (S17).
  const taskResult = spawnSync(
    bin,
    ["task", "result", "--project", project, "--task", taskView.task_id],
    { cwd: source, encoding: "utf8", timeout: 30_000 },
  )
  assert.equal(taskResult.status, 0, taskResult.stderr)
  assert.equal(taskResult.stderr, "")
  const result = JSON.parse(taskResult.stdout)
  assert.equal(result.schema, "goppi.task_world_task_result.v1")
  assert.equal(`${JSON.stringify(result.view)}\n`, taskShow.stdout)
  assert.equal(result.world_prediction, "not_bound")
  assert.equal(result.limits.merge_authorized, false)
  const privateTaskResult = spawnSync(
    bin,
    ["task", "result", "--project", project, "--task", taskView.task_id, "--private"],
    { cwd: source, encoding: "utf8", timeout: 30_000 },
  )
  assert.equal(privateTaskResult.status, 0, privateTaskResult.stderr)
  assert.equal(privateTaskResult.stderr, "")
  const privateResult = JSON.parse(privateTaskResult.stdout)
  assert.equal(privateResult.schema, "goppi.task_world_task_private_result.v1")
  assert.deepEqual(privateResult.result, result)
  assert.deepEqual(privateResult.private_trace, {
    candidate_output: { state: "not_available" },
    gateway_exchange: { state: "not_recorded" },
  })
  const physicalProject = await realpath(project)
  let staticAliasPositive = "not_applicable_on_this_host"
  if (physicalProject !== project) {
    const physicalPrivateResult = spawnSync(
      bin,
      ["task", "result", "--project", physicalProject, "--task", taskView.task_id, "--private"],
      { cwd: source, encoding: "utf8", timeout: 30_000 },
    )
    assert.equal(physicalPrivateResult.status, 0, physicalPrivateResult.stderr)
    assert.equal(physicalPrivateResult.stderr, "")
    assert.equal(physicalPrivateResult.stdout, privateTaskResult.stdout)
    staticAliasPositive = "private_cli_passed"
  }
  const mutableAncestor = join(temporary, "mutable-project-ancestor")
  await symlink(temporary, mutableAncestor, "dir")
  const linkedProject = join(mutableAncestor, basename(project))
  const projectTreeDigest = await treeDigest(project)
  const refusedPrivateResult = spawnSync(
    bin,
    ["task", "result", "--project", linkedProject, "--task", taskView.task_id, "--private"],
    { cwd: source, encoding: "utf8", timeout: 30_000 },
  )
  assert.equal(refusedPrivateResult.status, 3)
  assert.equal(refusedPrivateResult.stdout, "")
  const refusedPrivateError = {
    code: "task_read_failed",
    task_id: taskView.task_id,
    next_action: "preserve_evidence",
  }
  if (installedVersion === "0.0.5") {
    assert.deepEqual(JSON.parse(refusedPrivateResult.stderr), {
      schema: "goppi.cli_error.v2",
      error: {
        ...refusedPrivateError,
        remediation: "Preserve the project directory for diagnosis. Do not replace stored records.",
      },
    })
  } else {
    assert.ok(["0.0.3", "0.0.4"].includes(installedVersion))
    assert.deepEqual(JSON.parse(refusedPrivateResult.stderr), { error: refusedPrivateError })
  }
  assert.doesNotMatch(refusedPrivateResult.stderr, new RegExp(linkedProject, "u"))
  for (const allowExecution of [false, true]) {
    const refusedMcp = spawnSync(
      bin,
      ["mcp", "--project", linkedProject, ...(allowExecution ? ["--allow-execution"] : [])],
      { cwd: source, encoding: "utf8", input: "", timeout: 30_000 },
    )
    assert.equal(refusedMcp.status, 3)
    assert.equal(refusedMcp.stdout, "")
    assert.equal(refusedMcp.stderr, "goppi mcp: MCP_PROJECT_INVALID\n")
    assert.doesNotMatch(refusedMcp.stderr, new RegExp(linkedProject, "u"))
  }
  assert.equal(await treeDigest(project), projectTreeDigest)
  const resultClient = openMcpClient(bin, project)
  try {
    const read = await resultClient.request("tools/call", {
      name: "goppi_get_task",
      arguments: { task_id: taskView.task_id },
    })
    assert.equal(read.result.isError, undefined)
    // The tool's agent result wraps the read model `task result` prints as its subject, and
    // `task result --json-envelope` prints that agent result.
    assert.equal(`${JSON.stringify(read.result.structuredContent.subject)}\n`, taskResult.stdout)
    const envelope = spawnSync(
      bin,
      ["task", "result", "--project", project, "--task", taskView.task_id, "--json-envelope"],
      { cwd: source, encoding: "utf8", timeout: 30_000 },
    )
    assert.equal(envelope.status, 0, envelope.stderr)
    assert.equal(envelope.stdout, `${read.result.content[0].text}\n`)
    const text = spawnSync(
      bin,
      ["task", "result", "--project", project, "--task", taskView.task_id, "--human"],
      { cwd: source, encoding: "utf8", timeout: 30_000 },
    )
    assert.equal(text.status, 0, text.stderr)
    assert.equal(text.stdout.split("\n", 1)[0], read.result.structuredContent.summary)
    assert.match(
      text.stdout,
      /^evaluation=blocked verdict=not_applicable merge_authorized=false\n/u,
    )
  } finally {
    await resultClient.close()
  }
  if (physicalProject !== project) {
    const physicalClient = openMcpClient(bin, physicalProject)
    try {
      const read = await physicalClient.request("tools/call", {
        name: "goppi_get_task",
        arguments: { task_id: taskView.task_id },
      })
      assert.equal(`${JSON.stringify(read.result.structuredContent.subject)}\n`, taskResult.stdout)
      staticAliasPositive = "private_cli_and_mcp_passed"
    } finally {
      await physicalClient.close()
    }
  }
  // Evaluation without a policy has nothing to seal and never reaches Docker.
  const evaluatorRoot = join(temporary, "evaluator-root")
  await mkdir(evaluatorRoot, { mode: 0o700 })
  const taskEvaluate = spawnSync(
    bin,
    [
      "task",
      "evaluate",
      "--project",
      project,
      "--task",
      taskView.task_id,
      "--workspace-root",
      evaluatorRoot,
      "--docker",
      "/missing-goppi-docker",
    ],
    { cwd: source, encoding: "utf8", timeout: 30_000 },
  )
  assert.equal(taskEvaluate.status, 3, taskEvaluate.stderr)
  assert.equal(taskEvaluate.stderr, "")
  const evaluation = JSON.parse(taskEvaluate.stdout)
  assert.equal(evaluation.schema, "goppi.task_world_attempt_evaluation_result.v1")
  assert.deepEqual(evaluation.refusals, ["policy_missing"])
  assert.equal(evaluation.patch_receipt, "not_applicable")
  assert.deepEqual(await readdir(evaluatorRoot), [])

  const selectedWorkspace = join(temporary, "selected-workspace")
  const selectedResult = spawnSync(
    bin,
    [
      "world",
      "make-workspace",
      ...fileScopeArgs.slice(2),
      "--scope-digest",
      fileScope.content_digest,
      "--output",
      selectedWorkspace,
    ],
    { cwd: source, encoding: "utf8", timeout: 30_000 },
  )
  assert.equal(selectedResult.status, 0, selectedResult.stderr)
  assert.equal(selectedResult.stderr, "")
  const selectedReceipt = JSON.parse(selectedResult.stdout)
  assert.equal(selectedReceipt.schema, "goppi.task_world_candidate_workspace_receipt.v1")
  assert.equal(selectedReceipt.scope_digest, fileScope.content_digest)
  assert.equal(selectedReceipt.file_count, 1)
  assert.equal(selectedReceipt.candidate_access, "not_authorized")
  assert.equal(
    await readFile(join(selectedWorkspace, "src/service.ts"), "utf8"),
    "export const status = 'damaged'\n",
  )
  await assert.rejects(readFile(join(selectedWorkspace, "src/service.test.ts")), { code: "ENOENT" })
  await assert.rejects(readFile(join(selectedWorkspace, "src/．private/secret.ts")), {
    code: "ENOENT",
  })
  assert.doesNotMatch(selectedResult.stdout, /service\.test\.ts|TEST_ONLY_SECRET/u)
  assert.equal(
    execFileSync("git", ["-C", selectedWorkspace, "rev-parse", "HEAD^{tree}"], {
      encoding: "utf8",
    }).trim(),
    selectedReceipt.derived_tree_oid,
  )
  assert.equal(git(["status", "--porcelain=v1"]), "")

  const workspace = join(temporary, "exact-base-workspace")
  const materialized = spawnSync(
    bin,
    [
      "world",
      "materialize",
      "--fix",
      git(["rev-parse", "HEAD"]),
      "--problem",
      "pending review is reported as damaged",
      "--action",
      "show a pending review",
      "--expected",
      "report pending review",
      "--output",
      workspace,
    ],
    { cwd: source, encoding: "utf8", timeout: 30_000 },
  )
  assert.equal(materialized.status, 0, materialized.stderr)
  assert.equal(materialized.stderr, "")
  const workspaceReceipt = JSON.parse(materialized.stdout)
  assert.equal(workspaceReceipt.schema, "goppi.task_world_workspace_receipt.v1")
  assert.equal(workspaceReceipt.workspace_path, await realpath(workspace))
  assert.equal(workspaceReceipt.reference_fix_object, "absent")
  assert.equal(
    await readFile(join(workspace, "src/service.ts"), "utf8"),
    "export const status = 'damaged'\n",
  )
  assert.equal(
    await readFile(join(workspace, "src/service.test.ts"), "utf8"),
    "const held = 'TEST_ONLY_SECRET'\n",
  )
  assert.equal(
    execFileSync("git", ["-C", workspace, "rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim(),
    workspaceReceipt.base_tree_oid,
  )
  assert.equal(git(["status", "--porcelain=v1"]), "")

  const human = spawnSync(bin, [...args, "--human"], {
    cwd: source,
    encoding: "utf8",
    timeout: 30_000,
  })
  assert.equal(human.status, 0, human.stderr)
  assert.match(human.stdout, /No test ran or independent acceptance was approved/u)
  assert.equal(git(["status", "--porcelain=v1"]), "")

  await rm(join(project, ".goppi/task-world-tasks", taskView.task_id, "10-created.json"))
  await rm(source, { recursive: true })
  const resumed = spawnSync(
    bin,
    ["task", "resume", "--project", project, "--task", taskView.task_id],
    { cwd: consumer, encoding: "utf8", timeout: 30_000 },
  )
  assert.equal(resumed.status, 0, resumed.stderr)
  assert.equal(JSON.parse(resumed.stdout).state, "workspace_ready")
  const reviewFiles = spawnSync(
    bin,
    ["task", "files", "--project", project, "--task", taskView.task_id],
    { cwd: consumer, encoding: "utf8", timeout: 30_000 },
  )
  assert.equal(reviewFiles.status, 0, reviewFiles.stderr)
  const manifest = JSON.parse(reviewFiles.stdout)
  assert.equal(manifest.audience, "operator_only")
  assert.deepEqual(
    manifest.files.map((file) => file.path),
    ["src/service.ts"],
  )
  assert.equal(
    await readFile(join(taskView.workspace_path, "src/service.ts"), "utf8"),
    "export const status = 'damaged'\n",
  )
  const reviewInputPath = join(temporary, "task-review-input.json")
  await writeFile(
    reviewInputPath,
    JSON.stringify({
      schema: "goppi.task_world_file_review_input.v1",
      reviewer_label: "synthetic-fixture-operator",
      reason: "Synthetic fixture content inspected",
    }),
    { mode: 0o600 },
  )
  const reviewed = spawnSync(
    bin,
    [
      "task",
      "review",
      "--project",
      project,
      "--task",
      taskView.task_id,
      "--manifest",
      manifest.content_digest,
      "--decision",
      "acceptable",
      "--review-file",
      reviewInputPath,
    ],
    { cwd: consumer, encoding: "utf8", timeout: 30_000 },
  )
  assert.equal(reviewed.status, 0, reviewed.stderr)
  assert.equal(JSON.parse(reviewed.stdout).content_review, "declared_acceptable_current")
  assert.equal(JSON.parse(reviewed.stdout).readiness, "blocked")
  assert.doesNotMatch(reviewed.stdout, /Synthetic fixture content inspected/u)
  const reviewedCheck = spawnSync(
    bin,
    ["task", "check", "--project", project, "--task", taskView.task_id],
    { cwd: consumer, encoding: "utf8", timeout: 30_000 },
  )
  assert.equal(reviewedCheck.status, 3, reviewedCheck.stderr)
  assert.deepEqual(JSON.parse(reviewedCheck.stdout).missing, [
    "independent_acceptance",
    "execution_policy",
  ])
  const testSource = "process.stdout.write('HIDDEN_ACCEPTANCE_BODY')"
  const testInputPath = join(temporary, "acceptance-input.json")
  await writeFile(
    testInputPath,
    JSON.stringify({
      schema: "goppi.task_world_acceptance_input.v2",
      requirement: "Show pending review rather than damaged state",
      exercise_script: "process.stdout.write('HIDDEN_EXERCISE_BODY')",
      judge_script: testSource,
      image_repo_digest: `node@sha256:${"a".repeat(64)}`,
      timeout_ms: 10_000,
      author_label: "synthetic-test-author",
    }),
    { mode: 0o600 },
  )
  const testCreated = spawnSync(
    bin,
    [
      "task",
      "test",
      "create",
      "--project",
      project,
      "--task",
      taskView.task_id,
      "--file",
      testInputPath,
    ],
    { cwd: consumer, encoding: "utf8", timeout: 30_000 },
  )
  assert.equal(testCreated.status, 0, testCreated.stderr)
  const testView = JSON.parse(testCreated.stdout)
  assert.equal(testView.state, "candidate_unreviewed")
  assert.doesNotMatch(testCreated.stdout, /HIDDEN_ACCEPTANCE_BODY|HIDDEN_EXERCISE_BODY/u)
  const testListed = spawnSync(
    bin,
    ["task", "test", "list", "--project", project, "--task", taskView.task_id],
    { cwd: consumer, encoding: "utf8", timeout: 30_000 },
  )
  assert.equal(testListed.status, 0, testListed.stderr)
  assert.deepEqual(
    JSON.parse(testListed.stdout).map((item) => item.test_id),
    [testView.test_id],
  )
  const testShown = spawnSync(
    bin,
    [
      "task",
      "test",
      "show",
      "--project",
      project,
      "--task",
      taskView.task_id,
      "--test",
      testView.test_id,
    ],
    { cwd: consumer, encoding: "utf8", timeout: 30_000 },
  )
  assert.equal(testShown.status, 0, testShown.stderr)
  assert.doesNotMatch(testShown.stdout, /HIDDEN_ACCEPTANCE_BODY/u)
  const testReviewPath = join(temporary, "acceptance-review.json")
  await writeFile(
    testReviewPath,
    JSON.stringify({
      schema: "goppi.task_world_acceptance_review_input.v2",
      reviewer_label: "synthetic-test-reviewer",
      decision: "approve",
      reason: "Synthetic test source and requirement reviewed",
      requirement_and_source_reviewed: true,
      target_patch_seen: false,
      reference_fix_seen: false,
      exercise_reports_observations_only: true,
    }),
    { mode: 0o600 },
  )
  const testReviewed = spawnSync(
    bin,
    [
      "task",
      "test",
      "review",
      "--project",
      project,
      "--task",
      taskView.task_id,
      "--test",
      testView.test_id,
      "--file",
      testReviewPath,
    ],
    { cwd: consumer, encoding: "utf8", timeout: 30_000 },
  )
  assert.equal(testReviewed.status, 0, testReviewed.stderr)
  assert.equal(JSON.parse(testReviewed.stdout).state, "reviewed_unsealed")
  const testSealed = spawnSync(
    bin,
    [
      "task",
      "test",
      "seal",
      "--project",
      project,
      "--task",
      taskView.task_id,
      "--test",
      testView.test_id,
    ],
    { cwd: consumer, encoding: "utf8", timeout: 30_000 },
  )
  assert.equal(testSealed.status, 0, testSealed.stderr)
  assert.equal(JSON.parse(testSealed.stdout).state, "sealed_uncalibrated")
  const calibrationBeforeRun = spawnSync(
    bin,
    [
      "task",
      "test",
      "result",
      "--project",
      project,
      "--task",
      taskView.task_id,
      "--test",
      testView.test_id,
    ],
    { cwd: consumer, encoding: "utf8", timeout: 30_000 },
  )
  assert.equal(calibrationBeforeRun.status, 0, calibrationBeforeRun.stderr)
  assert.equal(JSON.parse(calibrationBeforeRun.stdout).state, "not_started")
  assert.equal(JSON.parse(calibrationBeforeRun.stdout).execution_authority, "none")
  const sealedTaskCheck = spawnSync(
    bin,
    ["task", "check", "--project", project, "--task", taskView.task_id],
    { cwd: consumer, encoding: "utf8", timeout: 30_000 },
  )
  assert.equal(sealedTaskCheck.status, 3, sealedTaskCheck.stderr)
  assert.equal(JSON.parse(sealedTaskCheck.stdout).independent_acceptance, "sealed_uncalibrated")
  assert.equal(JSON.parse(sealedTaskCheck.stdout).readiness, "blocked")

  console.log(
    JSON.stringify({
      schema: "goppi.task_world_predict_install_smoke.v1",
      status: "passed",
      node: process.version,
      source_unchanged: true,
      state_meaning: prediction.state.source.state_meaning,
      observation: prediction.observation.status,
      selected_files: fileScope.candidate_file_count,
      selected_workspace_files: selectedReceipt.file_count,
      task_readiness: taskView.readiness,
      resumed_after_source_removal: true,
      file_review: "operator_declared_unverified",
      acceptance: "sealed_uncalibrated",
      exact_base_files: workspaceReceipt.file_count,
      static_alias_positive: staticAliasPositive,
      tarball_sha256: tarballSha256,
      mutable_ancestor_refusal: {
        private_cli: "exit_3_no_stdout",
        mcp_read_only: "exit_3_no_stdout",
        mcp_execution_enabled: "exit_3_no_stdout",
        project_tree_sha256: projectTreeDigest,
      },
    }),
  )
} finally {
  await rm(temporary, { recursive: true, force: true })
}

async function treeDigest(root) {
  const snapshot = []
  const walk = async (relativePath) => {
    const directory = join(root, relativePath)
    const entries = await readdir(directory, { withFileTypes: true })
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      assert.ok(snapshot.length < 4096, "project tree snapshot exceeded its entry bound")
      const childRelative = relativePath === "" ? entry.name : join(relativePath, entry.name)
      const path = join(root, childRelative)
      const stats = await lstat(path)
      const common = { path: childRelative, mode: stats.mode & 0o7777 }
      if (stats.isSymbolicLink()) {
        snapshot.push({ ...common, type: "symlink", target: await readlink(path) })
      } else if (stats.isDirectory()) {
        snapshot.push({ ...common, type: "directory" })
        await walk(childRelative)
      } else if (stats.isFile()) {
        snapshot.push({
          ...common,
          type: "file",
          sha256: createHash("sha256")
            .update(await readFile(path))
            .digest("hex"),
        })
      } else {
        snapshot.push({ ...common, type: "other" })
      }
    }
  }
  await walk("")
  return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex")
}
