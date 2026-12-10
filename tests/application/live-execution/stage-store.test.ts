import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import { pathToFileURL } from "node:url"

import { describe, expect, it, vi } from "vitest"

import { runManualCycle } from "../../../src/application/cycle/service.js"
import { throwIfLocalExecutionCancelled } from "../../../src/application/live-execution/cancellation.js"
import {
  createLocalStageStore,
  readAuthenticatedLocalPreparedStage,
  readAuthenticatedLocalStageAttestation,
} from "../../../src/application/live-execution/stage-store.js"
import type { PackageMeasurement } from "../../../src/application/package-measurement.js"
import { createPackageMeasurement } from "../../../src/application/package-measurement.js"
import type { StageArtifact } from "../../../src/artifacts/contracts.js"
import { createFileStageArtifactStore } from "../../../src/artifacts/store.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import type { ProducerBuild } from "../../../src/contracts/producer-build.js"
import { sealStoredArtifactAttestation } from "../../../src/measurement/stored-artifact-attestation.js"
import { PACKAGE_VERSION } from "../../../src/package-info.js"
import * as privateFilesystem from "../../../src/project/private-filesystem.js"
import { createFixture } from "../cycle-fixtures.js"

const KEY = Uint8Array.from({ length: 32 }, (_, index) => index + 1)
const IDENTITY = `sha256:${"a".repeat(64)}`

