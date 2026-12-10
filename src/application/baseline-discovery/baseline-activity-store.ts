import { join } from "node:path"

import type { ReadProjectByteBudget } from "../../project/artifacts.js"
import {
  readObservedProjectDirectory,
  resolveOptionalProjectDirectoryWithIdentity,
} from "../../project/artifacts.js"
import { ProjectError } from "../../project/errors.js"
import {
  assertNoOrphanPrivateFilePublication,
  isMissing,
  type PrivateEntryIdentity,
  parsePrivateFilePublicationTemporary,
} from "../../project/private-filesystem.js"
import { readAuthenticatedArtifact, writeAuthenticatedArtifact } from "./authenticated-artifacts.js"
import {
  BASELINE_ACTIVITY_LIMITS,
  type BaselineActivityAttestation,
  BaselineActivityAttestationSchema,
  type BaselineActivityReconciliationResult,
  BaselineActivityReconciliationResultSchema,
  type BaselineActivityRelease,
  BaselineActivityReleaseSchema,
  type BaselineActivityReservation,
  BaselineActivityReservationSchema,
  verifyBaselineActivityAttestation,
  verifyBaselineActivityReconciliationResult,
  verifyBaselineActivityRelease,
  verifyBaselineActivityReservation,
} from "./baseline-activity-contracts.js"

const OWNER_NAME = /^\d{8}-(?:reserved|released)\.json$/u

type BaselineActivityStoreTestHooks = Readonly<{
  onReconciliationGenerationDirectoryOpened?: (observation: {
    readonly admissionGeneration: number
  }) => void | Promise<void>
  onReconciliationDirectoryObserved?: (observation: {
    readonly admissionGeneration: number
  }) => void | Promise<void>
  onReconciliationNamesListed?: (observation: {
    readonly admissionGeneration: number
    readonly names: readonly string[]
  }) => void | Promise<void>
  onPublicationTemporaryObserved?: (observation: {
    readonly entryName: string
    readonly targetName: string
  }) => void | Promise<void>
}>

type ActivityScan = { deadline: number; entries: number; maximum: number }
type ObservedProjectDirectory = Exclude<
  Awaited<ReturnType<typeof resolveOptionalProjectDirectoryWithIdentity>>,
  undefined
>

