import { lstatSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as pause } from "node:timers/promises"

import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import {
  OPENAI_COMPATIBLE_PROVIDER,
  ProviderCredentialEnvNameSchema,
} from "../../contracts/pi-provider.js"
import {
  TASK_WORLD_PI_EXPECTED_VERSION,
  TASK_WORLD_PI_EXPECTED_VERSION_OUTPUT,
  type TaskWorldExecutionPolicy,
  type TaskWorldExecutionReadiness,
  type TaskWorldExecutionRefusal,
  TaskWorldImageRepoDigestSchema,
  verifyTaskWorldExecutionReadiness,
} from "../../contracts/task-world-execution.js"
import { TaskWorldTaskIdSchema } from "../../contracts/task-world-task.js"
import { isMissing } from "../../project/private-filesystem.js"
import { CapturedStream } from "../../runtime/captured-stream.js"
import { resolveDockerExecutable } from "../../runtime/docker-cli.js"
import {
  type DockerProcessReceipt,
  type DockerProcessRequestV1,
  type LocalDockerExecutor,
  validateTaskWorldPiDockerRequestV5,
} from "../../runtime/docker-contracts.js"
import { createLocalDockerExecutor } from "../../runtime/docker-executor.js"
import {
  type DockerExactImageResult,
  inspectExactDockerImage,
} from "../../runtime/docker-image-identity.js"
import { isTaskWorldPiLiveCredential } from "../../runtime/docker-pi-live-contracts.js"
import {
  type DockerUserNamespace,
  readDockerUserNamespace,
} from "../../runtime/docker-user-namespace.js"
import {
  isTaskWorldPiFixture,
  type TaskWorldPiFixtureStep,
} from "../../runtime/task-world-pi-gateway-source.js"
import { openTaskWorldTaskStore } from "../../runtime/task-world-task-store.js"
import {
  LocalCredentialError,
  normalizeLocalProviderCredential,
  resolveLocalProviderCredential,
} from "../live-execution/credentials.js"
import { canonicalTaskWorldAttemptRoot } from "./calibration-materialize.js"
import {
  checkTaskWorldExecutionClaim,
  taskWorldCandidateIdentitySupported,
} from "./execution-policy.js"
import {
  TASK_WORLD_PI_DOCKER_CLI_TIMEOUT_MS,
  taskWorldPiRequestForPolicy,
} from "./execution-request.js"

const ProviderSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("fixture"),
      steps: z.custom<readonly TaskWorldPiFixtureStep[]>(isTaskWorldPiFixture),
    })
    .strict(),
  z
    .object({
      kind: z.literal(OPENAI_COMPATIBLE_PROVIDER),
      credential_env: ProviderCredentialEnvNameSchema,
    })
    .strict(),
])

/** One attempt request. The grant is checked by the claim decision, so a bad one is a refusal. */
export const TaskWorldPiAttemptRequestSchema = z
  .object({
    project_root: z.string().min(1),
    task_id: TaskWorldTaskIdSchema,
    workspace_root: z.string().min(1),
    grant: z.unknown(),
    provider: ProviderSchema,
    docker_executable: z.string().min(1).max(4_096).default("docker"),
  })
  .strict()
export type TaskWorldPiAttemptRequest = z.infer<typeof TaskWorldPiAttemptRequestSchema>

export type TaskWorldExecutionDependencies = Readonly<{
  /** Private credential port, called only for a real provider profile; its value is discarded. */
  resolveCredential?: (projectRoot: string, credentialEnvName: string) => Promise<unknown>
}>

/** Inconclusive probe records (killed, timed out, transport failure) allow this many tries. */
const PROBE_GENERATIONS = 3
const PROBE_LIMITS = Object.freeze({
  workload_timeout_ms: 30_000,
  docker_cli_timeout_ms: TASK_WORLD_PI_DOCKER_CLI_TIMEOUT_MS,
  output_bytes: 4_096,
  memory_bytes: 256 * 1024 * 1024,
  cpu_count: 1,
  pids: 64,
  tmpfs_bytes: 16 * 1024 * 1024,
})
/**
 * How long a check waits, polling at this interval, for the same probe another live process on
 * this host is making: a fixed 150 seconds, near that probe's 30-second workload and the Docker CLI
 * calls around it. Past it the check answers as it did before waiting.
 */