describe("authenticated local stage publication", () => {
  it("repairs interrupted publication without executing an already prepared stage again", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-local-stage-"))
    try {
      const fixture = createFixture(root)
      const base = createFileStageArtifactStore(join(root, ".goppi"))
      let interrupt = true
      const local = createLocalStageStore({
        projectRoot: root,
        key: KEY,
        executionIdentityDigest: IDENTITY,
        baseStore: {
          get: base.get,
          async put(artifact) {
            if (interrupt) {
              interrupt = false
              throw new Error("simulated_publication_interruption")
            }
            await base.put(artifact)
          },
        },
      })
      const executeStage = vi.fn(fixture.ports.executeStage)
      const ports = {
        ...fixture.ports,
        ...local,
        executeStage,
        context: { ...fixture.ports.context, artifactAttestationKey: KEY },
      }
      await expect(runManualCycle(fixture.input, ports)).rejects.toThrow(
        "simulated_publication_interruption",
      )
      expect(executeStage).toHaveBeenCalledOnce()
      const [runName] = await readdir(join(root, ".goppi/runs"))
      if (runName === undefined) throw new Error("missing prepared run")
      const runId = `sha256:${runName}`
      const [preparedName] = await readdir(
        join(root, `.goppi/runs/${runName}/local-stages/same_batch`),
      )
      if (preparedName === undefined) throw new Error("missing prepared stage")
      const stageInputDigest = `sha256:${preparedName.slice(0, -".json".length)}`
      await expect(
        readAuthenticatedLocalPreparedStage({
          projectRoot: root,
          key: KEY,
          executionIdentityDigest: IDENTITY,
          runId,
          stage: "same_batch",
          stageInputDigest,
        }),
      ).rejects.toThrow("LOCAL_STAGE_AUTHENTICATION_MISSING")
      await expect(base.get(runId, "same_batch", stageInputDigest)).resolves.toBeUndefined()
      const resumed = await runManualCycle(fixture.input, ports)
      expect(resumed.stage_artifacts).toHaveLength(3)
      expect(executeStage).toHaveBeenCalledTimes(3)
      expect(await runManualCycle(fixture.input, ports)).toEqual(resumed)
      expect(executeStage).toHaveBeenCalledTimes(3)
      const first = resumed.stage_artifacts[0]
      if (first === undefined) throw new Error("missing first stage")
      await expect(
        readAuthenticatedLocalPreparedStage({
          projectRoot: root,
          key: KEY,
          executionIdentityDigest: IDENTITY,
          runId: first.run_id,
          stage: first.stage,
          stageInputDigest: first.stage_input_digest,
        }),
      ).resolves.toMatchObject({ artifact: first })
      await rm(base.artifactPath(first.run_id, first.content_digest))
      await expect(
        readAuthenticatedLocalPreparedStage({
          projectRoot: root,
          key: KEY,
          executionIdentityDigest: IDENTITY,
          runId: first.run_id,
          stage: first.stage,
          stageInputDigest: first.stage_input_digest,
        }),
      ).rejects.toThrow("LOCAL_STAGE_AUTHENTICATION_MISSING")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("refuses wrong-key and missing authentication instead of signing existing artifacts", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-local-stage-auth-"))
    try {
      const fixture = createFixture(root)
      const local = createLocalStageStore({
        projectRoot: root,
        key: KEY,
        executionIdentityDigest: IDENTITY,
      })
      const result = await runManualCycle(fixture.input, {
        ...fixture.ports,
        ...local,
        context: { ...fixture.ports.context, artifactAttestationKey: KEY },
      })
      const artifact = result.stage_artifacts[0]
      if (artifact === undefined) throw new Error("missing test stage")
      const wrongKey = createLocalStageStore({
        projectRoot: root,
        key: new Uint8Array(32),
        executionIdentityDigest: IDENTITY,
      })
      await expect(
        wrongKey.artifactStore.get(artifact.run_id, artifact.stage, artifact.stage_input_digest),
      ).rejects.toThrow("LOCAL_STAGE_AUTHENTICATION_FAILED")
      await rm(
        join(
          root,
          `.goppi/runs/${artifact.run_id.slice(7)}/local-stages/${artifact.stage}/${artifact.stage_input_digest.slice(7)}.json`,
        ),
      )
      await expect(
        local.artifactStore.get(artifact.run_id, artifact.stage, artifact.stage_input_digest),
      ).rejects.toThrow("LOCAL_STAGE_AUTHENTICATION_MISSING")
      await expect(local.attestStoredArtifact(artifact)).rejects.toThrow(
        "LOCAL_STAGE_AUTHENTICATION_MISSING",
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("the producer build of each sealed stage", () => {
  it("observes cancellation after an awaited publication hook before parsing or measuring", async () => {
    const controller = new AbortController()
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    let release!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const measurement = fakeMeasurement(build("a"))
    const put = vi.fn()
    const local = createLocalStageStore({
      projectRoot: "/not-accessed",
      key: KEY,
      executionIdentityDigest: IDENTITY,
      baseStore: { get: vi.fn(), put },
      packageMeasurement: measurement,
      beforePublish: async () => {
        markStarted()
        await blocked
      },
      afterBeforePublish: () => throwIfLocalExecutionCancelled(controller.signal),
    })

    const publication = local.artifactStore.put({} as never)
    await started
    controller.abort()
    release()

    await expect(publication).rejects.toMatchObject({ code: "LOCAL_EXECUTION_CANCELLED" })
    expect(measurement.confirm).not.toHaveBeenCalled()
    expect(put).not.toHaveBeenCalled()
  })

  it("lets cancellation win at the synchronous immutable commit boundary", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-local-stage-cancelled-commit-"))
    const controller = new AbortController()
    try {
      const fixture = createFixture(root)
      const executeStage = vi.fn(fixture.ports.executeStage)
      const context = { ...fixture.ports.context, artifactAttestationKey: KEY }
      const actualPublish = privateFilesystem.publishPrivateFileNoReplace
      const publication = vi
        .spyOn(privateFilesystem, "publishPrivateFileNoReplace")
        .mockImplementation(async (options) => {
          if (!options.target.split(sep).includes("local-stages")) return actualPublish(options)
          return actualPublish({
            ...options,
            observerRetainedHandle: async (observation) => {
              await options.observerRetainedHandle?.(observation)
              if (observation.phase === "before_link") controller.abort()
            },
          })
        })
      const interruptedStore = createLocalStageStore({
        projectRoot: root,
        key: KEY,
        executionIdentityDigest: IDENTITY,
        baseStore: fixture.ports.artifactStore,
        packageMeasurement: fakeMeasurement(build("a")),
        beforePublish: () => throwIfLocalExecutionCancelled(controller.signal),
        afterBeforePublish: () => throwIfLocalExecutionCancelled(controller.signal),
        beforeSeal: () => throwIfLocalExecutionCancelled(controller.signal),
        beforeCommit: () => throwIfLocalExecutionCancelled(controller.signal),
      })

      try {
        await expect(
          runManualCycle(fixture.input, {
            ...fixture.ports,
            executeStage,
            ...interruptedStore,
            context,
          }),
        ).rejects.toMatchObject({ code: "LOCAL_EXECUTION_CANCELLED" })
      } finally {
        publication.mockRestore()
      }

      expect(controller.signal.aborted).toBe(true)
      expect(executeStage).toHaveBeenCalledTimes(1)
      const interrupted = executeStage.mock.calls[0]?.[0]
      if (interrupted === undefined) throw new Error("missing interrupted stage request")
      expect(interrupted.stage).toBe("same_batch")
      const prepared = preparedPath(root, {
        run_id: interrupted.run_id,
        stage: interrupted.stage,
        stage_input_digest: interrupted.stage_input_digest,
      } as StageArtifact)
      await expect(readFile(prepared)).rejects.toMatchObject({ code: "ENOENT" })
      await expect(
        fixture.ports.artifactStore.get(
          interrupted.run_id,
          interrupted.stage,
          interrupted.stage_input_digest,
        ),
      ).resolves.toBeUndefined()

      const resumed = createLocalStageStore({
        projectRoot: root,
        key: KEY,
        executionIdentityDigest: IDENTITY,
        baseStore: fixture.ports.artifactStore,
        packageMeasurement: fakeMeasurement(build("b")),
      })
      await runManualCycle(fixture.input, {
        ...fixture.ports,
        executeStage,
        ...resumed,
        context,
      })
      const sameBatchRequests = executeStage.mock.calls
        .map(([request]) => request)
        .filter((request) => request.stage === "same_batch")
      expect(sameBatchRequests).toHaveLength(2)
      expect(sameBatchRequests[1]).toMatchObject({
        run_id: interrupted.run_id,
        stage_input_digest: interrupted.stage_input_digest,
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("does not seal or reuse a stage cancelled during build confirmation", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-local-stage-cancelled-build-"))
    const packageRoot = await mkdtemp(join(tmpdir(), "goppi-measured-package-"))
    try {
      const fixture = createFixture(root)
      await mkdir(join(packageRoot, "dist"))
      await writeFile(
        join(packageRoot, "package.json"),
        JSON.stringify({ name: "goppi", version: PACKAGE_VERSION }),
      )
      await writeFile(join(packageRoot, "dist/index.js"), "export const goppi = true\n")
      await writeFile(join(packageRoot, "README.md"), "Measured package fixture.\n")

      const controller = new AbortController()
      let abortOnNextFileRead = false
      let cancelledDuringScan = false
      const measured = createPackageMeasurement(
        {
          moduleUrl: pathToFileURL(join(packageRoot, "dist/index.js")).href,
          packageName: "goppi",
          packageVersion: PACKAGE_VERSION,
        },
        {
          afterFileRead() {
            if (abortOnNextFileRead) {
              abortOnNextFileRead = false
              cancelledDuringScan = true
              controller.abort()
            }
          },
        },
      )
      await measured.start()
      let confirmationCompleted = false
      const packageMeasurement: PackageMeasurement = {
        start: measured.start,
        async confirm() {
          const value = await measured.confirm()
          confirmationCompleted = true
          return value
        },
      }
      const executeStage = vi.fn(fixture.ports.executeStage)
      const context = { ...fixture.ports.context, artifactAttestationKey: KEY }
      const first = createLocalStageStore({
        projectRoot: root,
        key: KEY,
        executionIdentityDigest: IDENTITY,
        baseStore: fixture.ports.artifactStore,
        packageMeasurement,
        beforePublish: () => throwIfLocalExecutionCancelled(controller.signal),
        afterBeforePublish: () => throwIfLocalExecutionCancelled(controller.signal),
        beforeSeal: () => throwIfLocalExecutionCancelled(controller.signal),
        beforeCommit: () => throwIfLocalExecutionCancelled(controller.signal),
      })
      abortOnNextFileRead = true

      await expect(
        runManualCycle(fixture.input, {
          ...fixture.ports,
          executeStage,
          ...first,
          context,
        }),
      ).rejects.toMatchObject({ code: "LOCAL_EXECUTION_CANCELLED" })
      expect(cancelledDuringScan).toBe(true)
      expect(confirmationCompleted).toBe(true)
      expect(executeStage).toHaveBeenCalledTimes(1)
      const interrupted = executeStage.mock.calls[0]?.[0]
      if (interrupted === undefined) throw new Error("missing interrupted stage request")
      expect(interrupted.stage).toBe("same_batch")
      await expect(
        readFile(
          preparedPath(root, {
            run_id: interrupted.run_id,
            stage: interrupted.stage,
            stage_input_digest: interrupted.stage_input_digest,
          } as StageArtifact),
        ),
      ).rejects.toMatchObject({ code: "ENOENT" })
      await expect(
        fixture.ports.artifactStore.get(
          interrupted.run_id,
          interrupted.stage,
          interrupted.stage_input_digest,
        ),
      ).resolves.toBeUndefined()

      const resumed = createLocalStageStore({
        projectRoot: root,
        key: KEY,
        executionIdentityDigest: IDENTITY,
        baseStore: fixture.ports.artifactStore,
        packageMeasurement: fakeMeasurement(build("b")),
      })
      await runManualCycle(fixture.input, {
        ...fixture.ports,
        executeStage,
        ...resumed,
        context,
      })
      expect(
        executeStage.mock.calls.filter(([request]) => request.stage === "same_batch"),
      ).toHaveLength(2)
      const sameBatchRequests = executeStage.mock.calls
        .map(([request]) => request)
        .filter((request) => request.stage === "same_batch")
      expect(sameBatchRequests[1]).toMatchObject({
        run_id: interrupted.run_id,
        stage_input_digest: interrupted.stage_input_digest,
      })
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(packageRoot, { recursive: true, force: true })
    }
  })

  it("confirms after beforePublish so each seal records the current package state", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-local-stage-build-"))
    try {
      const fixture = createFixture(root)
      const order: string[] = []
      let beforePublishReached = false
      const measurement = fakeMeasurement(build("a"))
      measurement.confirm.mockImplementation(async () => {
        order.push("confirm")
        return beforePublishReached
          ? {
              package_name: "goppi",
              package_version: "0.1.0",
              build_digest: null,
              build_digest_unavailable_reason: "package_changed_during_run",
            }
          : build("a")
      })
      const local = createLocalStageStore({
        projectRoot: root,
        key: KEY,
        executionIdentityDigest: IDENTITY,
        packageMeasurement: measurement,
        beforePublish: () => {
          order.push("beforePublish")
          beforePublishReached = true
        },
      })
      expect(measurement.start).toHaveBeenCalledOnce()
      expect(measurement.confirm).not.toHaveBeenCalled()
      const result = await runManualCycle(fixture.input, {
        ...fixture.ports,
        ...local,
        context: { ...fixture.ports.context, artifactAttestationKey: KEY },
      })
      expect(measurement.confirm).toHaveBeenCalledTimes(result.stage_artifacts.length)
      expect(order).toEqual(result.stage_artifacts.flatMap(() => ["beforePublish", "confirm"]))
      for (const artifact of result.stage_artifacts)
        expect((await prepared(root, artifact)).attestation).toMatchObject({
          schema: "goppi.stored_artifact_attestation.v2",
          producer_build: {
            package_name: "goppi",
            package_version: "0.1.0",
            build_digest: null,
            build_digest_unavailable_reason: "package_changed_during_run",
          },
        })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("keeps the build that sealed a reused stage and records the resuming build for the rest", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-local-stage-resume-build-"))
    try {
      const fixture = createFixture(root)
      let publications = 0
      const first = createLocalStageStore({
        projectRoot: root,
        key: KEY,
        executionIdentityDigest: IDENTITY,
        packageMeasurement: fakeMeasurement(build("a")),
        beforePublish: () => {
          publications += 1
          if (publications === 2) throw new Error("simulated_interruption_before_held_in")
        },
      })
      const context = { ...fixture.ports.context, artifactAttestationKey: KEY }
      await expect(
        runManualCycle(fixture.input, { ...fixture.ports, ...first, context }),
      ).rejects.toThrow("simulated_interruption_before_held_in")
      const resumed = await runManualCycle(fixture.input, {
        ...fixture.ports,
        ...createLocalStageStore({
          projectRoot: root,
          key: KEY,
          executionIdentityDigest: IDENTITY,
          packageMeasurement: fakeMeasurement(build("b")),
        }),
        context,
      })
      const builds = await Promise.all(
        resumed.stage_artifacts.map(async (artifact) => [
          artifact.stage,
          (await prepared(root, artifact)).attestation.producer_build?.build_digest?.dirHash,
        ]),
      )
      expect(builds).toEqual([
        ["same_batch", digest("a")],
        ["held_in", digest("b")],
        ["held_out", digest("b")],
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("reads and reuses a stage an earlier goppi sealed with a v1 attestation", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-local-stage-v1-"))
    try {
      const fixture = createFixture(root)
      const context = { ...fixture.ports.context, artifactAttestationKey: KEY }
      const store = () =>
        createLocalStageStore({
          projectRoot: root,
          key: KEY,
          executionIdentityDigest: IDENTITY,
          packageMeasurement: fakeMeasurement(build("a")),
        })
      const result = await runManualCycle(fixture.input, { ...fixture.ports, ...store(), context })
      const artifact = result.stage_artifacts[0]
      if (artifact === undefined) throw new Error("missing first stage")
      const path = preparedPath(root, artifact)
      const envelope = JSON.parse(await readFile(path, "utf8"))
      const v1 = sealStoredArtifactAttestation(
        {
          schema: "goppi.stored_artifact_attestation.v1",
          run_id: artifact.run_id,
          stage: artifact.stage,
          stage_input_digest: artifact.stage_input_digest,
          artifact_digest: artifact.content_digest,
          ledger_digest: IDENTITY,
        },
        KEY,
      )
      await chmod(path, 0o600)
      await writeFile(path, `${canonicalJson({ ...envelope, attestation: v1 })}\n`)
      await expect(
        readAuthenticatedLocalStageAttestation({
          projectRoot: root,
          key: KEY,
          executionIdentityDigest: IDENTITY,
          runId: artifact.run_id,
          stage: artifact.stage,
          stageInputDigest: artifact.stage_input_digest,
          artifact,
        }),
      ).resolves.toEqual(v1)
      const rerun = createLocalStageStore({
        projectRoot: root,
        key: KEY,
        executionIdentityDigest: IDENTITY,
        packageMeasurement: fakeMeasurement(build("b")),
      })
      await expect(rerun.attestStoredArtifact(artifact)).resolves.toEqual(v1)
      expect(await runManualCycle(fixture.input, { ...fixture.ports, ...rerun, context })).toEqual(
        result,
      )
      await expect(
        readAuthenticatedLocalPreparedStage({
          projectRoot: root,
          key: KEY,
          executionIdentityDigest: IDENTITY,
          runId: artifact.run_id,
          stage: artifact.stage,
          stageInputDigest: artifact.stage_input_digest,
        }),
      ).resolves.toMatchObject({ attestation: v1 })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

function digest(label: string): string {
  return label.repeat(64)
}

function build(label: string): ProducerBuild {
  return {
    package_name: "goppi",
    package_version: "0.1.0",
    build_digest: { dirHash: digest(label) },
    build_digest_unavailable_reason: null,
  }
}

function fakeMeasurement(value: ProducerBuild) {
  return {
    start: vi.fn(async () => value),
    confirm: vi.fn(async () => value),
  } satisfies PackageMeasurement
}

function preparedPath(root: string, artifact: StageArtifact): string {
  return join(
    root,
    `.goppi/runs/${artifact.run_id.slice(7)}/local-stages/${artifact.stage}/${artifact.stage_input_digest.slice(7)}.json`,
  )
}

async function prepared(root: string, artifact: StageArtifact) {
  return JSON.parse(await readFile(preparedPath(root, artifact), "utf8")) as {
    attestation: {
      schema: string
      producer_build?: { build_digest: { dirHash: string } | null }
    }
  }
}
