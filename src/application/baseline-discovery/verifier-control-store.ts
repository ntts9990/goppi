import { lstat } from "node:fs/promises"
import { join } from "node:path"

import { LocalAliasSchema } from "../../contracts/local-alias.js"
import type { ReadProjectByteBudget } from "../../project/artifacts.js"
import {
  readObservedProjectDirectory,
  resolveOptionalProjectDirectoryWithIdentity,
} from "../../project/artifacts.js"
import { ProjectError } from "../../project/errors.js"
import { isMissing, type PrivateEntryIdentity } from "../../project/private-filesystem.js"
import { readAuthenticatedArtifact, writeAuthenticatedArtifact } from "./authenticated-artifacts.js"
import {
  BASELINE_VERIFIER_CONTROL_LIMITS,
  type BaselineVerifierControlIntent,
  BaselineVerifierControlIntentSchema,
  type BaselineVerifierControlSummary,
  BaselineVerifierControlSummarySchema,
  verifyBaselineVerifierControlIntent,
  verifyBaselineVerifierControlSummary,
} from "./verifier-control-contracts.js"

export function createBaselineVerifierControlStore(input: {
  projectRoot: string
  alias: string
  key: Uint8Array
  budget: ReadProjectByteBudget
  historyTestHooks?: Readonly<{
    afterSuiteSnapshot?: (observation: {
      readonly suiteId: string
      readonly files: readonly ("intent.json" | "summary.json")[]
    }) => void | Promise<void>
  }>
}) {
  const root = `.goppi/baseline-discoveries/${input.alias}/verifier-controls`
  const paths = (suiteId: string) => ({
    intent: `${root}/${suiteId}/intent.json`,
    summary: `${root}/${suiteId}/summary.json`,
  })
  return Object.freeze({
    root,
    listSuiteIds: async () =>
      Object.freeze(
        (await listSuiteSnapshots(input.projectRoot, root)).suites.map(({ suiteId }) => suiteId),
      ),
    readHistory: () =>
      readHistory(
        input.projectRoot,
        input.alias,
        root,
        input.key,
        input.budget,
        input.historyTestHooks,
      ),
    readIntent: (suiteId: string) => {
      const path = paths(suiteId).intent
      return readAuthenticatedArtifact(
        input.projectRoot,
        path,
        BaselineVerifierControlIntentSchema,
        verifyBaselineVerifierControlIntent,
        input.key,
        { maxBytes: BASELINE_VERIFIER_CONTROL_LIMITS.maxArtifactBytes, budget: input.budget },
      )
    },
    writeIntent: (value: BaselineVerifierControlIntent) =>
      writeAuthenticatedArtifact(
        input.projectRoot,
        paths(value.suite_id).intent,
        BaselineVerifierControlIntentSchema,
        verifyBaselineVerifierControlIntent,
        input.key,
        BASELINE_VERIFIER_CONTROL_LIMITS.maxArtifactBytes,
        value,
        input.budget,
      ),
    readSummary: (suiteId: string) =>
      readAuthenticatedArtifact(
        input.projectRoot,
        paths(suiteId).summary,
        BaselineVerifierControlSummarySchema,
        verifyBaselineVerifierControlSummary,
        input.key,
        { maxBytes: BASELINE_VERIFIER_CONTROL_LIMITS.maxArtifactBytes, budget: input.budget },
      ),
    writeSummary: (value: BaselineVerifierControlSummary) =>
      writeAuthenticatedArtifact(
        input.projectRoot,
        paths(value.suite_id).summary,
        BaselineVerifierControlSummarySchema,
        verifyBaselineVerifierControlSummary,
        input.key,
        BASELINE_VERIFIER_CONTROL_LIMITS.maxArtifactBytes,
        value,
        input.budget,
      ),
  })
}

type BaselineVerifierControlHistoryWitness = Readonly<{
  preparation_digest: string
  input_binding_digest?: string
}>

type SuiteSnapshot = Readonly<{
  suiteId: string
  identity: PrivateEntryIdentity
  files: readonly Readonly<{
    name: "intent.json" | "summary.json"
    identity: PrivateEntryIdentity
  }>[]
}>

async function listSuiteSnapshots(
  projectRoot: string,
  root: string,
): Promise<
  Readonly<{
    rootIdentity: PrivateEntryIdentity | undefined
    suites: readonly SuiteSnapshot[]
  }>