export function createBaselineActivityStore(input: {
  projectRoot: string
  alias: string
  key: Uint8Array
  budget: ReadProjectByteBudget
  publicationTestHooks?: BaselineActivityStoreTestHooks
}) {
  const owners = `.goppi/baseline-discoveries/${input.alias}/activity-owners`
  const reconciliation = `.goppi/baseline-discoveries/${input.alias}/activity-reconciliations`
  const read = <T>(
    path: string,
    schema: import("zod").ZodType<T>,
    verify: (value: unknown, key: Uint8Array) => T,
  ) =>
    readAuthenticatedArtifact(input.projectRoot, path, schema, verify, input.key, {
      maxBytes: BASELINE_ACTIVITY_LIMITS.maxArtifactBytes,
      budget: input.budget,
    })
  const write = <T>(
    path: string,
    schema: import("zod").ZodType<T>,
    verify: (value: unknown, key: Uint8Array) => T,
    value: T,
  ) =>
    writeAuthenticatedArtifact(
      input.projectRoot,
      path,
      schema,
      verify,
      input.key,
      BASELINE_ACTIVITY_LIMITS.maxArtifactBytes,
      value,
      input.budget,
    )
  return Object.freeze({
    listOwnerNames: () =>
      listNames(input.projectRoot, owners, OWNER_NAME, 512, {
        testHooks: input.publicationTestHooks,
        retryOnPeerPublication: true,
      }),
    readReservation: (generation: number) =>
      read(
        `${owners}/${ownerName(generation, "reserved")}`,
        BaselineActivityReservationSchema,
        verifyBaselineActivityReservation,
      ),
    writeReservation: (value: BaselineActivityReservation) =>
      write(
        `${owners}/${ownerName(value.generation, "reserved")}`,
        BaselineActivityReservationSchema,
        verifyBaselineActivityReservation,
        value,
      ),
    readRelease: (generation: number) =>
      read(
        `${owners}/${ownerName(generation, "released")}`,
        BaselineActivityReleaseSchema,
        verifyBaselineActivityRelease,
      ),
    writeRelease: (value: BaselineActivityRelease) =>
      write(
        `${owners}/${ownerName(value.generation, "released")}`,
        BaselineActivityReleaseSchema,
        verifyBaselineActivityRelease,
        value,
      ),
    listReconciliationNames: (admissionGeneration: number) =>
      listReconciliationNames(
        input.projectRoot,
        reconciliation,
        admissionGeneration,
        input.publicationTestHooks,
      ),
    readReconciliationHistory: () =>
      readReconciliationHistory(
        input.projectRoot,
        reconciliation,
        read,
        input.publicationTestHooks,
      ),
    readAttestation: (admissionGeneration: number, generation: number) =>
      read(
        reconciliationPath(reconciliation, admissionGeneration, generation, "attestation"),
        BaselineActivityAttestationSchema,
        verifyBaselineActivityAttestation,
      ),
    writeAttestation: async (value: BaselineActivityAttestation) => {
      const existing = await read(
        reconciliationPath(
          reconciliation,
          value.admission_generation,
          value.attestation_generation,
          "attestation",
        ),
        BaselineActivityAttestationSchema,
        verifyBaselineActivityAttestation,
      )
      if (existing === undefined)
        await assertAttestationCapacity(
          input.projectRoot,
          reconciliation,
          input.publicationTestHooks,
        )
      return write(
        reconciliationPath(
          reconciliation,
          value.admission_generation,
          value.attestation_generation,
          "attestation",
        ),
        BaselineActivityAttestationSchema,
        verifyBaselineActivityAttestation,
        value,
      )
    },
    readReconciliationResult: (admissionGeneration: number, generation: number) =>
      read(
        reconciliationPath(reconciliation, admissionGeneration, generation, "result"),
        BaselineActivityReconciliationResultSchema,
        verifyBaselineActivityReconciliationResult,
      ),
    writeReconciliationResult: (value: BaselineActivityReconciliationResult) =>
      write(
        reconciliationPath(
          reconciliation,
          value.admission_generation,
          value.attestation_generation,
          "result",
        ),
        BaselineActivityReconciliationResultSchema,
        verifyBaselineActivityReconciliationResult,
        value,
      ),
  })
}

async function listReconciliationNames(
  projectRoot: string,
  root: string,
  admissionGeneration: number,
  testHooks?: BaselineActivityStoreTestHooks,
) {
  const history = await listReconciliationHistory(projectRoot, root, testHooks, admissionGeneration)
  return (
    history.generations.find((generation) => generation.admissionGeneration === admissionGeneration)
      ?.names ?? Object.freeze([])
  )
}

