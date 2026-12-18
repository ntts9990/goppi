import { randomUUID } from "node:crypto"
import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import {
  ProjectArtifactTooLargeError,
  readObservedProjectDirectory,
  readProjectFile,
  resolveOptionalProjectDirectoryWithIdentity,
} from "../../project/artifacts.js"
import { printableJson } from "../../project/display-text.js"
import { ProjectError } from "../../project/errors.js"
import { writeImmutableProjectJson } from "../../project/immutable-artifacts.js"
import { isMissing } from "../../project/private-filesystem.js"
import {
  classifyDockerPidNamespace,
  type DockerOwner,
  dockerRecoveryAuthority,
  PROCESS_HOST,
  PROCESS_PID_NAMESPACE_IDENTITY,
} from "../../runtime/docker-store.js"

/**
 * The execution claim of a run alias: the one controller that may reserve, resume and run the
 * alias's units. A cycle takes it after its read-only refusals and releases it when its run is
 * sealed or has failed; a sealed run replays without it.
 *
 * Each generation is immutable. Generation g is claimed by publishing `g-claimed` without replacing
 * anything (link(2) fails on an existing name), and released by publishing `g-released`. Only the
 * newest generation is judged: it has ended when it is released, when this module saw its
 * controller end, or when no process holds its PID on its recorded host (`dockerRecoveryAuthority`).
 * The next claim is the newest generation plus one, so a generation it superseded never blocks the
 * alias again, numbers need not be contiguous, and two controllers that read one history compete
 * for one name. A holder whose process exists on this host is running; one recorded on another
 * host, or under this process's own ID by another process, cannot be observed, so it is not taken
 * over.
 *
 * Three facts this rests on: one host name is one PID namespace (as `private-filesystem.ts` assumes
 * for temporaries); a person removes `.goppi/run-claims/<alias>` only while no goppi process runs or
 * starts that alias, which every refusal that suggests it also keeps from publishing; and every
 * writer of the alias takes this claim (an earlier Goppi does not, and its units still meet the
 * attempt journal's owner check and `RUN_ALREADY_RESERVED`).
 */
export const LOCAL_RUN_CLAIM_GENERATIONS = 1_024
// Two records per generation stay below the 4,096 entries one private directory scan admits.
const CLAIM_DIRECTORY_MAX_ENTRIES = 3_072
const CLAIM_RECORD_MAX_BYTES = 64 * 1_024
// A peer publishing its claim or release while the directory is listed changes it; list again.
const CLAIM_LIST_PASSES = 32
// A peer's publication in the directory makes a read or a publication wait for it, and a disk slow
// enough to outlast one scan's budget says nothing about the records; such a pass runs again.
const CLAIM_SCAN_ATTEMPTS = 4
const CLAIM_RECORD_NAME = /^(\d{8})-(?:claimed|released)\.json$/

const GenerationSchema = z
  .number()
  .int()
  .min(0)
  .max(LOCAL_RUN_CLAIM_GENERATIONS - 1)
const ClaimSchema = z
  .object({
    schema: z.literal("goppi.local_run_claim.v1"),
    generation: GenerationSchema,
    owner: z
      .object({
        // pid_t is a signed 32-bit integer, and Node refuses to signal a larger number.
        pid: z.number().int().min(1).max(2_147_483_647),
        // HOST_NAME_MAX is at most 255 on every supported host.
        hostname: z.string().max(255),
        instance_id: z.string().min(1).max(128),
        // The PID namespace the PID is in (Linux `/proc/self/ns/pid`), as Docker owners record it:
        // a PID is judged only in the namespace that recorded it. Null off Linux or when unreadable.
        pid_namespace_identity: z.string().min(1).max(256).nullable(),
      })
      .strict(),
  })
  .strict()
type Claim = z.infer<typeof ClaimSchema>
const ReleaseSchema = z
  .object({
    schema: z.literal("goppi.local_run_claim_release.v1"),
    generation: GenerationSchema,
    owner_instance_id: z.string().min(1).max(128),
  })
  .strict()

export type LocalRunClaimErrorCode =
  | "LOCAL_EVALUATION_ALREADY_RUNNING"
  | "LOCAL_RUN_CLAIM_UNCONFIRMED"
  | "LOCAL_RUN_CLAIM_INVALID"
  | "LOCAL_RUN_CLAIM_EXHAUSTED"

/** A refusal before anything ran, with the remediation for this alias and its recorded holder. */
export class LocalRunClaimError extends Error {
  readonly code: LocalRunClaimErrorCode
  readonly context: Readonly<{ remediation: string }>

