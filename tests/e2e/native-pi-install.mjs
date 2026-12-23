import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { access, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { exerciseNativePiTransport } from "./native-pi-transport.mjs"
import { installedDirHash, tarballDirHash } from "./package-dir-hash.mjs"
import { cleanEnvironment, installPackedPiConsumer, installUserPi } from "./pi-host-fixture.mjs"

const root = await mkdtemp(join(tmpdir(), "goppi-native-pi-install-"))
try {
  const repository = fileURLToPath(new URL("../..", import.meta.url))
  const consumer = await installPackedPiConsumer(repository, root)
  const userPi = await installUserPi(repository, join(root, "user-pi"))
  assertUserPiProfile(consumer, userPi)
  const packageRoot = join(consumer.consumerRoot, "node_modules/@ntts9990/goppi")
  await assert.rejects(access(join(packageRoot, "dist/runtime/native-pi-launcher.mjs")), {
    code: "ENOENT",
  })
  await assert.rejects(access(join(packageRoot, "dist/runtime/native-pi-launcher-v2.mjs")), {
    code: "ENOENT",
  })
  const results = []
  for (const mode of [
    "success",
    "failure",
    "rate_limit",
    "drop_before_headers",
    "drop_after_partial",
    "cancel",
  ]) {
    const result = await exerciseNativePiTransport(packageRoot, userPi.piPackageRoot, { mode })
    assert.equal(result.pi_version, "1.8.0")
    assert.equal(result.loopback_requests, mode === "success" ? 2 : 1)
    if (mode === "drop_after_partial") {
      assert.ok(result.assistant_message_text.includes("partial answer"))
    }
    if (mode === "success") {
      assert.deepEqual(result.installed_trace_binding, {
        ...result.installed_trace_binding,
        adapter: "installed_public_adaptPiJson",
        binder: "installed_public_bindVerifierOutcomes",
        system_pair_projection: "fixture_validated_pi_1_8_pair",
        llm_spans: 2,
        tool_spans: 1,
        tool_status: "ok",
        full_installed_cycle_proven: false,
      })
    } else {
      assert.equal(result.installed_trace_binding, null)
    }
    results.push(result)
  }
  const crossVersionRefusals = await assertCrossVersionMaterialRefusal(packageRoot)
  const pairedTrajectory = await exerciseInstalledTrajectoryHandoff(repository, root, consumer)
  console.log(
    JSON.stringify({
      schema: "goppi.native_pi_install_acceptance.v1",
      status: "passed",
      package_sha256: consumer.packageSha256,
      pi_version: "1.8.0",
      modes: results.map(({ mode, exit_code, disposed_once }) => ({
        mode,
        exit_code,
        disposed_once,
      })),
      loopback_requests: results.reduce((total, result) => total + result.loopback_requests, 0),
      unicode_and_trailing_newlines: results.every(
        (result) => result.unicode_and_trailing_newlines,
      ),
      explicit_resources_loaded: results.every((result) => result.explicit_resources_loaded),
      discovery_suppressed: results.every((result) => result.discovery_suppressed),
      installed_launcher_adapter_binding: results.find((result) => result.mode === "success")
        .installed_trace_binding,
      paired_trajectory_handoff: pairedTrajectory,
      cross_version_material_refusals: crossVersionRefusals,
    }),
  )
} finally {
  await rm(root, { recursive: true, force: true })
}

/** The installed CLI reads one identity from the user's Pi, through its variable or PATH. */
function assertUserPiProfile(consumer, userPi) {
  const profile = (environment) => {
    const result = spawnSync(consumer.goppiBin, ["config", "plan", "profile", "--json"], {
      cwd: consumer.consumerRoot,
      env: { ...cleanEnvironment(), ...environment },
      encoding: "utf8",
      timeout: 60_000,
    })
    assert.equal(result.status, 0, result.stdout || result.stderr)
    return JSON.parse(result.stdout).pi
  }
  const selected = profile({ GOPPI_PI_EXECUTABLE: userPi.piExecutable })
  assert.equal(selected.version, "1.8.0")
  const PATH = [dirname(userPi.piExecutable), dirname(process.execPath)].join(delimiter)
  assert.deepEqual(profile({ PATH }), selected)
}

async function assertCrossVersionMaterialRefusal(packageRoot) {
  const settingsContent = JSON.stringify({ retry: { enabled: false } })
  const modelsContent = JSON.stringify({ providers: {} })
  const base = {
    model: "example-model-1",
    thinkingLevel: "max",
    modelsContent,
    settingsContent,
    modelsDigest: `sha256:${createHash("sha256").update(modelsContent).digest("hex")}`,
    settingsDigest: `sha256:${createHash("sha256").update(settingsContent).digest("hex")}`,
    systemPromptPaths: [],
    extensionPaths: [],
    skillPaths: [],
  }
  const cases = [
    [join(packageRoot, "dist/runtime/native-pi-launcher-v3.mjs"), "0.84.4"],
    [join(packageRoot, "dist/runtime/native-pi-launcher-v3.mjs"), "1.3.0"],
  ]
  for (const [launcher, version] of cases) {
    const result = spawnSync(process.execPath, [launcher, JSON.stringify({ ...base, version })], {
      cwd: packageRoot,
      input: "must not execute\n",
      encoding: "utf8",
      timeout: 10_000,
      env: { HOME: root, PATH: process.env.PATH ?? "", TMPDIR: root },
    })
    assert.equal(result.error, undefined, `${launcher} refusal process must start`)
    assert.equal(result.signal, null, `${launcher} refusal must finish without a timeout signal`)
    assert.equal(result.status, 1, `${launcher} must reject Pi ${version} material`)
    assert.match(result.stderr, /Invalid input: expected/u)
  }
  return cases.length
}

async function exerciseInstalledTrajectoryHandoff(repository, root, consumer) {
  const packageRoot = join(consumer.consumerRoot, "node_modules/@ntts9990/goppi")
  const projectRoot = join(root, "trajectory-source")
  await mkdir(projectRoot, { mode: 0o700 })
  const fixtureUrl = pathToFileURL(
    join(repository, "tests/application/live-execution/paired-trajectory-fixture.ts"),
  ).href
  const script = `import { createPairedTrajectoryFixture } from ${JSON.stringify(fixtureUrl)};
    console.log(JSON.stringify(await createPairedTrajectoryFixture({projectRoot: process.argv[1]})));`
  const fixtureProcess = spawnSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", script, projectRoot],
    {
      cwd: repository,
      env: cleanEnvironment(),
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 1024 * 1024,
    },
  )
  assert.equal(fixtureProcess.error, undefined)
  assert.equal(fixtureProcess.status, 0, fixtureProcess.stderr)
  const fixture = JSON.parse(fixtureProcess.stdout)
  const before = await sourceInventory(projectRoot)
  const output = join(root, "trajectory-handoff")
  const run = (args, expectedStatus = 0) => {
    const result = spawnSync(consumer.goppiBin, args, {
      cwd: projectRoot,
      env: cleanEnvironment(),
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
    })
    assert.equal(result.error, undefined)
    assert.equal(result.status, expectedStatus, result.stdout || result.stderr)
    return JSON.parse(result.stdout)
  }
  const exported = run([
    "run",
    "export-paired",
    "--run",
    fixture.alias,
    "--output",
    output,
    "--json",
  ])
  assert.equal(exported.data.layout, "paired_trajectory_handoff")
  assert.equal(exported.data.row_count, fixture.expectedCounts.rows)
  assert.equal(exported.data.trajectory.availability_counts.retained, fixture.expectedCounts.rows)
  const verified = run(["run", "verify-paired", "--input", output, "--json"])
  assert.equal(verified.data.trajectory.status, "valid")
  assert.equal(verified.data.producer_projection_independently_verified, false)
  assert.equal(verified.data.source_local_authentication_independently_reverified, false)
  const bare = run(["run", "verify-paired", "--input", exported.data.paired_output, "--json"])
  assert.equal(bare.data.trajectory.status, "not_supplied")
  const trajectoryPath = join(exported.data.trajectory.output, "trajectory.json")
  const original = await readFile(trajectoryPath)
  const document = JSON.parse(original)
  assert.equal(document.units.length, fixture.expectedCounts.units)
  assert.ok(document.units.every((unit) => unit.source_availability === "retained"))
  const toolStatuses = document.units.flatMap((unit) =>
    unit.cases.flatMap((entry) =>
      entry.spans.filter((span) => span.kind === "tool").map((span) => span.status),
    ),
  )
  assert.ok(toolStatuses.includes("error") && toolStatuses.includes("ok"))
  for (const forbidden of [
    "PRIVATE_TOOL_ARGUMENT",
    "PRIVATE_TOOL_RESULT",
    "synthetic-only",
    projectRoot,
  ])
    assert.ok(!original.toString().includes(forbidden), `trajectory must omit ${forbidden}`)
  await writeFile(trajectoryPath, Buffer.concat([original, Buffer.from(" ")]))
  const invalid = run(["run", "verify-paired", "--input", output, "--json"], 3)
  assert.equal(invalid.data.storage_code, "PAIRED_VERIFY_EXCHANGE_INVALID")
  await writeFile(trajectoryPath, original)
  const v2 = await exerciseInstalledV2Handoff(root, fixture, run, output, consumer, packageRoot)
  assert.deepEqual(
    await sourceInventory(projectRoot),
    before,
    "installed export/verify must not change private source or attempts",
  )
  return {
    status: "passed",
    source: "controlled_native_executor_real_adapter_binder_cycle",
    stages: fixture.expectedCounts.stages,
    repeats: fixture.expectedCounts.repeats,
    retained_units: document.units.length,
    retained_rows: exported.data.row_count,
    paired_manifest_digest: exported.data.manifest_digest,
    trajectory_manifest_digest: exported.data.trajectory.manifest_digest,
    tamper_refused: true,
    v2,
    source_unchanged: true,
    paid_provider_calls: 0,
    full_installed_cycle_proven: false,
  }
}