async function readReconciliationHistory(
  projectRoot: string,
  root: string,
  read: <T>(
    path: string,
    schema: import("zod").ZodType<T>,
    verify: (value: unknown, key: Uint8Array) => T,
  ) => Promise<T | undefined>,
  testHooks?: BaselineActivityStoreTestHooks,
) {
  const history = await listReconciliationHistory(projectRoot, root, testHooks)
  if (history.rootIdentity === undefined) return Object.freeze([])
  try {
    const entries: Array<{
      admissionGeneration: number
      attestation: BaselineActivityAttestation | undefined
      result: BaselineActivityReconciliationResult | undefined
    }> = []
    for (const generation of history.generations) {
      assertScanDeadline(history.scan)
      const currentRoot = await resolveOptionalProjectDirectoryWithIdentity(projectRoot, root)
      if (
        currentRoot === undefined ||
        currentRoot.identity.dev !== history.rootIdentity.dev ||
        currentRoot.identity.ino !== history.rootIdentity.ino
      )
        throw activityHistoryInvalid()
      const generationEntries = await readObservedProjectDirectory(
        generation.directory,
        generation.path,
        async () => {
          const values: Array<{
            admissionGeneration: number
            attestation: BaselineActivityAttestation | undefined
            result: BaselineActivityReconciliationResult | undefined
          }> = []
          for (const name of generation.names) {
            assertScanDeadline(history.scan)
            const attestationGeneration = Number(name.slice(0, 4))
            if (name.endsWith("-attestation.json")) {
              const value = await read(
                reconciliationPath(
                  root,
                  generation.admissionGeneration,
                  attestationGeneration,
                  "attestation",
                ),
                BaselineActivityAttestationSchema,
                verifyBaselineActivityAttestation,
              )
              if (value === undefined) throw activityHistoryInvalid()
              if (
                value.admission_generation !== generation.admissionGeneration ||
                value.attestation_generation !== attestationGeneration
              )
                throw activityHistoryInvalid()
              values.push({
                admissionGeneration: generation.admissionGeneration,
                attestation: value,
                result: undefined,
              })
              continue
            }
            const value = await read(
              reconciliationPath(
                root,
                generation.admissionGeneration,
                attestationGeneration,
                "result",
              ),
              BaselineActivityReconciliationResultSchema,
              verifyBaselineActivityReconciliationResult,
            )
            if (value === undefined) throw activityHistoryInvalid()
            if (
              value.admission_generation !== generation.admissionGeneration ||
              value.attestation_generation !== attestationGeneration
            )
              throw activityHistoryInvalid()
            values.push({
              admissionGeneration: generation.admissionGeneration,
              attestation: undefined,
              result: value,
            })
          }
          return values
        },
      )
      entries.push(...generationEntries)
    }
    return Object.freeze(entries)
  } catch (cause) {
    throw activityHistoryInvalid(cause)
  }
}

type ReconciliationGenerationSnapshot = Readonly<{
  admissionGeneration: number
  path: string
  directory: ObservedProjectDirectory
  names: readonly string[]
}>

async function listReconciliationHistory(
  projectRoot: string,
  root: string,
  testHooks?: BaselineActivityStoreTestHooks,
  targetGeneration?: number,
): Promise<
  Readonly<{
    rootIdentity: PrivateEntryIdentity | undefined
    scan: ActivityScan
    generations: readonly ReconciliationGenerationSnapshot[]
  }>
> {
  const scan = reconciliationScan()
  const resolved = await resolveOptionalProjectDirectoryWithIdentity(projectRoot, root).catch(
    (cause: unknown) => {
      throw activityHistoryInvalid(cause)
    },
  )
  if (resolved === undefined)
    return Object.freeze({ rootIdentity: undefined, scan, generations: Object.freeze([]) })
  try {
    const generations = await readObservedProjectDirectory(
      resolved,
      root,
      async (directoryEntries) => {
        const entries: ReconciliationGenerationSnapshot[] = []
        let generationCount = 0
        let attestationCount = 0
        for await (const entry of directoryEntries) {
          consumeScan(scan)
          if (!entry.isDirectory() || !/^\d{8}$/u.test(entry.name)) throw activityHistoryInvalid()
          generationCount += 1
          if (generationCount > BASELINE_ACTIVITY_LIMITS.maxAdmissionGenerations)
            throw activityHistoryInvalid()
          const admissionGeneration = Number(entry.name)
          const generationPath = `${root}/${entry.name}`
          const generationDirectory = await resolveOptionalProjectDirectoryWithIdentity(
            projectRoot,
            generationPath,
          )
          if (generationDirectory === undefined) throw activityHistoryInvalid()
          await testHooks?.onReconciliationDirectoryObserved?.({ admissionGeneration })
          const names = await listNames(
            projectRoot,
            generationPath,
            /^\d{4}-(?:attestation|result)\.json$/u,
            BASELINE_ACTIVITY_LIMITS.maxReconciliationsPerAdmission * 2,
            {
              sharedScan: scan,
              testHooks,
              initialObservation: generationDirectory,
              onDirectoryOpened:
                targetGeneration === admissionGeneration
                  ? () =>
                      testHooks?.onReconciliationGenerationDirectoryOpened?.({
                        admissionGeneration,
                      })
                  : undefined,
            },
          )
          await testHooks?.onReconciliationNamesListed?.({ admissionGeneration, names })
          const attestations = names.filter((name) => name.endsWith("-attestation.json"))
          attestationCount += attestations.length
          if (
            attestationCount > BASELINE_ACTIVITY_LIMITS.maxReconciliationsPerAlias ||
            names.length > BASELINE_ACTIVITY_LIMITS.maxReconciliationEntries * 2
          )
            throw activityHistoryInvalid()
          entries.push(
            Object.freeze({
              admissionGeneration,
              path: generationPath,
              directory: generationDirectory,
              names,
            }),
          )
        }
        return Object.freeze(entries)
      },
    )
    return Object.freeze({ rootIdentity: resolved.identity, scan, generations })
  } catch (cause) {
    throw activityHistoryInvalid(cause)
  }
}