  constructor(code: LocalRunClaimErrorCode, remediation: string, options?: ErrorOptions) {
    super(code, options)
    this.name = "LocalRunClaimError"
    this.code = code
    this.context = { remediation }
  }
}

/**
 * Releasing never fails the command: a sealed run needs no claim, and a failed one keeps its own
 * error. A claim whose release could not be written is still known here to have ended, and other
 * processes see it held until this process claims the alias again or ends.
 */
export type LocalRunClaim = Readonly<{ release(): Promise<void> }>

/**
 * The claims this module instance published, by instance ID: `active` until released, `ended` when
 * its release could not be written. It only ever recognizes this instance's own claims, so a second
 * copy of the module or a worker thread, whose claims it does not know, is never taken over.
 */
const ownClaims = new Map<string, "active" | "ended">()

/** Refuses, writing nothing, while another controller holds the alias. */
export async function assertLocalRunUnclaimed(root: string, alias: string): Promise<void> {
  const runAlias = LocalAliasSchema.parse(alias)
  await retryingScans(() => newestEndedGeneration(root, runAlias))
}

/** Takes the alias's execution claim, or refuses as running, unconfirmed, invalid or spent. */
export async function claimLocalRun(root: string, alias: string): Promise<LocalRunClaim> {
  const runAlias = LocalAliasSchema.parse(alias)
  // A pass that finds the generation it tried taken by a peer leaves the newest generation at least
  // that one, so the next pass tries a later one and the generation bound ends the loop.
  for (;;) {
    const claim = await retryingScans(() => claimNextGeneration(root, runAlias))
    if (claim !== undefined) return claim
  }
}

/** One pass: the next generation's claim, or undefined when a peer published that name first. */
async function claimNextGeneration(
  root: string,
  alias: string,
): Promise<LocalRunClaim | undefined> {
  const generation = (await newestEndedGeneration(root, alias)) + 1
  if (generation >= LOCAL_RUN_CLAIM_GENERATIONS) throw exhausted(alias)
  const owner = {
    pid: process.pid,
    hostname: PROCESS_HOST,
    instance_id: randomUUID(),
    pid_namespace_identity: PROCESS_PID_NAMESPACE_IDENTITY,
  }
  const claim = releaseOf(root, alias, generation, owner.instance_id)
  // Known before it is visible, so a controller in this process that reads it judges it as ours.
  ownClaims.set(owner.instance_id, "active")
  let publication: "created" | "existing"
  try {
    publication = await writeImmutableProjectJson(root, claimPath(alias, generation), {
      schema: "goppi.local_run_claim.v1",
      generation,
      owner,
    } satisfies Claim)
  } catch (cause) {
    if (cause instanceof ProjectError && cause.code === "IMMUTABLE_CONFLICT") {
      ownClaims.delete(owner.instance_id)
      return undefined
    }
    // The record may already be published with no controller behind it, so it is let go now.
    await claim.release()
    throw cause
  }
  if (publication === "created") return claim
  ownClaims.delete(owner.instance_id)
  return undefined
}

function releaseOf(
  root: string,
  alias: string,
  generation: number,
  instanceId: string,
): LocalRunClaim {
  let releasing: Promise<void> | undefined
  return {
    release: () => {
      releasing ??= (async () => {
        try {
          // A claim directory someone removed is not recreated, and a generation that is no longer
          // this claim is not released for whoever holds it now.
          if ((await readClaim(root, alias, generation))?.owner.instance_id === instanceId)
            await writeImmutableProjectJson(
              root,
              releasePath(alias, generation),
              {
                schema: "goppi.local_run_claim_release.v1",
                generation,
                owner_instance_id: instanceId,
              },
              { parent: "require_existing" },
            )
          ownClaims.delete(instanceId)
        } catch {
          ownClaims.set(instanceId, "ended")
        }
      })()
      return releasing
    },
  }
}

async function retryingScans<T>(pass: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await pass()
    } catch (cause) {
      if (
        attempt < CLAIM_SCAN_ATTEMPTS &&
        cause instanceof ProjectError &&
        cause.code === "PUBLICATION_SCAN_BUDGET_EXHAUSTED"
      )
        continue
      throw cause
    }
  }
}

/** The newest generation once its controller has ended, or -1; refuses while it holds the alias. */
async function newestEndedGeneration(root: string, alias: string): Promise<number> {
  const newest = await newestGeneration(root, alias)
  if (newest >= 0) await assertGenerationEnded(root, alias, newest)
  return newest
}