const PROBE_WAIT_MS = PROBE_LIMITS.workload_timeout_ms + 2 * PROBE_LIMITS.docker_cli_timeout_ms
const PROBE_POLL_MS = 250
const EXPECTED_STDOUT_DIGEST = CapturedStream.ofExactText(
  TASK_WORLD_PI_EXPECTED_VERSION_OUTPUT,
)?.digest("stdout")
const PLACEHOLDER_CLAIM = `sha256:${"0".repeat(64)}`

type PiVersionRefusal =
  | "pi_version_mismatch"
  | "pi_version_unobserved"
  | "pi_version_probe_exhausted"
  | "pi_version_unavailable"

/**
 * Checks everything an attempt needs before its grant is claimed: the stored policy and claim
 * decision (the same pure function the claim uses), current task readiness, the private attempt
 * root, exact images, the observed `pi --version`, and provider credential readiness. It never
 * writes a grant or claim; only the `pv-` version probe leaves a reusable Docker record.
 */
export async function inspectTaskWorldExecutionReadiness(
  input: unknown,
  dependencies: TaskWorldExecutionDependencies = {},
): Promise<TaskWorldExecutionReadiness> {
  const request = TaskWorldPiAttemptRequestSchema.parse(input)
  return inspectTaskWorldExecutionReadinessWith(
    request,
    resolveDockerExecutable(request.docker_executable),
    dependencies,
  )
}

/**
 * The preclaim check with an already resolved Docker executable, so a run inspects images, probes
 * the version and executes the attempt through the same path. `null`: no executable resolved.
 */
export async function inspectTaskWorldExecutionReadinessWith(
  request: TaskWorldPiAttemptRequest,
  dockerExecutable: string | null,
  dependencies: TaskWorldExecutionDependencies,
): Promise<TaskWorldExecutionReadiness> {
  const refusals: TaskWorldExecutionRefusal[] = []
  let claim: Awaited<ReturnType<typeof checkTaskWorldExecutionClaim>> | null = null
  try {
    claim = await checkTaskWorldExecutionClaim(request.project_root, request.task_id, request.grant)
  } catch {
    refusals.push("execution_evidence_invalid")
  }
  const policy = claim?.stored.policy ?? null
  if (claim?.refusal) refusals.push(claim.refusal)
  const grantRefused = claim?.refusal?.startsWith("grant_") === true

  // A private credential is read only once the policy and grant decisions have passed.
  const credential =
    request.provider.kind === "fixture"
      ? ("not_required" as const)
      : claim === null || claim.refusal !== null
        ? ("not_checked" as const)
        : await taskWorldCredentialReadiness(
            request.project_root,
            request.provider.credential_env,
            dependencies.resolveCredential ??
              ((projectRoot, credentialEnvName) =>
                resolveLocalProviderCredential({
                  projectRoot,
                  credentialEnvName,
                  environment: process.env,
                })),
          )
  if (credential === "missing") refusals.push("credential_missing")
  if (credential === "invalid") refusals.push("credential_invalid")
  if (request.provider.kind !== "fixture") refusals.push("provider_profile_not_enabled")

  // The daemon's user namespace decides which container user owns the attempt copy.
  const namespace =
    policy === null || dockerExecutable === null
      ? null
      : await readTaskWorldDockerUserNamespace(dockerExecutable)
  if (policy !== null && dockerExecutable !== null && namespace === null)
    refusals.push("docker_unavailable")
  const inputs =
    policy === null
      ? null
      : await attemptInputRefusals(
          request,
          policy,
          claim?.stored.claim !== null,
          namespace ?? "host",
        )
  if (inputs !== null) refusals.push(...inputs)

  const notChecked = { state: "not_checked", image_id: null } as const
  let piImage: TaskWorldExecutionReadiness["checks"]["pi_image"] = notChecked
  let gatewayImage: TaskWorldExecutionReadiness["checks"]["gateway_image"] = notChecked
  let piVersion: TaskWorldExecutionReadiness["checks"]["pi_version"] = {
    state: "not_checked",
    expected: TASK_WORLD_PI_EXPECTED_VERSION,
    observed: null,
    probe_attempt_id: null,
    probe_record: "none",
  }
  if (policy !== null && dockerExecutable === null) refusals.push("docker_unavailable")
  if (policy !== null && dockerExecutable !== null) {
    const images = await inspectTaskWorldPiImages(dockerExecutable, policy)
    piImage = images.pi_image
    gatewayImage = images.gateway_image
    refusals.push(...images.refusals)
    // The probe starts a container, so it runs only for an otherwise admissible attempt.
    if (refusals.length === 0 && images.pi_image_id !== null) {
      const probed = await probeTaskWorldPiVersion(
        request.project_root,
        dockerExecutable,
        policy,
        images.pi_image_id,
      )
      piVersion = probed.check
      if (probed.refusal !== null) refusals.push(probed.refusal)
    }
  }

  const unique = [...new Set(refusals)]
  return verifyTaskWorldExecutionReadiness({
    schema: "goppi.task_world_execution_readiness.v1",
    task_id: request.task_id,
    attempt_id: policy?.attempt_id ?? null,
    provider: request.provider.kind,
    status: unique.length === 0 ? "ready" : "refused",
    checks: {
      policy: policy === null ? "unavailable" : "observed",
      grant: policy === null ? "not_checked" : grantRefused ? "unavailable" : "declared",
      attempt_inputs:
        inputs === null ? "not_checked" : inputs.length === 0 ? "observed" : "unavailable",
      pi_image: piImage,
      gateway_image: gatewayImage,
      pi_version: piVersion,
      credential: {
        state:
          credential === "not_required" || credential === "not_checked"
            ? credential
            : credential === "ready"
              ? "observed"
              : "unavailable",
        readiness: credential,
      },
    },
    refusals: unique,
    grant_consumed: false,
    provider_contact: "none",
  })
}