async function assertAttestationCapacity(
  projectRoot: string,
  root: string,
  testHooks?: BaselineActivityStoreTestHooks,
) {
  const scan = reconciliationScan()
  let resolved: Awaited<ReturnType<typeof resolveOptionalProjectDirectoryWithIdentity>>
  try {
    resolved = await resolveOptionalProjectDirectoryWithIdentity(projectRoot, root)
  } catch (cause) {
    throw activityHistoryInvalid(cause)
  }
  if (resolved === undefined) return
  try {
    await readObservedProjectDirectory(resolved, root, async (directoryEntries) => {
      let count = 0
      for await (const entry of directoryEntries) {
        consumeScan(scan)
        if (!entry.isDirectory() || !/^\d{8}$/u.test(entry.name))
          throw new Error("BASELINE_ACTIVITY_HISTORY_INVALID")
        const nestedPath = `${root}/${entry.name}`
        await testHooks?.onReconciliationDirectoryObserved?.({
          admissionGeneration: Number(entry.name),
        })
        const nestedObservation = await resolveOptionalProjectDirectoryWithIdentity(
          projectRoot,
          nestedPath,
        )
        if (nestedObservation === undefined) throw activityHistoryInvalid()
        const nested = await listNames(
          projectRoot,
          nestedPath,
          /^\d{4}-(?:attestation|result)\.json$/u,
          BASELINE_ACTIVITY_LIMITS.maxReconciliationsPerAdmission * 2,
          { sharedScan: scan, initialObservation: nestedObservation },
        )
        count += nested.filter((name) => name.endsWith("-attestation.json")).length
        if (count >= BASELINE_ACTIVITY_LIMITS.maxReconciliationsPerAlias)
          throw new Error("BASELINE_ACTIVITY_HISTORY_INVALID")
      }
    })
  } catch (cause) {
    throw activityHistoryInvalid(cause)
  }
}

function ownerName(generation: number, state: "reserved" | "released"): string {
  return `${generationName(generation)}-${state}.json`
}

function generationName(generation: number): string {
  return String(generation).padStart(8, "0")
}

function reconciliationPath(
  root: string,
  admissionGeneration: number,
  generation: number,
  kind: "attestation" | "result",
): string {
  return `${root}/${generationName(admissionGeneration)}/${String(generation).padStart(4, "0")}-${kind}.json`
}