/** The newest generation any record names, or -1 when the alias was never claimed. */
async function newestGeneration(root: string, alias: string): Promise<number> {
  const directory = claimDirectory(alias)
  for (let pass = 1; ; pass += 1) {
    const observed = await resolveOptionalProjectDirectoryWithIdentity(root, directory)
    if (observed === undefined) return -1
    try {
      return await readObservedProjectDirectory(observed, alias, async (entries) => {
        let newest = -1
        let count = 0
        for await (const entry of entries) {
          count += 1
          if (count > CLAIM_DIRECTORY_MAX_ENTRIES) throw invalid(alias)
          const match = CLAIM_RECORD_NAME.exec(entry.name)
          if (match?.[1] !== undefined) newest = Math.max(newest, Number(match[1]))
        }
        return newest
      })
    } catch (cause) {
      if (pass < CLAIM_LIST_PASSES && changedDuringListing(cause)) continue
      throw cause
    }
  }
}

function changedDuringListing(cause: unknown): boolean {
  return (
    cause instanceof ProjectError &&
    cause.code === "PATH_INVALID" &&
    cause.cause instanceof Error &&
    cause.cause.message === "DIRECTORY_CHANGED"
  )
}

/** Returns when the generation's controller has ended; refuses while it may hold the alias. */
async function assertGenerationEnded(root: string, alias: string, generation: number) {
  const claim = await readClaim(root, alias, generation)
  // The newest generation has a release record and no claim: the history was cut by hand.
  if (claim === undefined) throw invalid(alias)
  if (await isReleased(root, alias, claim)) return
  const own = ownClaims.get(claim.owner.instance_id)
  if (own === "ended") return
  if (own === "active") throw running(alias, claim.owner, "this_process")
  const namespace = claim.owner.pid_namespace_identity
  const authority = dockerRecoveryAuthority(claim.owner, true, PROCESS_HOST, namespace)
  if (authority.kind === "authorized") return
  if (authority.reason === "other_host") throw unconfirmed(alias, claim.owner, "other_host")
  // On Linux a PID is judged only in the namespace that recorded it, as for a Docker owner.
  if (classifyDockerPidNamespace(namespace, PROCESS_PID_NAMESPACE_IDENTITY) === "unconfirmed")
    throw unconfirmed(
      alias,
      claim.owner,
      namespace === null || PROCESS_PID_NAMESPACE_IDENTITY === null
        ? "unknown_namespace"
        : "other_namespace",
    )
  // A process with this process's own ID holds it, and this process did not take it.
  if (claim.owner.pid === process.pid) throw unconfirmed(alias, claim.owner, "same_id")
  throw running(alias, claim.owner, "other_process")
}

async function readClaim(
  root: string,
  alias: string,
  generation: number,
): Promise<Claim | undefined> {
  const value = await readRecord(root, alias, claimPath(alias, generation))
  if (value === undefined) return undefined
  const claim = ClaimSchema.safeParse(value)
  if (!claim.success || claim.data.generation !== generation) throw invalid(alias)
  return claim.data
}

async function isReleased(root: string, alias: string, claim: Claim): Promise<boolean> {
  const value = await readRecord(root, alias, releasePath(alias, claim.generation))
  if (value === undefined) return false
  const release = ReleaseSchema.safeParse(value)
  if (
    !release.success ||
    release.data.generation !== claim.generation ||
    release.data.owner_instance_id !== claim.owner.instance_id
  )
    throw invalid(alias)
  return true
}

/**
 * A record's value, or undefined when it is absent. A path or scan failure keeps its own code: it
 * says nothing about whether goppi wrote the record, and a peer's publication in progress can cause
 * one. Only bytes that are not a canonical claim record make the claim invalid.
 */