/**
 * The v1 `pi --version` request for one probe generation. Its ID is derived from the policy
 * attempt, the image and the exact request shape, so a repeated check reuses the same record and
 * a changed probe can never collide with an older one.
 */
export function taskWorldPiVersionProbe(
  policy: TaskWorldPiImagePolicy,
  generation: number,
): DockerProcessRequestV1 {
  const shape = {
    operation: "conformance",
    image_repo_digest: policy.pi_image_repo_digest,
    executable: "/bin/sh",
    argv: ["-ceu", "exec pi --version"],
    working_directory: "/tmp",
    stdin: { content: "", max_bytes: 1 },
    environment: {},
    network: "none",
    limits: { ...PROBE_LIMITS },
  } as const
  const digest = calculateLengthPrefixedSha256([
    "goppi:task-world-pi-version-probe:v1",
    policy.attempt_id,
    canonicalJson(shape),
    String(generation),
  ])
  return {
    schema: "goppi.docker_process_request.v1",
    attempt_id: `pv-${digest.slice(7, 39)}`,
    ...shape,
  }
}

/**
 * Whether the provider credential is present and one the live gateway accepts, so a malformed key is
 * refused before the grant is spent. The value is dropped here and never stored or returned.
 */
export async function taskWorldCredentialReadiness(
  projectRoot: string,
  credentialEnvName: string,
  resolve: (projectRoot: string, credentialEnvName: string) => Promise<unknown>,
): Promise<"ready" | "missing" | "invalid"> {
  try {
    // The shared owner rechecks presence and shape; the value is dropped here and never stored.
    const credential = normalizeLocalProviderCredential(
      (await resolve(projectRoot, credentialEnvName)) as Readonly<Record<string, string>>,
      credentialEnvName,
    )
    // The shared shape is wider than the gateway's: other commands accept keys it exits on.
    return isTaskWorldPiLiveCredential(credential[credentialEnvName]) ? "ready" : "invalid"
  } catch (cause) {
    return cause instanceof LocalCredentialError && cause.code === "PROVIDER_CREDENTIAL_MISSING"
      ? "missing"
      : "invalid"
  }
}

