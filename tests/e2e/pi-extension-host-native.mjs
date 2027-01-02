import assert from "node:assert/strict"
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { isSupportedNodeVersion, supportedNodeText } from "../../scripts/supported-node.mjs"
import {
  copyHostDriver,
  installPackedPiConsumer,
  installUserPi,
  preparePolicyProject,
} from "./pi-host-fixture.mjs"

assert.ok(isSupportedNodeVersion(process.version), `requires ${supportedNodeText}`)
const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url))
const root = await mkdtemp(join(tmpdir(), "goppi-native-pi-host-"))
const hosts = new Set()
let guard
try {
  const consumer = await installPackedPiConsumer(repositoryRoot, root)
  const { piPackageRoot } = await installUserPi(repositoryRoot, consumer.consumerRoot)
  await copyHostDriver(repositoryRoot, consumer.consumerRoot)
  const sdk = await import(pathToFileURL(join(consumer.consumerRoot, "pi-host-sdk.mjs")).href)
  guard = sdk.guardModelRuntimeAuth()
  const createHost = async (project, name) => {
    const agentDir = join(root, name)
    await mkdir(agentDir)
    const host = await sdk.createPiHost({
      cwd: project,
      agentDir,
      extensionPath: consumer.extensionPath,
    })
    hosts.add(host)
    return host
  }
  const piVersion = JSON.parse(await readFile(join(piPackageRoot, "package.json"), "utf8")).version
  assert.equal(piVersion, "1.8.0")
  // Given a packed native project and the actual selected Pi 1.8.0 extension host.
  const project = join(root, "evaluate")
  const fixture = await preparePolicyProject({
    goppiBin: consumer.goppiBin,
    projectRoot: project,
    backend: "native",
    holdoutReceipt: true,
  })
  let host = await createHost(project, "agent-one")
  // When the public slash command evaluates and queries its durable evidence.
  const evaluated = sdk.resultMessage(
    await host.prompt(
      `/goppi-evaluate --plan ${fixture.plan} --for-self-improvement-gate --run native-pi`,
    ),
  )
  assert.equal(evaluated.status, "success")
  const report = sdk.resultMessage(await host.prompt("/goppi-report --run native-pi"))
  assert.equal(report.status, "success")
  assert.equal(report.data.accounting.missing, 0)
  const runs = sdk.resultMessage(await host.prompt("/goppi-runs list"))
  assert.equal(runs.status, "success")
  await host.close()
  hosts.delete(host)
  // Then a fresh host replays the same identity without provider or auth calls.
  host = await createHost(project, "agent-two")
  const replay = sdk.resultMessage(
    await host.prompt(
      `/goppi-evaluate --plan ${fixture.planDigest} --for-self-improvement-gate --run native-pi`,
    ),
  )
  assert.equal(replay.status, "success")
  assert.equal(replay.data.run_id, evaluated.data.run_id)
  const cancellationProject = join(root, "cancel")
  const witness = join(root, "owned.json")
  const cancelFixture = await preparePolicyProject({
    goppiBin: consumer.goppiBin,
    projectRoot: cancellationProject,
    backend: "native",
    controlled: true,
    witnessPath: witness,
  })
  const cancelHost = await createHost(cancellationProject, "agent-cancel")
  const evaluating = cancelHost.prompt(
    `/goppi-evaluate --plan ${cancelFixture.plan} --for-self-improvement-gate --run cancelled`,
  )
  const owned = await sdk.waitFor(async () => {
    try {
      return JSON.parse(await readFile(witness, "utf8"))
    } catch (error) {
      if (error.code === "ENOENT") return undefined
      throw error
    }
  }, "native parent and descendant witness")
  process.kill(owned.pid, 0)
  process.kill(owned.descendant, 0)
  await cancelHost.prompt("/goppi-cancel --run cancelled")
  const cancelled = sdk.resultMessage(await evaluating)
  assert.equal(cancelled.status, "refused")
  await sdk.waitFor(() => !alive(owned.pid) && !alive(owned.descendant), "native owned tree exits")
  await cancelHost.close()
  hosts.delete(cancelHost)
  const fresh = await createHost(cancellationProject, "agent-recover")
  const recovered = sdk.resultMessage(
    await fresh.prompt(
      `/goppi-evaluate --plan ${cancelFixture.planDigest} --for-self-improvement-gate --run cancelled`,
    ),
  )
  assert.equal(recovered.status, "success")
  const shutdownProject = join(root, "shutdown")
  const shutdownWitness = join(root, "shutdown-owned.json")
  const shutdownFixture = await preparePolicyProject({
    goppiBin: consumer.goppiBin,
    projectRoot: shutdownProject,
    backend: "native",
    controlled: true,
    witnessPath: shutdownWitness,
  })
  const shutdownHost = await createHost(shutdownProject, "agent-shutdown")
  const shuttingEvaluation = shutdownHost.session.prompt(
    `/goppi-evaluate --plan ${shutdownFixture.plan} --for-self-improvement-gate --run shutdown`,
  )
  const shutdownOwned = await sdk.waitFor(async () => {
    try {
      return JSON.parse(await readFile(shutdownWitness, "utf8"))
    } catch (cause) {
      if (cause.code === "ENOENT") return undefined
      throw cause
    }
  }, "shutdown owned process witness")
  await shutdownHost.session.reload()
  await shuttingEvaluation
  await sdk.waitFor(
    () => !alive(shutdownOwned.pid) && !alive(shutdownOwned.descendant),
    "shutdown owns process cleanup",
  )
  const shutdownAttempts = await readdir(join(shutdownProject, ".goppi/native-attempts"))
  assert.equal(shutdownAttempts.length, 1, "shutdown prevents every later attempt")
  const shutdownAttempt = join(shutdownProject, ".goppi/native-attempts", shutdownAttempts[0])
  const shutdownReceipt = JSON.parse(await readFile(join(shutdownAttempt, "receipt.json"), "utf8"))
  assert.equal(shutdownReceipt.schema, "goppi.native_authenticated_state.v1")
  assert.equal(shutdownReceipt.payload.termination_reason, "aborted")
  await readFile(join(shutdownAttempt, "cleanup.json"))
  assert.deepEqual(shutdownHost.errors, [])
  guard.assertNoCalls()
  console.log(
    JSON.stringify({
      schema: "goppi.native_pi_host_acceptance.v1",
      status: "passed",
      package_sha256: consumer.packageSha256,
      pi_version: piVersion,
      backend: "native",
      guarded_model_runtime_calls: 0,
      evaluate: true,
      report: true,
      runs: true,
      cancel: true,
      recovery: true,
      shutdown: true,
    }),
  )
} finally {
  for (const host of hosts) await host.close()
  guard?.restore()
  guard?.assertNoCalls()
  await rm(root, { recursive: true, force: true })
}
function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === "ESRCH") return false
    throw error
  }
}
