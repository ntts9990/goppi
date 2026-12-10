import { randomBytes } from "node:crypto"
import { performance } from "node:perf_hooks"

import {
  captureDockerDaemonSession,
  dockerDaemonSessionBindingValid,
  withDockerDaemonSession,
} from "./docker-cli.js"
import { LABEL_MANAGED, LABEL_ROLE } from "./docker-container-ops.js"
import { openDockerEngineConnection } from "./docker-engine-api.js"
import { type DockerExactImageResult, inspectExactDockerImage } from "./docker-image-identity.js"
import type { DockerDaemonBinding } from "./docker-store.js"
import {
  createTaskWorldWorkspaceVolume,
  measureTaskWorldWorkspaceVolume,
  removeTaskWorldWorkspaceVolume,
  startTaskWorldWorkspaceHolder,
} from "./docker-workspace-volume.js"
import type { TaskWorldWorkspaceNames } from "./task-world-workspace-volume.js"

/**
 * The no-provider host capability check a live policy runs before it is sealed: the Docker
 * context's daemon, its Engine API over the trusted local socket at the pinned API version and the
 * same engine ID, and a Docker-owned tmpfs workspace volume with the exact live mount options, kept
 * by a non-root holder, read back by `statfs` as an empty volume of this mount, then removed. It
 * contacts no provider, reads no credential and creates no container that could hold one.
 *
 * Every probe resource is named `goppi-capability-<id>` and labelled with the managed and
 * `capability-probe` role labels, so a probe whose removal Docker could not confirm can be found.
 *
 * Before it makes anything it inspects the two pinned images on the same daemon with the exact
 * image owner the pod owner uses, without pulling: a missing image, or a reference Docker does not
 * list for its image (such as `repo:tag@digest`), can never start an attempt, so it is answered as
 * `image_refused` and no volume or holder is made.
 */
export type TaskWorldLiveHostProbeCause =
  /** The Docker CLI could not report a context and engine ID. */
  | "docker_unavailable"
  /** The Engine API refused the context: remote endpoint, untrusted socket or API version. */
  | "engine_api_refused"
  /** The Engine API could not be reached or answered unusably. */
  | "engine_api_unavailable"
  /** The volume could not be created with the exact live options, or another volume holds the name. */
  | "workspace_volume_unavailable"
  /** The holder could not start on the volume (the gateway image must be present locally). */
  | "workspace_holder_unavailable"
  /** `statfs` did not read back this mount's empty geometry. */
  | "workspace_mount_mismatch"
  /** The daemon answered with another engine ID during the probe. */
  | "docker_daemon_changed"
  /** The probe was interrupted; nothing is sealed. */
  | "interrupted"

export type TaskWorldLiveHostProbeCleanup = "not_needed" | "removed" | "unconfirmed"

export type TaskWorldLiveHostProbeResult =
  | Readonly<{
      kind: "supported"
      daemon: DockerDaemonBinding
      /** The pinned Pi image's ID as the exact image owner observed it. */
      pi_image_id: string
      duration_ms: number
      cleanup: "removed"
    }>
  | Readonly<{
      kind: "unsupported"
      cause: TaskWorldLiveHostProbeCause
      /** The Docker or Engine code behind the cause, when one was reported. */
      code?: string
      duration_ms: number
      cleanup: TaskWorldLiveHostProbeCleanup
      /** The probe's volume and holder names, when a removal stayed unconfirmed. */
      resources?: Readonly<{ volume: string; holder: string }>
    }>
  | Readonly<{
      kind: "image_refused"
      daemon: DockerDaemonBinding
      /** The first pinned image that refused: the Pi image, then the gateway image. */
      role: "pi" | "gateway"
      code: "IMAGE_UNAVAILABLE" | "IMAGE_IDENTITY_MISMATCH"
      /** The `repo@sha256:` references Docker lists for the image it found under the reference. */
      reported_repo_digests: readonly string[]
      duration_ms: number
      /** The images are inspected before the volume check, which then never runs. */
      cleanup: "not_needed"
    }>

export type TaskWorldLiveHostProbe = (
  input: Readonly<{
    executable: string
    /** The gateway image, which the workspace holder runs on. */
    image: string
    piImage: string
    signal?: AbortSignal
  }>,
) => Promise<TaskWorldLiveHostProbeResult>

/** One Docker call's limit; the probe makes three per pinned image, then about a dozen. */
const PROBE_CALL_TIMEOUT_MS = 30_000