async function attemptInputRefusals(
  request: TaskWorldPiAttemptRequest,
  policy: TaskWorldExecutionPolicy,
  claimed: boolean,
  namespace: DockerUserNamespace,
): Promise<TaskWorldExecutionRefusal[]> {
  const refusals: TaskWorldExecutionRefusal[] = []
  if (!taskWorldCandidateIdentitySupported(policy.candidate_uid, policy.candidate_gid, namespace))
    refusals.push("candidate_identity_unsupported")
  const task = await (await openTaskWorldTaskStore(request.project_root, request.task_id)).inspect()
  if (task === null) return [...refusals, "request_invalid"]
  let root: string | null = null
  try {
    root = canonicalTaskWorldAttemptRoot(request.workspace_root, [
      request.project_root,
      task.intent.repository_path,
      task.intent.workspace_path,
    ])
  } catch {
    refusals.push("attempt_root_invalid")
  }
  // Only a claimed attempt may already have its copy; any other entry, even a dangling link,
  // came from elsewhere and would make the publication after the claim fail.
  if (root !== null && !claimed && taskWorldAttemptEntryPresent(join(root, policy.attempt_id)))
    refusals.push("attempt_conflict")
  if (request.provider.kind === "fixture") {
    // The real request differs only in the claim digest and the created directory identities.
    const placeholder = {
      dev: "0",
      ino: "1",
      uid: policy.candidate_uid,
      gid: policy.candidate_gid,
      mode: 0o40755,
    }
    let valid: boolean
    try {
      valid = validateTaskWorldPiDockerRequestV5(
        taskWorldPiRequestForPolicy({
          policy,
          intent: task.intent,
          claimDigest: PLACEHOLDER_CLAIM,
          workspaceRoot: root ?? request.workspace_root,
          workspaceIdentity: placeholder,
          controlsIdentity: placeholder,
          fixture: request.provider.steps,
          userNamespace: namespace,
        }),
      ).ok
    } catch {
      // The sealed instruction no longer matches its fields, or a derived value is out of range.
      valid = false
    }
    if (!valid) refusals.push("request_invalid")
  }
  return refusals
}

/**
 * The pinned daemon's user namespace for a fixture attempt: the preclaim check and the run read it
 * the same way, and the Docker owner refuses a request whose namespace is not the daemon's. Null:
 * Docker gave no readable answer.
 */
export async function readTaskWorldDockerUserNamespace(
  dockerExecutable: string,
): Promise<DockerUserNamespace | null> {
  const namespace = await readDockerUserNamespace({
    executable: dockerExecutable,
    timeoutMs: TASK_WORLD_PI_DOCKER_CLI_TIMEOUT_MS,
  })
  return namespace === "aborted" ? null : namespace
}

/** The policy fields an image check and the version probe read; every policy version has them. */
export type TaskWorldPiImagePolicy = Pick<
  TaskWorldExecutionPolicy,
  "attempt_id" | "pi_image_repo_digest" | "gateway_image_repo_digest"
>

/** The exact local Pi and gateway images a policy pins, and why either refuses the attempt. */
export async function inspectTaskWorldPiImages(
  dockerExecutable: string,
  policy: TaskWorldPiImagePolicy,
): Promise<
  Readonly<{
    pi_image: TaskWorldExecutionReadiness["checks"]["pi_image"]
    gateway_image: TaskWorldExecutionReadiness["checks"]["gateway_image"]
    /** The observed Pi image ID the version probe runs on, or null when it is unavailable. */
    pi_image_id: string | null
    refusals: readonly TaskWorldPiImageRefusal[]
  }>
> {
  const pi = await exactImage(dockerExecutable, policy.pi_image_repo_digest)
  const gateway = await exactImage(dockerExecutable, policy.gateway_image_repo_digest)
  return {
    pi_image: imageCheck(pi),
    gateway_image: imageCheck(gateway),
    pi_image_id: pi.kind === "available" ? pi.identity.imageId : null,
    refusals: [...imageRefusals(pi, "pi"), ...imageRefusals(gateway, "gateway")],
  }
}

async function exactImage(executable: string, reference: string): Promise<DockerExactImageResult> {
  return inspectExactDockerImage({
    executable,
    reference,
    timeoutMs: TASK_WORLD_PI_DOCKER_CLI_TIMEOUT_MS,
  })
}

function imageCheck(
  result: DockerExactImageResult,
): TaskWorldExecutionReadiness["checks"]["pi_image"] {
  return result.kind === "available"
    ? { state: "observed", image_id: result.identity.imageId }
    : { state: "unavailable", image_id: null }
}