async function listNames(
  projectRoot: string,
  path: string,
  pattern: RegExp,
  maximum: number,
  options: Readonly<{
    sharedScan?: ActivityScan | undefined
    testHooks?: BaselineActivityStoreTestHooks | undefined
    initialObservation?: ObservedProjectDirectory | undefined
    onDirectoryOpened?: (() => void | Promise<void>) | undefined
    retryOnPeerPublication?: boolean
  }> = {},
): Promise<readonly string[]> {
  const scan = options.sharedScan ?? {
    deadline: performance.now() + 30_000,
    entries: 0,
    maximum,
  }
  let firstIdentity: ObservedProjectDirectory["identity"] | undefined
  let pendingObservation = options.initialObservation
  // A dead writer's residue the shared scan looked past is no longer a pending publication.
  const residue = new Set<string>()
  try {
    while (true) {
      const resolved =
        pendingObservation ?? (await resolveOptionalProjectDirectoryWithIdentity(projectRoot, path))
      pendingObservation = undefined
      if (resolved === undefined) {
        if (firstIdentity !== undefined) throw activityHistoryInvalid()
        return Object.freeze([])
      }
      const { path: directory, identity: before } = resolved
      if (
        firstIdentity !== undefined &&
        (firstIdentity.dev !== before.dev || firstIdentity.ino !== before.ino)
      )
        throw activityHistoryInvalid()
      firstIdentity = before
      let pass: Readonly<{
        names: string[]
        publications: { entryName: string; targetName: string }[]
      }>
      try {
        pass = await readObservedProjectDirectory(resolved, path, async (directoryEntries) => {
          await options.onDirectoryOpened?.()
          const names: string[] = []
          const publications: { entryName: string; targetName: string }[] = []
          for await (const entry of directoryEntries) {
            consumeScan(scan)
            if (entry.isFile() && pattern.test(entry.name)) {
              names.push(entry.name)
              if (names.length > maximum) throw activityHistoryInvalid()
              continue
            }
            if (!entry.isFile()) throw activityHistoryInvalid()
            const publication = parsePrivateFilePublicationTemporary(entry.name)
            if (publication === undefined || !pattern.test(publication.targetName)) {
              throw activityHistoryInvalid()
            }
            if (residue.has(entry.name)) continue
            publications.push({
              entryName: entry.name,
              targetName: publication.targetName,
            })
          }
          return { names, publications }
        })
      } catch (cause) {
        if (
          options.retryOnPeerPublication === true &&
          cause instanceof ProjectError &&
          cause.code === "PATH_INVALID" &&
          cause.cause instanceof Error &&
          cause.cause.message === "DIRECTORY_CHANGED"
        ) {
          // A peer may publish during enumeration. The next pass must retain the
          // first directory identity; replacement or loss still fails closed.
          consumeScan(scan)
          continue
        }
        throw activityHistoryInvalid(cause)
      }

      if (pass.publications.length === 0) return Object.freeze(pass.names.sort())
      consumeScan(scan)
      const publication = pass.publications[0]
      if (publication === undefined) throw activityHistoryInvalid()
      try {
        // The pass has already rejected every store-invalid entry and released its handle.
        // This shared validator scans the directory and settles all recognized peer publications.
        await options.testHooks?.onPublicationTemporaryObserved?.(publication)
        assertScanDeadline(scan)
        for (const { temporaryName } of await assertNoOrphanPrivateFilePublication(
          join(directory, publication.targetName),
          publication.targetName,
        ))
          residue.add(temporaryName)
        assertScanDeadline(scan)
      } catch (cause) {
        throw activityHistoryInvalid(cause)
      }
    }
  } catch (cause) {
    if (isMissing(cause)) throw activityHistoryInvalid(cause)
    throw cause
  }
}

function reconciliationScan() {
  return {
    deadline: performance.now() + 30_000,
    entries: 0,
    maximum:
      BASELINE_ACTIVITY_LIMITS.maxAdmissionGenerations +
      BASELINE_ACTIVITY_LIMITS.maxReconciliationEntries * 2,
  }
}

function consumeScan(scan: ActivityScan) {
  scan.entries += 1
  if (scan.entries > scan.maximum) throw activityHistoryInvalid()
  assertScanDeadline(scan)
}

function assertScanDeadline(scan: ActivityScan) {
  if (performance.now() > scan.deadline) throw activityHistoryInvalid()
}

function activityHistoryInvalid(cause?: unknown) {
  if (cause instanceof Error && cause.message === "BASELINE_ACTIVITY_HISTORY_INVALID") return cause
  return cause === undefined
    ? new Error("BASELINE_ACTIVITY_HISTORY_INVALID")
    : new Error("BASELINE_ACTIVITY_HISTORY_INVALID", { cause })
}