async function readRecord(root: string, alias: string, path: string): Promise<unknown> {
  let text: string
  try {
    text = await readProjectFile(root, path, { maxBytes: CLAIM_RECORD_MAX_BYTES })
  } catch (cause) {
    if (isMissing(cause)) return undefined
    if (cause instanceof ProjectArtifactTooLargeError) throw invalid(alias, cause)
    throw cause
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (cause) {
    throw invalid(alias, cause)
  }
  if (text !== `${canonicalJson(value)}\n`) throw invalid(alias)
  return value
}

function claimDirectory(alias: string): string {
  return `.goppi/run-claims/${alias}`
}
function claimPath(alias: string, generation: number): string {
  return `${claimDirectory(alias)}/${String(generation).padStart(8, "0")}-claimed.json`
}
function releasePath(alias: string, generation: number): string {
  return `${claimDirectory(alias)}/${String(generation).padStart(8, "0")}-released.json`
}

/**
 * The one way to clear a claim by hand, with the condition every refusal states: a removal while a
 * goppi process runs or is starting the alias lets a second controller run beside it.
 */
function removal(alias: string): string {
  return `remove ${claimDirectory(alias)} while no goppi process runs or is starting the alias, and run the same command again`
}

function running(
  alias: string,
  owner: DockerOwner,
  holder: "this_process" | "other_process",
): LocalRunClaimError {
  const pid = owner.pid
  const next = `then run the same command again, which replays a finished run and continues an unfinished one. Until it reserves the run, goppi run show --run ${alias} reports the alias missing; do not start the plan under a new alias, which would run and charge the evaluation again.`
  return new LocalRunClaimError(
    "LOCAL_EVALUATION_ALREADY_RUNNING",
    holder === "this_process"
      ? `Another evaluation in this process (process ${pid}) is running run alias ${alias}, so this command started nothing. Wait for it to end, ${next}`
      : `Another goppi process on this host (process ${pid}) is running run alias ${alias}, so this command started nothing. Wait for it to end, ${next} If process ${pid} is not a goppi command (ps -p ${pid} -o command= shows it), ${removal(alias)}.`,
  )
}

function unconfirmed(
  alias: string,
  owner: DockerOwner,
  holder: "other_host" | "same_id" | "other_namespace" | "unknown_namespace",
): LocalRunClaimError {
  const pid = owner.pid
  if (holder === "other_namespace")
    return new LocalRunClaimError(
      "LOCAL_RUN_CLAIM_UNCONFIRMED",
      `Run alias ${alias} is held by goppi process ${pid} in another process namespace on this host, such as another container, so this process cannot tell whether it still runs and started nothing. Run the same command where that process ran: it continues the run once that process has ended. If you have confirmed that no goppi process there runs the alias, ${removal(alias)}.`,
    )
  // Waiting never clears this one: without both namespaces no later process can judge the holder.
  if (holder === "unknown_namespace")
    return new LocalRunClaimError(
      "LOCAL_RUN_CLAIM_UNCONFIRMED",
      `Run alias ${alias} is held by goppi process ${pid}, but its claim or this process has no readable process namespace (/proc/self/ns/pid), so no goppi process can tell whether the holder still runs, and this command started nothing. Waiting does not clear it. Once you have confirmed that no goppi process on this host or in its containers runs the alias, ${removal(alias)}.`,
    )
  if (holder === "same_id")
    return new LocalRunClaimError(
      "LOCAL_RUN_CLAIM_UNCONFIRMED",
      `Run alias ${alias} is held under process ${pid}, the ID this process has now, but not by this process, so this command started nothing. An earlier goppi process with the same ID left it, as a restarted container whose goppi always runs as process ${pid} does, or another goppi instance in this process holds it. If no other goppi command in this process runs the alias, ${removal(alias)}.`,
    )
  const host = printableJson(owner.hostname)
  return new LocalRunClaimError(
    "LOCAL_RUN_CLAIM_UNCONFIRMED",
    `Run alias ${alias} is held by goppi process ${pid} on host ${host}, and this host cannot tell whether that process still runs, so this command started nothing. Run the same command on that host: it continues the run there once that process has ended. If ${host} is this computer under an earlier name and process ${pid} no longer runs here (ps -p ${pid} -o command= shows nothing), or you have confirmed that no goppi process on that host runs the alias, ${removal(alias)}.`,
  )
}

function invalid(alias: string, cause?: unknown): LocalRunClaimError {
  return new LocalRunClaimError(
    "LOCAL_RUN_CLAIM_INVALID",
    `The execution claim of run alias ${alias} in ${claimDirectory(alias)} cannot be read as one goppi wrote, so this command started nothing. Keep it for inspection; to start the claim over, ${removal(alias)}.`,
    cause === undefined ? undefined : { cause },
  )
}

function exhausted(alias: string): LocalRunClaimError {
  return new LocalRunClaimError(
    "LOCAL_RUN_CLAIM_EXHAUSTED",
    `Run alias ${alias} has been started ${LOCAL_RUN_CLAIM_GENERATIONS} times without finishing, the most its execution claim in ${claimDirectory(alias)} records, so this command started nothing. Inspect the run with goppi run show --run ${alias} --human before starting it again; to start the claim over, ${removal(alias)}.`,
  )
}
