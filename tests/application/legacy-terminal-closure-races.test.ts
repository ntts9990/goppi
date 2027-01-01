import { mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { runLocalNativeCycle } from "../../src/application/live-execution/cycle.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import { storeLocalRunResult } from "../../src/application/live-execution/run-store.js"
import { createLegacyTerminalClosure } from "../../src/application/observations/legacy-terminal-closure.js"
import { createDockerAttemptStore } from "../../src/runtime/docker-store.js"
import { createNativeAttemptStore } from "../../src/runtime/native-store.js"
import { createLegacyTerminalClosureFixtures } from "./legacy-terminal-closure-fixtures.js"

const { roots, nativeFixture, temporaryRoot } = createLegacyTerminalClosureFixtures(
  new Set<string>(),
)
const missingAttemptRootAtOpen = vi.hoisted(() => ({ enabled: false }))
const missingAttemptRootAfterRealpath = vi.hoisted(() => ({ enabled: false, observed: false }))
const missingCollectedChild = vi.hoisted(() => ({
  parent: undefined as string | undefined,
  child: undefined as string | undefined,
  armed: false,
  observed: false,
}))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    open: (async (...args: Parameters<typeof actual.open>) => {
      if (missingCollectedChild.armed && String(args[0]) === missingCollectedChild.child) {
        missingCollectedChild.armed = false
        missingCollectedChild.observed = true
        await actual.rm(String(args[0]), { recursive: true })
      }
      return actual.open(...args)
    }) as typeof actual.open,
    opendir: (async (...args: Parameters<typeof actual.opendir>) => {
      if (missingAttemptRootAtOpen.enabled && String(args[0]).endsWith("/.goppi/native-attempts")) {
        missingAttemptRootAtOpen.enabled = false
        const cause = new Error("attempt root disappeared before open") as NodeJS.ErrnoException
        cause.code = "ENOENT"
        throw cause
      }
      const directory = await actual.opendir(...args)
      if (String(args[0]) === missingCollectedChild.parent) missingCollectedChild.armed = true
      return directory
    }) as typeof actual.opendir,
    realpath: (async (...args: Parameters<typeof actual.realpath>) => {
      const result = await actual.realpath(...args)
      if (
        missingAttemptRootAfterRealpath.enabled &&
        String(args[0]).endsWith("/.goppi/docker-attempts")
      ) {
        missingAttemptRootAfterRealpath.enabled = false
        missingAttemptRootAfterRealpath.observed = true
        await actual.rm(String(args[0]), { recursive: true })
      }
      return result
    }) as typeof actual.realpath,
  }
})

// Each case runs a native cycle, as legacy-terminal-closure.test.ts does, and took 9 to 12 s on CI
// runners; 90 s leaves a loaded host room and still ends a hang.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 })