/** Why a pinned image refuses an attempt: missing, another image under its digest, or no Docker. */
export type TaskWorldPiImageRefusal = Extract<
  TaskWorldExecutionRefusal,
  `${"pi" | "gateway"}_image_${"unavailable" | "mismatch"}` | "docker_unavailable"
>

function imageRefusals(
  result: DockerExactImageResult,
  role: "pi" | "gateway",
): TaskWorldPiImageRefusal[] {
  return result.kind === "available" ? [] : [taskWorldPiImageRefusal(result.code, role)]
}

/** The refusal of one pinned image the exact image owner did not accept. */
export function taskWorldPiImageRefusal(
  code: "IMAGE_UNAVAILABLE" | "IMAGE_IDENTITY_MISMATCH",
  role: "pi" | "gateway",
): Exclude<TaskWorldPiImageRefusal, "docker_unavailable">
export function taskWorldPiImageRefusal(
  code: Extract<DockerExactImageResult, { kind: "unavailable" }>["code"],
  role: "pi" | "gateway",
): TaskWorldPiImageRefusal
export function taskWorldPiImageRefusal(
  code: Extract<DockerExactImageResult, { kind: "unavailable" }>["code"],
  role: "pi" | "gateway",
): TaskWorldPiImageRefusal {
  if (code === "IMAGE_IDENTITY_MISMATCH") return `${role}_image_mismatch`
  if (code === "IMAGE_UNAVAILABLE") return `${role}_image_unavailable`
  return "docker_unavailable"
}

/** At most this many listed references reach a refusal. */
const LISTED_IMAGE_REFERENCES_MAX = 16

/**
 * The `repo@sha256:` references Docker lists for an image a pinned reference resolved to, in the
 * policy file's grammar, for a refusal to name. `respellings` keeps only those with the pinned
 * digest: the same image under the one spelling the exact image owner accepts, so the pin was a
 * spelling and not another image. A locally built image lists none.
 */
export function taskWorldListedImageReferences(
  pinned: string,
  reported: readonly string[],
): Readonly<{ listed: readonly string[]; respellings: readonly string[] }> {
  const listed = reported
    .filter((reference) => TaskWorldImageRepoDigestSchema.safeParse(reference).success)
    .slice(0, LISTED_IMAGE_REFERENCES_MAX)
  const digest = pinned.slice(pinned.lastIndexOf("@"))
  return { listed, respellings: listed.filter((reference) => reference.endsWith(digest)) }
}

/**
 * Runs `pi --version` in the pinned Pi image through the existing v1 owner: no network, a
 * read-only root with tmpfs, a short workload bound and an output cap. A conclusive record is
 * reused by every later check, matched or not. An inconclusive one proves nothing about the
 * image, so the next of a bounded number of deterministic generations runs instead; when all are
 * inconclusive the check refuses permanently for this policy. Another run of the policy making the
 * same check on this host is waited for and its record reused, so concurrent runs meet at the claim,
 * not here. A signal during that wait returns `interrupted: true`, which the caller reports as
 * `interrupted`; the refusal stays `pi_version_unavailable`, so a caller that ignores the flag still
 * refuses rather than proceeds.
 */
export async function probeTaskWorldPiVersion(
  projectRoot: string,
  dockerExecutable: string,
  policy: TaskWorldPiImagePolicy,
  imageId: string,
  signal?: AbortSignal,
): Promise<
  Readonly<{
    check: TaskWorldExecutionReadiness["checks"]["pi_version"]
    refusal: PiVersionRefusal | null
    /**
     * A signal arrived while this check waited for another run's: nothing was decided. Report the
     * signal; the refusal beside it is only the fallback for a caller that ignores this flag.
     */
    interrupted?: true
  }>