export const probeTaskWorldLiveHost: TaskWorldLiveHostProbe = async (input) => {
  const started = performance.now()
  const elapsed = () => Math.max(0, Math.round(performance.now() - started))
  const signal = input.signal === undefined ? {} : { signal: input.signal }
  const unsupported = (
    cause: TaskWorldLiveHostProbeCause,
    code?: string,
    cleanup: TaskWorldLiveHostProbeCleanup = "not_needed",
  ): TaskWorldLiveHostProbeResult => ({
    kind: "unsupported",
    cause,
    ...(code === undefined ? {} : { code }),
    duration_ms: elapsed(),
    cleanup,
  })

  const captured = await captureDockerDaemonSession({
    executable: input.executable,
    timeoutMs: PROBE_CALL_TIMEOUT_MS,
    ...signal,
  })
  if (captured.kind !== "ready")
    return captured.code === "ABORTED"
      ? unsupported("interrupted")
      : unsupported("docker_unavailable", captured.code)
  const session = captured.session
  const engine = await openDockerEngineConnection({
    session,
    timeoutMs: PROBE_CALL_TIMEOUT_MS,
    ...signal,
  })
  if (engine.kind === "unavailable")
    return engine.code === "ABORTED"
      ? unsupported("interrupted")
      : unsupported("engine_api_unavailable", engine.code)
  if (engine.kind === "refused")
    return engine.code === "DOCKER_DAEMON_BINDING_MISMATCH"
      ? unsupported("docker_daemon_changed", engine.code)
      : unsupported("engine_api_refused", engine.code)

  const id = randomBytes(8).toString("hex")
  const names: TaskWorldWorkspaceNames = {
    volume: `goppi-capability-${id}-workspace`,
    holder: `goppi-capability-${id}-holder`,
    labels: { [LABEL_MANAGED]: "true", [LABEL_ROLE]: "capability-probe" },
  }
  const docker = { executable: input.executable, timeoutMs: PROBE_CALL_TIMEOUT_MS }
  return withDockerDaemonSession(session, async () => {
    const refusedImage = (
      role: "pi" | "gateway",
      image: Extract<DockerExactImageResult, { kind: "unavailable" }>,
    ): TaskWorldLiveHostProbeResult => {
      if (image.code === "ABORTED") return unsupported("interrupted")
      if (image.code === "DOCKER_UNAVAILABLE") return unsupported("docker_unavailable", image.code)
      return {
        kind: "image_refused",
        daemon: session.binding,
        role,
        code: image.code,
        reported_repo_digests: image.reported_repo_digests ?? [],
        duration_ms: elapsed(),
        cleanup: "not_needed",
      }
    }
    const pi = await inspectExactDockerImage({ ...docker, reference: input.piImage, ...signal })
    if (pi.kind === "unavailable") return refusedImage("pi", pi)
    const gateway = await inspectExactDockerImage({ ...docker, reference: input.image, ...signal })
    if (gateway.kind === "unavailable") return refusedImage("gateway", gateway)
    let failure: ProbeFailure | null
    try {
      failure = await probeVolume({ ...docker, ...signal }, names, input.image)
    } catch {
      failure = { cause: "workspace_volume_unavailable" }
    }
    // Removal runs without the caller's signal: an interrupted probe still removes what it made.
    const removed = await removeTaskWorldWorkspaceVolume({ ...docker, names })
    if (!dockerDaemonSessionBindingValid()) failure ??= { cause: "docker_daemon_changed" }
    if (removed.kind !== "removed")
      return {
        ...unsupported(
          failure?.cause ?? "workspace_volume_unavailable",
          failure?.code,
          "unconfirmed",
        ),
        resources: { volume: names.volume, holder: names.holder },
      }
    if (failure !== null) return unsupported(failure.cause, failure.code, "removed")
    return {
      kind: "supported",
      daemon: session.binding,
      pi_image_id: pi.identity.imageId,
      duration_ms: elapsed(),
      cleanup: "removed",
    }
  })
}

type ProbeFailure = Readonly<{ cause: TaskWorldLiveHostProbeCause; code?: string }>

/** Creates, holds and measures the probe volume; null when it is this mount, empty. */
async function probeVolume(
  docker: Readonly<{ executable: string; timeoutMs: number; signal?: AbortSignal }>,
  names: TaskWorldWorkspaceNames,
  image: string,
): Promise<ProbeFailure | null> {
  const interrupted = () => (docker.signal?.aborted ? { cause: "interrupted" as const } : null)
  const volume = await createTaskWorldWorkspaceVolume({ ...docker, names })
  if (volume.kind !== "created")
    return interrupted() ?? { cause: "workspace_volume_unavailable", code: volume.code }
  const holder = await startTaskWorldWorkspaceHolder({ ...docker, names, image })
  if (holder.kind !== "started")
    return interrupted() ?? { cause: "workspace_holder_unavailable", code: holder.code }
  const measured = await measureTaskWorldWorkspaceVolume({
    ...docker,
    holder: names.holder,
    stage: "initial",
  })
  if (
    measured.kind !== "within_limit" ||
    measured.usage.pages !== 0 ||
    measured.usage.entries !== 0
  )
    return (
      interrupted() ?? {
        cause: "workspace_mount_mismatch",
        ...(measured.kind === "unavailable" ? { code: measured.cause.toUpperCase() } : {}),
      }
    )
  return interrupted()
}
