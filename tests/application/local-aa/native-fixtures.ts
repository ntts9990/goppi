import { createHash } from "node:crypto"
import { copyFile, readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { loadLocalIntegrityKey } from "../../../src/application/live-execution/integrity-key.js"
import { verifyNativeAaObservation } from "../../../src/application/local-aa/native-evidence.js"
import { LocalAaPairPlanAuthoringV2Schema } from "../../../src/application/local-aa/native-plan.js"
import { createAaServiceFixture } from "./service-fixtures.js"

let defaultExecutableDigest: Readonly<{ identity: string; digest: Promise<string> }> | undefined

async function digestDefaultExecutable(): Promise<string> {
  // process.execPath is stable within a worker; refresh if the toolchain replaces its file.
  const metadata = await stat(process.execPath, { bigint: true })
  const identity = [
    metadata.dev,
    metadata.ino,
    metadata.size,
    metadata.mtimeNs,
    metadata.ctimeNs,
  ].join(":")
  if (defaultExecutableDigest?.identity === identity) {
    return defaultExecutableDigest.digest
  }
  const digest = digestFile(process.execPath).catch((cause) => {
    if (defaultExecutableDigest?.digest === digest) defaultExecutableDigest = undefined
    throw cause
  })
  defaultExecutableDigest = { identity, digest }
  return digest
}

async function digestFile(path: string): Promise<string> {
  return `sha256:${createHash("sha256")
    .update(await readFile(path))
    .digest("hex")}`
}

export async function createNativeAaFixture(
  options: Readonly<{
    ownedExecutable?: boolean
    maxCostUsd?: number
    maxSteps?: number
    attemptTimeoutMs?: number
    splitSalt?: string
    generatedSplitSalt?: boolean
    exploreCases?: number
  }> = {},
) {
  const value = await createAaServiceFixture({
    ...(options.maxCostUsd === undefined ? {} : { maxCostUsd: options.maxCostUsd }),
    ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
    ...(options.attemptTimeoutMs === undefined
      ? {}
      : { attemptTimeoutMs: options.attemptTimeoutMs }),
    ...(options.splitSalt === undefined ? {} : { splitSalt: options.splitSalt }),
    ...(options.generatedSplitSalt ? { generatedSplitSalt: true } : {}),
    ...(options.exploreCases === undefined ? {} : { exploreCases: options.exploreCases }),
  })
  const executablePath = options.ownedExecutable
    ? join(value.root, "native-node")
    : process.execPath
  if (options.ownedExecutable) await copyFile(process.execPath, executablePath)
  const executable = {
    path: executablePath,
    content_digest: options.ownedExecutable
      ? await digestFile(executablePath)
      : await digestDefaultExecutable(),
  }
  const profile = `sha256:${"b".repeat(64)}`
  const plan = LocalAaPairPlanAuthoringV2Schema.parse({
    ...value.plan,
    schema: "goppi.local_aa_pair_plan_authoring.v2",
    backend: "native",
    runner: {
      profile: "deterministic_node_conformance",
      executable,
      profile_identity_digest: profile,
      ordinary_environment_names: [],
      credential_environment_names: [],
    },
    verifier: {
      executable,
      profile_identity_digest: profile,
      argv: value.plan.verifier.argv,
      protocol: "json_stdio_v2",
    },
    resources: {
      workload_timeout_ms: options.attemptTimeoutMs ?? 20000,
      termination_grace_ms: 100,
      stdout_bytes: 65536,
      stderr_bytes: 65536,
    },
  })
  return { ...value, plan, executablePath }
}

export async function readNativeAaObservations(root: string, alias: string) {
  const key = await loadLocalIntegrityKey(root, { create: false })
  const directory = join(root, ".goppi/aa-pairs", alias, "observations")
  return Promise.all(
    (await readdir(directory)).map(async (name) =>
      verifyNativeAaObservation(JSON.parse(await readFile(join(directory, name), "utf8")), key),
    ),
  )
}