afterEach(async () => {
  vi.restoreAllMocks()
  missingAttemptRootAtOpen.enabled = false
  missingAttemptRootAfterRealpath.enabled = false
  missingAttemptRootAfterRealpath.observed = false
  missingCollectedChild.parent = undefined
  missingCollectedChild.child = undefined
  missingCollectedChild.armed = false
  missingCollectedChild.observed = false
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("legacy terminal evidence closure", () => {
  it("requires an explicit quiesced-writer declaration before reading source state", async () => {
    const source = await temporaryRoot("legacy-no-quiescence")
    const archive = await temporaryRoot("legacy-no-quiescence-archive")
    await expect(
      createLegacyTerminalClosure({
        sourceProjectRoot: source,
        archiveProjectRoot: archive,
        alias: "missing",
        writersQuiesced: false as true,
      }),
    ).rejects.toMatchObject({ code: "LEGACY_TERMINAL_CLOSURE_WRITERS_NOT_QUIESCED" })
    await expect(stat(join(archive, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses an incomplete authenticated stage closure without repairing source files", async () => {
    const project = await nativeFixture()
    const result = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: project.root,
      plan: project.plan,
      runAlias: "terminal-missing-stage",
      resolveCredential: project.resolveCredential,
    })
    const stage = result.cycle.stage_artifacts[0]
    if (stage === undefined) throw new Error("missing fixture stage")
    const artifactPath = join(
      project.root,
      `.goppi/runs/${result.cycle.run_id.slice(7)}/artifacts/${stage.content_digest.slice(7)}.json`,
    )
    await rm(artifactPath)
    const archive = await temporaryRoot("legacy-missing-stage-archive")

    await expect(
      createLegacyTerminalClosure({
        sourceProjectRoot: project.root,
        archiveProjectRoot: archive,
        alias: "terminal-missing-stage",
        writersQuiesced: true,
      }),
    ).rejects.toThrow()
    await expect(stat(artifactPath)).rejects.toMatchObject({ code: "ENOENT" })
    await expect(stat(join(archive, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses an attempted process omitted from the sealed result", async () => {
    const project = await nativeFixture()
    const result = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: project.root,
      plan: project.plan,
      runAlias: "terminal-orphan-source",
      resolveCredential: project.resolveCredential,
    })
    await rm(join(project.root, `.goppi/runs/${result.cycle.run_id.slice(7)}/local-result.json`))
    const key = await loadLocalIntegrityKey(project.root, { create: false })
    await storeLocalRunResult(
      project.root,
      {
        schema: result.schema,
        ...(result.backend === undefined ? {} : { backend: result.backend }),
        reservation: result.reservation,
        cycle: result.cycle,
        profile: result.profile,
        observations: result.observations.slice(1),
        ...(result.transport_waits === undefined
          ? {}
          : { transport_waits: result.transport_waits }),
        ...(result.resume_replays === undefined ? {} : { resume_replays: result.resume_replays }),
        ...(result.holdout_exposure === undefined
          ? {}
          : { holdout_exposure: result.holdout_exposure }),
      },
      key,
    )
    const archive = await temporaryRoot("legacy-orphan-archive")

    await expect(
      createLegacyTerminalClosure({
        sourceProjectRoot: project.root,
        archiveProjectRoot: archive,
        alias: "terminal-orphan-source",
        writersQuiesced: true,
      }),
    ).rejects.toMatchObject({ code: "LEGACY_TERMINAL_CLOSURE_NOT_TERMINAL" })
    await expect(stat(join(archive, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses an unrelated active attempt anywhere in the project", async () => {
    const project = await nativeFixture()
    await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: project.root,
      plan: project.plan,
      runAlias: "terminal-active-project",
      resolveCredential: project.resolveCredential,
    })
    const attempts = await createNativeAttemptStore(project.root)
    await attempts.reserve({
      attempt_id: "unrelated-active-attempt",
      request_digest: `sha256:${"a".repeat(64)}`,
      executable_digest: `sha256:${"b".repeat(64)}`,
      executable_source: "private_content_snapshot",
      profile_identity_digest: `sha256:${"c".repeat(64)}`,
      snapshot_digest: `sha256:${"d".repeat(64)}`,
    })
    const archive = await temporaryRoot("legacy-active-project-archive")

    await expect(
      createLegacyTerminalClosure({
        sourceProjectRoot: project.root,
        archiveProjectRoot: archive,
        alias: "terminal-active-project",
        writersQuiesced: true,
      }),
    ).rejects.toMatchObject({ code: "LEGACY_TERMINAL_CLOSURE_NOT_TERMINAL" })
    await expect(stat(join(archive, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })

    missingAttemptRootAtOpen.enabled = true
    await expect(
      createLegacyTerminalClosure({
        sourceProjectRoot: project.root,
        archiveProjectRoot: archive,
        alias: "terminal-active-project",
        writersQuiesced: true,
      }),
    ).rejects.toMatchObject({ code: "LEGACY_TERMINAL_CLOSURE_INVALID" })
    expect(missingAttemptRootAtOpen.enabled).toBe(false)
    await expect(stat(join(archive, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses an active attempt added after the first project-wide scan", async () => {
    const project = await nativeFixture()
    await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: project.root,
      plan: project.plan,
      runAlias: "terminal-late-attempt",
      resolveCredential: project.resolveCredential,
    })
    const attempts = await createNativeAttemptStore(project.root)
    const archive = await temporaryRoot("legacy-late-attempt-archive")

    await expect(
      createLegacyTerminalClosure({
        sourceProjectRoot: project.root,
        archiveProjectRoot: archive,
        alias: "terminal-late-attempt",
        writersQuiesced: true,
        ports: {
          beforeFinalStabilityCheck: async () => {
            await attempts.reserve({
              attempt_id: "late-active-attempt",
              request_digest: `sha256:${"a".repeat(64)}`,
              executable_digest: `sha256:${"b".repeat(64)}`,
              executable_source: "private_content_snapshot",
              profile_identity_digest: `sha256:${"c".repeat(64)}`,
              snapshot_digest: `sha256:${"d".repeat(64)}`,
            })
          },
        },
      }),
    ).rejects.toMatchObject({ code: "LEGACY_TERMINAL_CLOSURE_NOT_TERMINAL" })
    await expect(stat(join(archive, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses an attempt namespace created after the first project-wide scan", async () => {
    const project = await nativeFixture()
    await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: project.root,
      plan: project.plan,
      runAlias: "terminal-late-namespace",
      resolveCredential: project.resolveCredential,
    })
    const dockerAttempts = join(project.root, ".goppi/docker-attempts")
    await expect(stat(dockerAttempts)).rejects.toMatchObject({ code: "ENOENT" })
    const archive = await temporaryRoot("legacy-late-namespace-archive")

    await expect(
      createLegacyTerminalClosure({
        sourceProjectRoot: project.root,
        archiveProjectRoot: archive,
        alias: "terminal-late-namespace",
        writersQuiesced: true,
        ports: {
          beforeFinalStabilityCheck: async () => {
            await mkdir(dockerAttempts, { mode: 0o700 })
          },
        },
      }),
    ).rejects.toMatchObject({ code: "LEGACY_TERMINAL_CLOSURE_INVALID" })
    await expect(stat(join(archive, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("reports a late native key loss as a closure failure", async () => {
    const project = await nativeFixture()
    await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: project.root,
      plan: project.plan,
      runAlias: "terminal-late-key-loss",
      resolveCredential: project.resolveCredential,
    })
    const archive = await temporaryRoot("legacy-late-key-loss-archive")

    await expect(
      createLegacyTerminalClosure({
        sourceProjectRoot: project.root,
        archiveProjectRoot: archive,
        alias: "terminal-late-key-loss",
        writersQuiesced: true,
        ports: {
          beforeFinalStabilityCheck: () =>
            rm(join(project.root, ".goppi/native-authentication-key.json")),
        },
      }),
    ).rejects.toMatchObject({ code: "LEGACY_TERMINAL_CLOSURE_INVALID" })
    await expect(stat(join(archive, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses a project-wide attempt root lost after positive path inspection", async () => {
    const project = await nativeFixture()
    await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: project.root,
      plan: project.plan,
      runAlias: "terminal-lost-docker-root",
      resolveCredential: project.resolveCredential,
    })
    const store = await createDockerAttemptStore(project.root)
    await store.reserve({
      attempt_id: "unrelated-docker-active",
      request_digest: `sha256:${"a".repeat(64)}`,
      image_repo_digest: `fixture@sha256:${"b".repeat(64)}`,
      image_id: `sha256:${"c".repeat(64)}`,
      platform: "linux",
      architecture: "amd64",
      container_name: "goppi-unrelated-docker-active",
      project_scope_id: store.projectScopeId,
    })
    const archive = await temporaryRoot("legacy-lost-docker-root-archive")
    missingAttemptRootAfterRealpath.enabled = true

    await expect(
      createLegacyTerminalClosure({
        sourceProjectRoot: project.root,
        archiveProjectRoot: archive,
        alias: "terminal-lost-docker-root",
        writersQuiesced: true,
      }),
    ).rejects.toMatchObject({ code: "LEGACY_TERMINAL_CLOSURE_INVALID" })
    expect(missingAttemptRootAfterRealpath.observed).toBe(true)
    await expect(stat(join(archive, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("detects source changes between collection and final publication", async () => {
    const project = await nativeFixture()
    await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: project.root,
      plan: project.plan,
      runAlias: "terminal-changing",
      resolveCredential: project.resolveCredential,
    })
    const archive = await temporaryRoot("legacy-changing-archive")

    await expect(
      createLegacyTerminalClosure({
        sourceProjectRoot: project.root,
        archiveProjectRoot: archive,
        alias: "terminal-changing",
        writersQuiesced: true,
        ports: {
          beforeFinalStabilityCheck: async () => {
            const configPath = join(project.root, ".goppi/config.json")
            await writeFile(configPath, `${await readFile(configPath, "utf8")} `)
          },
        },
      }),
    ).rejects.toMatchObject({ code: "LEGACY_TERMINAL_CLOSURE_INVALID" })
    await expect(stat(join(archive, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses a file added to a collected snapshot after enumeration", async () => {
    const project = await nativeFixture()
    const result = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: project.root,
      plan: project.plan,
      runAlias: "terminal-late-snapshot-file",
      resolveCredential: project.resolveCredential,
    })
    const archive = await temporaryRoot("legacy-late-snapshot-file-archive")
    const snapshot = join(
      project.root,
      ".goppi/workspaces",
      result.reservation.workspace_namespace,
      "baseline",
    )

    await expect(
      createLegacyTerminalClosure({
        sourceProjectRoot: project.root,
        archiveProjectRoot: archive,
        alias: "terminal-late-snapshot-file",
        writersQuiesced: true,
        ports: {
          beforeFinalStabilityCheck: () => writeFile(join(snapshot, "late-file.txt"), "late"),
        },
      }),
    ).rejects.toMatchObject({ code: "LEGACY_TERMINAL_CLOSURE_INVALID" })
    await expect(stat(join(archive, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("reports a collected child lost after its parent was enumerated", async () => {
    const project = await nativeFixture()
    const result = await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: project.root,
      plan: project.plan,
      runAlias: "terminal-lost-snapshot-child",
      resolveCredential: project.resolveCredential,
    })
    const archive = await temporaryRoot("legacy-lost-snapshot-child-archive")
    missingCollectedChild.parent = await realpath(
      join(project.root, ".goppi/workspaces", result.reservation.workspace_namespace, "baseline"),
    )
    missingCollectedChild.child = join(missingCollectedChild.parent, "tools")

    await expect(
      createLegacyTerminalClosure({
        sourceProjectRoot: project.root,
        archiveProjectRoot: archive,
        alias: "terminal-lost-snapshot-child",
        writersQuiesced: true,
      }),
    ).rejects.toMatchObject({ code: "LEGACY_TERMINAL_CLOSURE_INCOMPLETE" })
    expect(missingCollectedChild.observed).toBe(true)
    await expect(stat(join(archive, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  })
})
