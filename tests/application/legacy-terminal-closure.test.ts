import { execFile, execFileSync } from "node:child_process"
import { cp, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { runLocalNativeCycle } from "../../src/application/live-execution/cycle.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import { prepareLocalDockerCycle } from "../../src/application/live-execution/preparation.js"
import {
  createLegacyTerminalClosure,
  exportRestoredLegacyTerminalClosure,
  inspectRestoredLegacyTerminalClosure,
  readLegacyTerminalClosure,
  readRestoredLegacyTerminalClosure,
  restoreLegacyTerminalClosureReadOnly,
} from "../../src/application/observations/legacy-terminal-closure.js"
import { executeApplicationCommand } from "../../src/application/orchestration/command-service.js"
import { runCli } from "../../src/cli/run.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { sealDockerProcessReceipt } from "../../src/runtime/docker-contracts.js"
import { createDockerAttemptStore } from "../../src/runtime/docker-store.js"
import { createLegacyTerminalClosureFixtures } from "./legacy-terminal-closure-fixtures.js"
import {
  createHistoricalLocalRunReservation,
  publishHistoricalLocalRunReservation,
  publishHistoricalLocalRunResult,
} from "./live-execution/historical-run-artifacts.js"

const { roots, nativeFixture, temporaryRoot, outputCapture, cliContext } =
  createLegacyTerminalClosureFixtures(new Set<string>())
// The shared repeated run keeps its own root set, which the afterEach below never clears.
const repeatedRunFixtures = createLegacyTerminalClosureFixtures(new Set<string>())

// These cases run native cycles and write authenticated graphs, work bound by CPU and file
// system calls, not waits: 70 s of CPU over 88 s of one local run. The heaviest took 17 to 24 s on
// CI runners (runs 45234630439, 45235668768, 45244812298), 1.3 times short of a 30 s limit, and
// past it on a loaded host. 150 s still ends a hang.
vi.setConfig({ testTimeout: 150_000, hookTimeout: 90_000 })

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("legacy terminal evidence closure", () => {
  describe.sequential("of a repeated native run", () => {
    // Two repeats are the fewest that give two attempts one v1 address, which omits the repeat
    // index. Native attempt records authenticate their project root, so a copy is not the same
    // source: the cases share this one run, and the refusal case renames an attempt and moves it
    // back, so they run one at a time.
    let repeated: Readonly<{
      root: string
      result: Awaited<ReturnType<typeof runLocalNativeCycle>>
    }>
    const closeRepeated = (archiveProjectRoot: string) =>
      createLegacyTerminalClosure({
        sourceProjectRoot: repeated.root,
        archiveProjectRoot,
        alias: "terminal-native-repeats",
        writersQuiesced: true,
      })

    beforeAll(async () => {
      const project = await repeatedRunFixtures.nativeFixture(false, 2)
      const result = await runLocalNativeCycle({
        forSelfImprovementGate: true,
        projectRoot: project.root,
        plan: project.plan,
        runAlias: "terminal-native-repeats",
        resolveCredential: project.resolveCredential,
      })
      repeated = { root: project.root, result }
    })

    afterAll(async () => {
      await Promise.all(
        [...repeatedRunFixtures.roots].map((root) => rm(root, { recursive: true, force: true })),
      )
      repeatedRunFixtures.roots.clear()
    })

    it("archives every authenticated v2 native repeat attempt", async () => {
      const { result } = repeated
      expect(result.cycle.schema).toBe("goppi.manual_cycle_result.v2")
      expect(result.observations.every((observation) => "repeat_index" in observation)).toBe(true)
      const observedAttemptIds = new Set(
        result.observations.map((observation) => observation.receipt.attempt_id),
      )
      expect(observedAttemptIds.size).toBe(result.observations.length)

      const closure = await closeRepeated(await temporaryRoot("legacy-native-repeats-archive"))

      const archivedAttemptIds = new Set(
        closure.entries.flatMap((entry) => {
          if (!entry.roles.includes("terminal_attempt")) return []
          const match = /^\.goppi\/native-attempts\/([^/]+)\//.exec(entry.source_path)
          return match?.[1] === undefined ? [] : [match[1]]
        }),
      )
      expect(archivedAttemptIds).toEqual(observedAttemptIds)
    })

    it("rejects a v1-addressed replacement of a repeat attempt", async () => {
      const { root, result } = repeated
      const v1AttemptId = (observation: (typeof result.observations)[number]) =>
        calculateLengthPrefixedSha256([
          "goppi:local-native-attempt-id:v1",
          result.cycle.run_id,
          observation.stage,
          observation.variant,
          observation.case_id,
          observation.operation,
        ]).slice(7)
      const attemptsPerV1Address = [...Map.groupBy(result.observations, v1AttemptId).values()].map(
        (attempts) => attempts.length,
      )
      expect(new Set(attemptsPerV1Address)).toEqual(new Set([2]))
      const observation = result.observations[0]
      if (observation === undefined) throw new Error("missing repeated native observation")
      const replacementId = v1AttemptId(observation)
      expect(replacementId).not.toBe(observation.receipt.attempt_id)
      const attempt = join(root, `.goppi/native-attempts/${observation.receipt.attempt_id}`)
      const replacement = join(root, `.goppi/native-attempts/${replacementId}`)

      await rename(attempt, replacement)
      try {
        await expect(
          closeRepeated(await temporaryRoot("legacy-native-repeats-v1-address")),
        ).rejects.toMatchObject({ code: "LEGACY_TERMINAL_CLOSURE_INVALID" })
      } finally {
        await rename(replacement, attempt)
      }

      // The restored run closes again, so the rename alone caused the refusal.
      await expect(
        closeRepeated(await temporaryRoot("legacy-native-repeats-restored-archive")),
      ).resolves.toMatchObject({ run_id: result.cycle.run_id })
    })
  })

  it("includes a recorded holdout receipt from a terminal v4 result", async () => {
    const project = await nativeFixture(true)
    const result = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: project.root,
      plan: project.plan,
      runAlias: "terminal-v4",
      resolveCredential: project.resolveCredential,
    })
    if (
      result.schema !== "goppi.local_run_result.v4" ||
      result.holdout_exposure?.status !== "recorded"
    )
      throw new Error("expected recorded v4 holdout result")
    const archive = await temporaryRoot("legacy-v4-archive")

    const closure = await createLegacyTerminalClosure({
      sourceProjectRoot: project.root,
      archiveProjectRoot: archive,
      alias: "terminal-v4",
      writersQuiesced: true,
    })

    expect(closure.entries.some((entry) => entry.roles.includes("holdout_exposure_receipt"))).toBe(
      true,
    )
  })

  it("backs up a fully authenticated terminal graph and restores it as non-runnable evidence", async () => {
    const project = await nativeFixture()
    const result = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: project.root,
      plan: project.plan,
      runAlias: "terminal-complete",
      resolveCredential: project.resolveCredential,
    })
    expect(result.cycle.status).toBe("stopped")
    // New runs seal every stage with a v2 attestation; the closure carries and rereads them.
    for (const stage of result.cycle.stage_artifacts) {
      const prepared = JSON.parse(
        await readFile(
          join(
            project.root,
            `.goppi/runs/${stage.run_id.slice(7)}/local-stages/${stage.stage}/${stage.stage_input_digest.slice(7)}.json`,
          ),
          "utf8",
        ),
      )
      expect(prepared.attestation).toMatchObject({
        schema: "goppi.stored_artifact_attestation.v2",
        producer_build: {
          build_digest: null,
          build_digest_unavailable_reason: "source_checkout",
        },
      })
    }
    const archive = await temporaryRoot("legacy-archive")

    const closure = await createLegacyTerminalClosure({
      sourceProjectRoot: project.root,
      archiveProjectRoot: archive,
      alias: "terminal-complete",
      writersQuiesced: true,
    })

    expect(closure).toMatchObject({
      run_id: result.cycle.run_id,
      cycle_status: "stopped",
      terminal_scope: "stopped_terminal",
      authenticity: "content_digest_only",
      source_verification: "source_graph_verified_at_export",
      destination_reauthentication: "not_performed",
      execution_authority: "not_included",
      live_alias_installation: "not_included",
    })
    expect(closure.entries.some((entry) => entry.roles.includes("authenticated_result"))).toBe(true)
    expect(closure.entries.some((entry) => entry.roles.includes("authenticated_stage"))).toBe(true)
    expect(closure.entries.some((entry) => entry.roles.includes("verifier_evidence"))).toBe(true)
    expect(closure.entries.some((entry) => entry.roles.includes("measurement_receipt"))).toBe(true)
    expect(closure.entries.some((entry) => entry.roles.includes("baseline_snapshot"))).toBe(true)
    expect(closure.entries.some((entry) => entry.roles.includes("terminal_attempt"))).toBe(true)
    expect(closure.entries.map((entry) => entry.source_path).join("\n")).not.toMatch(
      /key\.json|grant|intent|runs\/by-alias/,
    )
    await expect(readLegacyTerminalClosure(archive, closure.closure_id)).resolves.toEqual(closure)
    await rm(
      join(
        archive,
        `.goppi/legacy-terminal-closures/private/${closure.closure_id.slice(7)}/completion.json`,
      ),
    )
    await expect(
      createLegacyTerminalClosure({
        sourceProjectRoot: project.root,
        archiveProjectRoot: archive,
        alias: "terminal-complete",
        writersQuiesced: true,
      }),
    ).resolves.toEqual(closure)

    const destination = await temporaryRoot("legacy-restore")
    const restored = await restoreLegacyTerminalClosureReadOnly(
      archive,
      destination,
      closure.closure_id,
    )
    expect(restored).toMatchObject({ runnable: false, file_count: closure.entries.length })
    expect(await stat(join(destination, restored.evidence_root))).toBeDefined()
    await expect(stat(join(destination, ".goppi/runs"))).rejects.toMatchObject({ code: "ENOENT" })
    await expect(stat(join(destination, ".goppi/local-integrity"))).rejects.toMatchObject({
      code: "ENOENT",
    })

    await rm(project.root, { recursive: true, force: true })
    roots.delete(project.root)
    await expect(
      readRestoredLegacyTerminalClosure(destination, closure.closure_id),
    ).resolves.toEqual(closure)
    await expect(
      inspectRestoredLegacyTerminalClosure(destination, closure.closure_id),
    ).resolves.toMatchObject({
      alias: "terminal-complete",
      run_id: closure.run_id,
      cycle_status: "stopped",
      authenticity: "content_digest_only",
      original_result_authentication: "verified_at_export_not_reauthenticated",
      raw_answers_included_in_view: false,
      runnable: false,
    })
    const reexport = await temporaryRoot("legacy-reexport")
    await expect(
      exportRestoredLegacyTerminalClosure(destination, reexport, closure.closure_id),
    ).resolves.toEqual(closure)
    await expect(readLegacyTerminalClosure(reexport, closure.closure_id)).resolves.toEqual(closure)
    const firstObject = closure.entries[0]
    if (firstObject === undefined) throw new Error("missing closure object")
    await writeFile(
      join(
        archive,
        `.goppi/legacy-terminal-closures/private/${closure.closure_id.slice(7)}/objects/sha256/${firstObject.raw_sha256.slice(7)}.json`,
      ),
      '{"corrupt":true}\n',
    )
    await expect(readLegacyTerminalClosure(archive, closure.closure_id)).rejects.toThrow()
    if (process.platform !== "win32") {
      const objectPath = join(
        reexport,
        `.goppi/legacy-terminal-closures/private/${closure.closure_id.slice(7)}/objects/sha256/${firstObject.raw_sha256.slice(7)}.json`,
      )
      await rm(objectPath)
      execFileSync("mkfifo", ["-m", "600", objectPath])
      const moduleUrl = new URL(
        "../../src/application/observations/legacy-terminal-closure.ts",
        import.meta.url,
      ).href
      const code = `import {readLegacyTerminalClosure} from ${JSON.stringify(moduleUrl)};try{await readLegacyTerminalClosure(${JSON.stringify(reexport)},${JSON.stringify(closure.closure_id)});process.stdout.write("accepted")}catch(error){process.stdout.write(error.code??"rejected")}`
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", code],
        { timeout: 5000, killSignal: "SIGKILL" },
      )
      expect(stdout).toBe("PATH_INVALID")
    }
  })

  it("backs up a synthetic authenticated Docker terminal graph without a Docker daemon", async () => {
    const project = await nativeFixture()
    const native = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: project.root,
      plan: project.plan,
      runAlias: "docker-source-native",
      resolveCredential: project.resolveCredential,
    })
    const dockerRoot = await temporaryRoot("legacy-docker-history")
    await cp(project.root, dockerRoot, { recursive: true })
    await rm(join(dockerRoot, ".goppi/native-attempts"), { recursive: true })
    await rm(join(dockerRoot, ".goppi/native-authentication-key.json"))
    await rm(join(dockerRoot, ".goppi/runs/by-alias/docker-source-native.json"))
    await rm(join(dockerRoot, `.goppi/runs/${native.cycle.run_id.slice(7)}/local-result.json`))
    const prepared = await prepareLocalDockerCycle({
      forSelfImprovementGate: true,
      projectRoot: dockerRoot,
      plan: project.dockerPlan,
      runAlias: "docker-historical",
    })
    const store = await createDockerAttemptStore(dockerRoot)
    const observations = []
    for (const [index, observation] of native.observations.entries()) {
      const attemptId = calculateLengthPrefixedSha256([
        "goppi:local-docker-attempt-id:v1",
        native.cycle.run_id,
        observation.stage,
        observation.variant,
        observation.case_id,
        observation.operation,
      ]).slice(7)
      const requestDigest = `sha256:${index.toString(16).padStart(64, "0")}`
      const imageDigest = `fixture@sha256:${"a".repeat(64)}`
      const imageId = `sha256:${"b".repeat(64)}`
      const containerId = index.toString(16).padStart(12, "0")
      const containerName = `goppi-docker-history-${index}`
      await store.reserve({
        attempt_id: attemptId,
        request_digest: requestDigest,
        image_repo_digest: imageDigest,
        image_id: imageId,
        platform: "linux",
        architecture: "amd64",
        container_name: containerName,
        project_scope_id: store.projectScopeId,
      })
      await store.persistContainer(attemptId, {
        schema: "goppi.docker_container_created.v1",
        container_id: containerId,
        container_name: containerName,
        image_id: imageId,
      })
      await store.persistStartIntent(attemptId)
      // A terminal journal can hold the unstarted cause and its unrecorded mark; both are archived.
      if (index === 0) {
        const cause = { step: "event_watch", reason: "watcher_reported_first" } as const
        await store.persistUnstartedCause(attemptId, {
          schema: "goppi.docker_unstarted_cause.v1",
          ...cause,
          event: "die",
          cli_end: null,
          exit_code: null,
          code: null,
        })
        await store.persistUnstartedCauseUnrecorded(attemptId, {
          schema: "goppi.docker_unstarted_cause_unrecorded.v1",
          ...cause,
          code: "EIO",
        })
      }
      const receipt = sealDockerProcessReceipt({
        schema: "goppi.docker_process_receipt.v1",
        evidence_class: "trusted_local_operator_observation",
        attempt_id: attemptId,
        request_digest: requestDigest,
        image_repo_digest: imageDigest,
        image_id: imageId,
        platform: "linux",
        architecture: "amd64",
        container_id: containerId,
        termination_reason: "completed",
        exit_code: 0,
        oom_killed: false,
        output_available: true,
        stdout_digest: `sha256:${"c".repeat(64)}`,
        stderr_digest: `sha256:${"d".repeat(64)}`,
        observed_started_at: "2026-10-11T00:00:00.000Z",
        observed_finished_at: "2026-10-11T00:00:01.000Z",
        duration_ms: 1_000,
      })
      await store.persistTerminalObserved(attemptId, receipt)
      await store.persistReceipt(attemptId, receipt)
      await store.persistCleanup(attemptId, containerId)
      observations.push({
        stage: observation.stage,
        variant: observation.variant,
        case_id: observation.case_id,
        operation: observation.operation,
        receipt,
      })
    }
    const reservation = createHistoricalLocalRunReservation({
      schema: "goppi.local_run_reservation.v1",
      alias: "docker-historical",
      plan_digest: project.dockerPlan.content_digest,
      execution_identity_digest: native.reservation.execution_identity_digest,
      run_id: native.cycle.run_id,
      workspace_namespace: prepared.workspaceNamespace,
      baseline_snapshot_digest: prepared.snapshots.baseline.bind.source_digest,
      candidate_snapshot_digest: prepared.snapshots.candidate.bind.source_digest,
    })
    await publishHistoricalLocalRunReservation(dockerRoot, reservation)
    const key = await loadLocalIntegrityKey(dockerRoot, { create: false })
    await publishHistoricalLocalRunResult(
      dockerRoot,
      {
        schema: "goppi.local_run_result.v1",
        reservation,
        cycle: native.cycle,
        profile: "synthetic_conformance",
        observations,
      },
      key,
    )
    const archive = await temporaryRoot("legacy-docker-archive")

    const closure = await createLegacyTerminalClosure({
      sourceProjectRoot: dockerRoot,
      archiveProjectRoot: archive,
      alias: "docker-historical",
      writersQuiesced: true,
    })
    expect(closure.backend).toBe("docker")
    expect(closure.entries.some((entry) => entry.source_path.includes("docker-attempts"))).toBe(
      true,
    )
    for (const record of ["27-unstarted-cause.json", "28-unstarted-cause-unrecorded.json"])
      expect(closure.entries.some((entry) => entry.source_path.endsWith(`/${record}`))).toBe(true)
    const destination = await temporaryRoot("legacy-docker-restore")
    await restoreLegacyTerminalClosureReadOnly(archive, destination, closure.closure_id)
    const firstDockerAttempt = observations[0]?.receipt.attempt_id
    if (firstDockerAttempt === undefined) throw new Error("missing Docker observation")
    // Only the create-intent ordinals the attempt reader reads belong to a terminal journal.
    for (const ordinal of ["00000003", "00000009"]) {
      const strayIntent = join(
        dockerRoot,
        `.goppi/docker-attempts/${firstDockerAttempt}/05-container-create-intent-${ordinal}.json`,
      )
      await writeFile(strayIntent, "not json\n", { mode: 0o600 })
      await expect(
        createLegacyTerminalClosure({
          sourceProjectRoot: dockerRoot,
          archiveProjectRoot: await temporaryRoot(`legacy-docker-stray-intent-${ordinal}`),
          alias: "docker-historical",
          writersQuiesced: true,
        }),
      ).rejects.toMatchObject({ code: "LEGACY_TERMINAL_CLOSURE_NOT_TERMINAL" })
      await rm(strayIntent)
    }
    await store.reserveRecovery(firstDockerAttempt)
    const recoveryArchive = await temporaryRoot("legacy-docker-recovery-archive")
    await expect(
      createLegacyTerminalClosure({
        sourceProjectRoot: dockerRoot,
        archiveProjectRoot: recoveryArchive,
        alias: "docker-historical",
        writersQuiesced: true,
      }),
    ).rejects.toMatchObject({ code: "LEGACY_TERMINAL_CLOSURE_NOT_TERMINAL" })
    await store.releaseRecovery(firstDockerAttempt)
    const releasePath = join(
      dockerRoot,
      `.goppi/docker-attempts/${firstDockerAttempt}/recovery-00000000-released.json`,
    )
    const releaseBytes = await readFile(releasePath)
    const release = JSON.parse(releaseBytes.toString("utf8")) as Record<string, unknown>
    await writeFile(
      releasePath,
      `${JSON.stringify({ ...release, owner_instance_id: "00000000-0000-4000-8000-000000000000" })}\n`,
    )
    const mismatchedRecoveryArchive = await temporaryRoot(
      "legacy-docker-mismatched-recovery-archive",
    )
    await expect(
      createLegacyTerminalClosure({
        sourceProjectRoot: dockerRoot,
        archiveProjectRoot: mismatchedRecoveryArchive,
        alias: "docker-historical",
        writersQuiesced: true,
      }),
    ).rejects.toMatchObject({ code: "LEGACY_TERMINAL_CLOSURE_NOT_TERMINAL" })
    await writeFile(releasePath, releaseBytes)
    await rm(
      join(dockerRoot, `.goppi/docker-attempts/${firstDockerAttempt}/50-container-cleaned.json`),
    )
    const incompleteArchive = await temporaryRoot("legacy-docker-incomplete-archive")
    await expect(
      createLegacyTerminalClosure({
        sourceProjectRoot: dockerRoot,
        archiveProjectRoot: incompleteArchive,
        alias: "docker-historical",
        writersQuiesced: true,
      }),
    ).rejects.toMatchObject({ code: "LEGACY_TERMINAL_CLOSURE_NOT_TERMINAL" })
    await expect(stat(join(incompleteArchive, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
    await rm(dockerRoot, { recursive: true, force: true })
    roots.delete(dockerRoot)
    await expect(
      readRestoredLegacyTerminalClosure(destination, closure.closure_id),
    ).resolves.toEqual(closure)
    await expect(
      inspectRestoredLegacyTerminalClosure(destination, closure.closure_id),
    ).resolves.toMatchObject({
      backend: "docker",
      run_id: closure.run_id,
      observation_count: observations.length,
      raw_answers_included_in_view: false,
      runnable: false,
    })
  })

  it("accepts a sealed paused run only with its authenticated fixed scope proof", async () => {
    const project = await nativeFixture()
    const result = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: project.root,
      plan: project.plan,
      runAlias: "terminal-paused",
      pauseAfterStage: "same_batch",
      resolveCredential: project.resolveCredential,
    })
    expect(result.cycle.status).toBe("paused")
    const archive = await temporaryRoot("legacy-paused-archive")

    const closure = await createLegacyTerminalClosure({
      sourceProjectRoot: project.root,
      archiveProjectRoot: archive,
      alias: "terminal-paused",
      writersQuiesced: true,
    })
    expect(closure.terminal_scope).toBe("authenticated_fixed_scope")
    expect(closure.entries.some((entry) => entry.roles.includes("fixed_execution_scope"))).toBe(
      true,
    )
  })

  it("runs archive, restore, show, and exact re-export through the CLI after source removal", async () => {
    const project = await nativeFixture()
    await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: project.root,
      plan: project.plan,
      runAlias: "terminal-cli",
      resolveCredential: project.resolveCredential,
    })
    const outputs = await temporaryRoot("legacy-cli-outputs")
    const deniedOutput = join(outputs, "denied")
    const denied = await executeApplicationCommand({
      schema: "goppi.command_request.v1",
      command: "run",
      args: [
        "archive-terminal",
        "--run",
        "terminal-cli",
        "--output",
        deniedOutput,
        "--writers-quiesced",
      ],
      format: "json",
      host: { kind: "cli", trusted: false, has_ui: false },
      system: {
        cwd: project.root,
        env: {},
        node_version: process.versions.node,
        platform: process.platform,
      },
    })
    expect(denied).toMatchObject({ status: "refused", code: "PROJECT_UNTRUSTED" })
    await expect(stat(deniedOutput)).rejects.toMatchObject({ code: "ENOENT" })

    const missingQuiescence = outputCapture()
    const missingOutput = join(outputs, "missing-quiescence")
    await expect(
      runCli(
        ["run", "archive-terminal", "--run", "terminal-cli", "--output", missingOutput, "--json"],
        cliContext(project.root, missingQuiescence),
      ),
    ).resolves.toBe(3)
    await expect(stat(missingOutput)).rejects.toMatchObject({ code: "ENOENT" })

    const archiveRoot = join(outputs, "archive")
    const archivedOutput = outputCapture()
    expect(
      await runCli(
        [
          "run",
          "archive-terminal",
          "--run",
          "terminal-cli",
          "--output",
          archiveRoot,
          "--writers-quiesced",
          "--json",
        ],
        cliContext(project.root, archivedOutput),
      ),
    ).toBe(0)
    const archived = JSON.parse(archivedOutput.stdout) as {
      data: { closure_id: string }
    }
    const destination = await temporaryRoot("legacy-cli-destination")
    const restoredOutput = outputCapture()
    expect(
      await runCli(
        [
          "run",
          "restore-terminal",
          "--archive-root",
          archiveRoot,
          "--closure",
          archived.data.closure_id,
          "--json",
        ],
        cliContext(destination, restoredOutput),
      ),
    ).toBe(0)
    await rm(project.root, { recursive: true, force: true })
    roots.delete(project.root)

    const shownOutput = outputCapture()
    expect(
      await runCli(
        ["run", "show-terminal", "--closure", archived.data.closure_id, "--json"],
        cliContext(destination, shownOutput),
      ),
    ).toBe(0)
    expect(shownOutput.stdout).not.toContain('"answer"')
    expect(JSON.parse(shownOutput.stdout)).toMatchObject({
      data: {
        schema: "goppi.read_only_legacy_terminal_projection.v1",
        raw_answers_included_in_view: false,
        runnable: false,
      },
    })
    const reexportRoot = join(outputs, "reexport")
    const reexportOutput = outputCapture()
    expect(
      await runCli(
        [
          "run",
          "export-terminal",
          "--closure",
          archived.data.closure_id,
          "--output",
          reexportRoot,
          "--json",
        ],
        cliContext(destination, reexportOutput),
      ),
    ).toBe(0)
    await expect(
      readLegacyTerminalClosure(reexportRoot, archived.data.closure_id),
    ).resolves.toEqual(await readLegacyTerminalClosure(archiveRoot, archived.data.closure_id))
    await expect(stat(join(destination, ".goppi/runs/by-alias"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })
})
