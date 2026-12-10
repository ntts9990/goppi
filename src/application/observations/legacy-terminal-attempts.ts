import { canonicalJson } from "../../content-addressing/canonical-json.js"
import {
  readObservedProjectDirectory,
  readProjectFile,
  resolveOptionalProjectDirectoryWithIdentity,
} from "../../project/artifacts.js"
import {
  DOCKER_CONTAINER_CREATE_INTENTS_MAX,
  openDockerAttemptReader,
  verifyDockerRecoveryPair,
} from "../../runtime/docker-store.js"
import { NativeAttemptIdSchema } from "../../runtime/native-contracts.js"
import { openNativeAttemptReader } from "../../runtime/native-store.js"
import { LegacyTerminalClosureError } from "./legacy-terminal-errors.js"

export async function observeLegacyTerminalAttempts(
  root: string,
  deadline: number,
  maxEntries: number,
) {
  const initial = await assertProjectAttemptsTerminal(root, deadline, maxEntries)
  return {
    async verifyUnchanged() {
      if (
        canonicalJson(await assertProjectAttemptsTerminal(root, deadline, maxEntries)) !==
        canonicalJson(initial)
      )
        throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
    },
  }
}

async function assertProjectAttemptsTerminal(root: string, deadline: number, maxEntries: number) {
  try {
    return await inspectProjectAttemptsTerminal(root, deadline, maxEntries)
  } catch (cause) {
    if (cause instanceof LegacyTerminalClosureError) throw cause
    throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
  }
}

async function inspectProjectAttemptsTerminal(root: string, deadline: number, maxEntries: number) {
  let entries = 0
  const list = async (namespace: "native-attempts" | "docker-attempts") => {
    const relative = `.goppi/${namespace}`
    try {
      const observed = await resolveOptionalProjectDirectoryWithIdentity(root, relative)
      if (observed === undefined) return { ids: [], identity: null }
      const ids = await readObservedProjectDirectory(observed, relative, async (directory) => {
        const found: string[] = []
        for await (const entry of directory) {
          entries += 1
          if (entries > maxEntries || performance.now() > deadline)
            throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_LIMIT_EXCEEDED")
          if (!entry.isDirectory())
            throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_NOT_TERMINAL")
          try {
            found.push(NativeAttemptIdSchema.parse(entry.name))
          } catch {
            throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_NOT_TERMINAL")
          }
        }
        return found
      })
      return {
        ids: ids.sort(),
        identity: [observed.identity.dev.toString(), observed.identity.ino.toString()],
      }
    } catch (cause) {
      if (cause instanceof LegacyTerminalClosureError) throw cause
      throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_INVALID")
    }
  }
  const native = await list("native-attempts")
  const nativeIds = native.ids
  if (nativeIds.length > 0) {
    const reader = await openNativeAttemptReader(root)
    for (const attemptId of nativeIds) {
      const files = await attemptFiles(root, "native-attempts", attemptId, deadline)
      if (
        files.some((name) => !["reservation.json", "receipt.json", "cleanup.json"].includes(name))
      )
        throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_NOT_TERMINAL")
      const attempt = await reader.inspect(attemptId)
      if (attempt === null || attempt.receipt === null || attempt.cleanup !== "complete")
        throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_NOT_TERMINAL")
    }
  }
  const docker = await list("docker-attempts")
  const dockerIds = docker.ids
  if (dockerIds.length > 0) {
    const reader = await openDockerAttemptReader(root)
    for (const attemptId of dockerIds) {
      const files = await attemptFiles(root, "docker-attempts", attemptId, deadline)
      const reserved = new Set<string>()
      const released = new Set<string>()
      for (const name of files) {
        const reservation = /^recovery-([0-9]{8})-reserved\.json$/u.exec(name)
        const release = /^recovery-([0-9]{8})-released\.json$/u.exec(name)
        const intent = /^05-container-create-intent-([0-9]{8})\.json$/u.exec(name)?.[1]
        if (reservation?.[1] !== undefined) reserved.add(reservation[1])
        else if (release?.[1] !== undefined) released.add(release[1])
        // The owner scope and create records are immutable parts of a terminal journal, which the
        // reader below verifies with the rest; it reads only these create-intent ordinals.
        else if (
          intent !== undefined &&
          Number(intent) >= 1 &&
          Number(intent) <= DOCKER_CONTAINER_CREATE_INTENTS_MAX
        )
          continue
        else if (
          ![
            "00-reserved.json",
            "01-owner-pid-namespace.json",
            "06-container-create-outcome.json",
            "10-container-created.json",
            "20-start-intended.json",
            "27-unstarted-cause.json",
            "28-unstarted-cause-unrecorded.json",
            "30-terminal-observed.json",
            "40-receipt-persisted.json",
            "50-container-cleaned.json",
            "receipt.json",
          ].includes(name)
        )
          throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_NOT_TERMINAL")
      }
      if (
        [...reserved].some((generation) => !released.has(generation)) ||
        [...released].some((generation) => !reserved.has(generation))
      )
        throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_NOT_TERMINAL")
      for (const generation of reserved) {
        try {
          verifyDockerRecoveryPair(
            JSON.parse(
              await readProjectFile(
                root,
                `.goppi/docker-attempts/${attemptId}/recovery-${generation}-reserved.json`,
                { maxBytes: 64 * 1024 },
              ),
            ),
            JSON.parse(
              await readProjectFile(
                root,
                `.goppi/docker-attempts/${attemptId}/recovery-${generation}-released.json`,
                { maxBytes: 64 * 1024 },
              ),
            ),
            Number(generation),
          )
        } catch {
          throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_NOT_TERMINAL")
        }
      }
      const attempt = await reader.inspect(attemptId)
      if (
        attempt === null ||
        attempt.terminalObserved === null ||
        attempt.receipt === null ||
        attempt.cleanup !== "removed"
      )
        throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_NOT_TERMINAL")
    }
  }
  return { native, docker }
}

async function attemptFiles(
  root: string,
  namespace: "native-attempts" | "docker-attempts",
  attemptId: string,
  deadline: number,
) {
  const relative = `.goppi/${namespace}/${attemptId}`
  try {
    const observed = await resolveOptionalProjectDirectoryWithIdentity(root, relative)
    if (observed === undefined)
      throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_NOT_TERMINAL")
    return await readObservedProjectDirectory(observed, relative, async (directory) => {
      const files: string[] = []
      for await (const entry of directory) {
        if (files.length >= 1_000 || performance.now() > deadline)
          throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_LIMIT_EXCEEDED")
        if (!entry.isFile())
          throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_NOT_TERMINAL")
        files.push(entry.name)
      }
      return files.sort()
    })
  } catch (cause) {
    if (cause instanceof LegacyTerminalClosureError) throw cause
    throw new LegacyTerminalClosureError("LEGACY_TERMINAL_CLOSURE_NOT_TERMINAL")
  }
}