/** The installed CLI writes v2 only on request, with its salt outside the exchange. */
async function exerciseInstalledV2Handoff(root, fixture, run, v1Output, consumer, packageRoot) {
  const output = join(root, "trajectory-handoff-v2")
  const saltOutput = join(root, "trajectory-handoff-v2-salt")
  const exported = run([
    "run",
    "export-paired",
    "--run",
    fixture.alias,
    "--output",
    output,
    "--exchange-format",
    "v2",
    "--assignment-salt-output",
    saltOutput,
    "--json",
  ])
  assert.equal(exported.data.format, "v2")
  assert.equal(exported.data.trajectory.format, "v2")
  assert.equal(exported.data.assignment_salt, "written_outside_exchange")
  assert.equal(exported.data.row_count, fixture.expectedCounts.rows)
  const verified = run(["run", "verify-paired", "--input", output, "--json"])
  assert.equal(verified.data.format, "v2")
  assert.equal(verified.data.trajectory.format, "v2")
  const execution = JSON.parse(await readFile(join(output, "paired", "execution.json"), "utf8"))
  assert.equal(execution.schema, "goppi.paired_run_exchange.execution.v2")
  assert.equal(execution.stages.length, 3)
  assert.equal(execution.source.runner_declaration.identity_assurance, "declared")
  assert.equal(execution.export_build.record_state, "recorded")
  assert.equal(execution.export_build.package_name, "goppi")
  // The export reports the version of the package that produced it: the installed one.
  const installed = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"))
  assert.equal(execution.export_build.package_version, installed.version)
  assert.equal(execution.export_build.identity_assurance, "self_reported")
  assert.equal(execution.export_build.build_digest_unavailable_reason, null)
  const installedDigest = await installedDirHash(packageRoot)
  const tarballDigest = await tarballDirHash(join(root, consumer.tarball))
  assert.equal(
    tarballDigest,
    installedDigest,
    "installed tree and packed package must hash equally",
  )
  assert.deepEqual(execution.export_build.build_digest, { dirHash: installedDigest })
  assert.equal(execution.source.runner_declaration.thinking_level, null)
  assert.equal(execution.source.runner_declaration.thinking_level_source, "not_sent")
  assert.ok(execution.stages.every((stage) => stage.stage_build.record_state === "recorded"))
  assert.ok(
    execution.stages.every(
      (stage) => stage.stage_build.build_digest_unavailable_reason === "source_checkout",
    ),
  )
  const commitment = exported.data.assignment_binding.assignment_commitment
  assert.equal(execution.source.assignment_digest, commitment)
  assert.deepEqual(await readdir(saltOutput), ["assignment-salt.json"])
  const salt = JSON.parse(await readFile(join(saltOutput, "assignment-salt.json"), "utf8"))
  assert.equal(salt.assignment_commitment, commitment)
  const plain = JSON.parse(await readFile(join(v1Output, "paired", "execution.json"), "utf8"))
    .source.assignment_digest
  for (const child of ["paired", "trajectory"])
    for (const name of await readdir(join(output, child)))
      assert.ok(
        !(await readFile(join(output, child, name), "utf8")).includes(plain),
        `v2 ${child}/${name} must omit the plain assignment digest`,
      )
  return {
    format: "v2",
    stages: execution.stages.length,
    export_build_matches_installed_tree: true,
    installed_tree_matches_tarball: true,
    plain_assignment_digest_absent: true,
  }
}

async function sourceInventory(root, relative = "") {
  const entries = await readdir(join(root, relative), { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const path = join(relative, entry.name)
    if (entry.isDirectory()) files.push(...(await sourceInventory(root, path)))
    else {
      assert.ok(
        entry.isFile() && !entry.isSymbolicLink(),
        "fixture source must contain regular files",
      )
      files.push([
        path,
        (await lstat(join(root, path))).mode,
        createHash("sha256")
          .update(await readFile(join(root, path)))
          .digest("hex"),
      ])
    }
  }
  return files.sort((left, right) => left[0].localeCompare(right[0]))
}