> {
  try {
    const resolved = await resolveOptionalProjectDirectoryWithIdentity(projectRoot, root)
    if (resolved === undefined)
      return Object.freeze({ rootIdentity: undefined, suites: Object.freeze([]) })
    const started = performance.now()
    const suites = await readObservedProjectDirectory(resolved, root, async (rootEntries) => {
      const names: Array<{ suiteId: string; identity: PrivateEntryIdentity }> = []
      for await (const entry of rootEntries) {
        if (!entry.isDirectory() || !LocalAliasSchema.safeParse(entry.name).success)
          throw verifierControlHistoryInvalid()
        const suitePath = `${root}/${entry.name}`
        const suite = await resolveOptionalProjectDirectoryWithIdentity(projectRoot, suitePath)
        if (suite === undefined) throw verifierControlHistoryInvalid()
        names.push({ suiteId: entry.name, identity: suite.identity })
        if (
          names.length > BASELINE_VERIFIER_CONTROL_LIMITS.maxSuites ||
          performance.now() - started > BASELINE_VERIFIER_CONTROL_LIMITS.maxScanMilliseconds
        )
          throw verifierControlHistoryInvalid()
      }

      let totalEntries = 0
      const snapshots: SuiteSnapshot[] = []
      for (const { suiteId, identity } of names) {
        const suitePath = `${root}/${suiteId}`
        const suiteResolved = await resolveOptionalProjectDirectoryWithIdentity(
          projectRoot,
          suitePath,
        )
        if (
          suiteResolved === undefined ||
          suiteResolved.identity.dev !== identity.dev ||
          suiteResolved.identity.ino !== identity.ino
        )
          throw verifierControlHistoryInvalid()
        const files = await readObservedProjectDirectory(
          suiteResolved,
          suitePath,
          async (suiteEntries) => {
            const observed: Array<{
              name: "intent.json" | "summary.json"
              identity: PrivateEntryIdentity
            }> = []
            for await (const entry of suiteEntries) {
              totalEntries += 1
              if (
                !entry.isFile() ||
                (entry.name !== "intent.json" && entry.name !== "summary.json") ||
                totalEntries > BASELINE_VERIFIER_CONTROL_LIMITS.maxControlStoreEntries ||
                performance.now() - started > BASELINE_VERIFIER_CONTROL_LIMITS.maxScanMilliseconds
              )
                throw verifierControlHistoryInvalid()
              const file = await lstat(join(projectRoot, suitePath, entry.name), {
                bigint: true,
              })
              if (!file.isFile()) throw verifierControlHistoryInvalid()
              observed.push({
                name: entry.name,
                identity: { dev: file.dev, ino: file.ino },
              })
            }
            return Object.freeze(
              observed.sort((left, right) => left.name.localeCompare(right.name)),
            )
          },
        )
        snapshots.push(Object.freeze({ suiteId, identity, files }))
      }
      return Object.freeze(
        snapshots.sort((left, right) => left.suiteId.localeCompare(right.suiteId)),
      )
    })
    return Object.freeze({ rootIdentity: resolved.identity, suites })
  } catch (cause) {
    throwVerifierControlHistoryRace(cause)
  }
}