> {
  const outcome = (
    probeId: string,
    record: "created" | "reused" | "none",
    refusal: PiVersionRefusal | null,
  ) =>
    ({
      check: {
        state: refusal === null ? "observed" : "unavailable",
        expected: TASK_WORLD_PI_EXPECTED_VERSION,
        observed: refusal === null ? TASK_WORLD_PI_EXPECTED_VERSION : null,
        probe_attempt_id: probeId,
        probe_record: record,
      },
      refusal,
    }) as const
  const executor = createLocalDockerExecutor({ projectRoot, dockerExecutable })
  let last = outcome(
    taskWorldPiVersionProbe(policy, 0).attempt_id,
    "none",
    "pi_version_unavailable",
  )
  for (let generation = 0; generation < PROBE_GENERATIONS; generation += 1) {
    const probe = taskWorldPiVersionProbe(policy, generation)
    let receipt: DockerProcessReceipt
    let record: "created" | "reused"
    const executed = await executor.execute(probe)
    if (executed.kind === "observed" || executed.kind === "recorded") {
      receipt = executed.receipt
      record = executed.kind === "observed" ? "created" : "reused"
    } else if (executed.code === "ATTEMPT_IN_PROGRESS") {
      const settled = await settledVersionProbe(executor, probe, signal)
      if (settled === "interrupted")
        return { ...outcome(probe.attempt_id, "none", "pi_version_unavailable"), interrupted: true }
      if (settled === null) return outcome(probe.attempt_id, "none", "pi_version_unavailable")
      receipt = settled
      record = "reused"
    } else {
      // A conflicting record under this deterministic ID can never prove the version.
      return outcome(
        probe.attempt_id,
        "none",
        executed.code === "ATTEMPT_CONFLICT" ? "pi_version_unobserved" : "pi_version_unavailable",
      )
    }
    last = outcome(probe.attempt_id, record, "pi_version_probe_exhausted")
    if (
      receipt.image_id !== imageId ||
      receipt.image_repo_digest !== policy.pi_image_repo_digest ||
      piVersionProbeTermination(receipt) === "inconclusive"
    )
      continue
    if (
      receipt.termination_reason !== "completed" ||
      receipt.exit_code !== 0 ||
      receipt.stdout_digest !== EXPECTED_STDOUT_DIGEST
    )
      return outcome(probe.attempt_id, record, "pi_version_mismatch")
    return outcome(probe.attempt_id, record, null)
  }
  return last
}

/**
 * The record of a version probe already reserved under its deterministic ID. A dead earlier check is
 * sealed without starting anything. A live one on this host is another run's check of the same
 * image, waited for up to `PROBE_WAIT_MS`; its record answers this check too. `interrupted` when a
 * signal arrived during the wait; null when nothing settles it: a foreign or stuck owner, an
 * unreadable store, or the bound reached.
 */
async function settledVersionProbe(
  executor: LocalDockerExecutor,
  probe: DockerProcessRequestV1,
  signal: AbortSignal | undefined,
): Promise<DockerProcessReceipt | "interrupted" | null> {
  const deadline = Date.now() + PROBE_WAIT_MS
  for (;;) {
    const recovered = await executor.recover(probe.attempt_id)
    if (recovered.kind !== "unavailable") return recovered.receipt
    if (recovered.code !== "OWNER_ALIVE" && recovered.code !== "RECOVERY_IN_PROGRESS") return null
    if (signal?.aborted) return "interrupted"
    if (Date.now() >= deadline) return null
    try {
      await pause(PROBE_POLL_MS, undefined, signal === undefined ? {} : { signal })
    } catch {
      return "interrupted"
    }
    const again = await executor.execute(probe)
    if (again.kind === "observed" || again.kind === "recorded") return again.receipt
    if (again.code !== "ATTEMPT_IN_PROGRESS") return null
  }
}

/**
 * Whether a sealed probe receipt says something about the image. Exceeding the output cap or the
 * memory limit is the image's own behavior under a fixed request; a timeout, kill, failed start
 * or lost transport may be the host's.
 */
function piVersionProbeTermination(receipt: DockerProcessReceipt): "conclusive" | "inconclusive" {
  switch (receipt.termination_reason) {
    case "completed":
      return receipt.output_available ? "conclusive" : "inconclusive"
    case "output_limit":
    case "oom":
      return "conclusive"
    case "timeout":
    case "aborted":
    case "stdin_error":
    case "start_failed":
    case "transport_failed":
    case "interrupted_before_start":
    case "outcome_unknown_after_start":
    case "killed_cause_unknown":
      return "inconclusive"
  }
}

/** Fails closed: anything but a confirmed absence counts as present. */
export function taskWorldAttemptEntryPresent(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (cause) {
    return !isMissing(cause)
  }
}