async function readHistory(
  projectRoot: string,
  alias: string,
  root: string,
  key: Uint8Array,
  budget: ReadProjectByteBudget,
  testHooks?: Readonly<{
    afterSuiteSnapshot?: (observation: {
      readonly suiteId: string
      readonly files: readonly ("intent.json" | "summary.json")[]
    }) => void | Promise<void>
  }>,
): Promise<readonly BaselineVerifierControlHistoryWitness[]> {
  const snapshot = await listSuiteSnapshots(projectRoot, root)
  if (snapshot.suites.length === 0) return Object.freeze([])
  const witnesses: BaselineVerifierControlHistoryWitness[] = []
  for (const suite of snapshot.suites) {
    if (suite.files.length === 0) continue
    await testHooks?.afterSuiteSnapshot?.({
      suiteId: suite.suiteId,
      files: suite.files.map(({ name }) => name),
    })
    await assertObservedDirectory(projectRoot, root, snapshot.rootIdentity)
    const suitePath = `${root}/${suite.suiteId}`
    await assertObservedDirectory(projectRoot, suitePath, suite.identity)
    let intent: BaselineVerifierControlIntent | undefined
    let summary: BaselineVerifierControlSummary | undefined
    if (suite.files.some(({ name }) => name === "intent.json")) {
      await assertObservedFile(projectRoot, `${suitePath}/intent.json`, suite.files, "intent.json")
      intent = await readAuthenticatedArtifact(
        projectRoot,
        `${suitePath}/intent.json`,
        BaselineVerifierControlIntentSchema,
        verifyBaselineVerifierControlIntent,
        key,
        { maxBytes: BASELINE_VERIFIER_CONTROL_LIMITS.maxArtifactBytes, budget },
      )
      if (intent === undefined) throw verifierControlHistoryInvalid()
      if (intent.alias !== alias || intent.suite_id !== suite.suiteId)
        throw verifierControlHistoryInvalid()
      await assertObservedFile(projectRoot, `${suitePath}/intent.json`, suite.files, "intent.json")
    }
    if (suite.files.some(({ name }) => name === "summary.json")) {
      await assertObservedFile(
        projectRoot,
        `${suitePath}/summary.json`,
        suite.files,
        "summary.json",
      )
      summary = await readAuthenticatedArtifact(
        projectRoot,
        `${suitePath}/summary.json`,
        BaselineVerifierControlSummarySchema,
        verifyBaselineVerifierControlSummary,
        key,
        { maxBytes: BASELINE_VERIFIER_CONTROL_LIMITS.maxArtifactBytes, budget },
      )
      if (summary === undefined) throw verifierControlHistoryInvalid()
      if (summary.alias !== alias || summary.suite_id !== suite.suiteId)
        throw verifierControlHistoryInvalid()
      await assertObservedFile(
        projectRoot,
        `${suitePath}/summary.json`,
        suite.files,
        "summary.json",
      )
    }
    if (summary !== undefined && intent === undefined) throw verifierControlHistoryInvalid()
    if (intent !== undefined && summary !== undefined) {
      if (
        summary.preparation_digest !== intent.preparation_digest ||
        summary.spec_digest !== intent.spec_digest ||
        summary.intent_digest !== intent.content_digest
      )
        throw verifierControlHistoryInvalid()
    }
    await assertObservedDirectory(projectRoot, root, snapshot.rootIdentity)
    await assertObservedDirectory(projectRoot, suitePath, suite.identity)
    if (intent !== undefined) {
      witnesses.push({
        preparation_digest: intent.preparation_digest,
        input_binding_digest: intent.input_binding_digest,
      })
    } else if (summary !== undefined) {
      witnesses.push({ preparation_digest: summary.preparation_digest })
    }
  }
  return Object.freeze(witnesses)
}

async function assertObservedFile(
  projectRoot: string,
  path: string,
  files: SuiteSnapshot["files"],
  name: "intent.json" | "summary.json",
): Promise<void> {
  const expected = files.find((file) => file.name === name)
  if (expected === undefined) throw verifierControlHistoryInvalid()
  try {
    const current = await lstat(join(projectRoot, path), { bigint: true })
    if (
      !current.isFile() ||
      current.dev !== expected.identity.dev ||
      current.ino !== expected.identity.ino
    )
      throw verifierControlHistoryInvalid()
  } catch (cause) {
    throwVerifierControlHistoryRace(cause)
  }
}

async function assertObservedDirectory(
  projectRoot: string,
  directoryPath: string,
  expected: PrivateEntryIdentity | undefined,
): Promise<void> {
  if (expected === undefined) throw verifierControlHistoryInvalid()
  const resolved = await resolveOptionalProjectDirectoryWithIdentity(projectRoot, directoryPath)
  if (
    resolved === undefined ||
    resolved.identity.dev !== expected.dev ||
    resolved.identity.ino !== expected.ino
  )
    throw verifierControlHistoryInvalid()
}

function verifierControlHistoryInvalid(cause?: unknown): Error {
  return new Error("BASELINE_VERIFIER_CONTROL_HISTORY_INVALID", { cause })
}

function throwVerifierControlHistoryRace(cause: unknown): never {
  if (isMissing(cause) || (cause instanceof ProjectError && cause.code === "PATH_INVALID"))
    throw verifierControlHistoryInvalid(cause)
  throw cause
}
