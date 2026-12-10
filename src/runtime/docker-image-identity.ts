import { runDockerCli } from "./docker-cli.js"
import { type DockerErrorCode, dockerImageRepoDigest } from "./docker-contracts.js"

export type DockerExactImageIdentity = Readonly<{
  imageId: string
  platform: "linux"
  architecture: string
}>

export type DockerExactImageResult =
  | Readonly<{ kind: "available"; identity: DockerExactImageIdentity }>
  | Readonly<{
      kind: "unavailable"
      code: Extract<
        DockerErrorCode,
        "ABORTED" | "DOCKER_UNAVAILABLE" | "IMAGE_UNAVAILABLE" | "IMAGE_IDENTITY_MISMATCH"
      >
      retryable: boolean
      /**
       * For a mismatch on an image Docker found: the `repo@sha256:` references it lists for that
       * image, one of which names it exactly. Absent when Docker found no image.
       */
      reported_repo_digests?: readonly string[]
    }>

const OUTPUT_LIMIT = 1024 * 1024

/**
 * Resolves one local image twice and accepts it only when both inspections report the same
 * linux image ID and list the complete reference string among its RepoDigests. Unlike the v1-v4
 * suffix comparison, `repo:tag@digest` or another spelling of the repository is a mismatch.
 */
export async function inspectExactDockerImage(
  input: Readonly<{
    executable: string
    reference: string
    timeoutMs: number
    signal?: AbortSignal
  }>,
): Promise<DockerExactImageResult> {
  if (input.signal?.aborted) return unavailable("ABORTED", false)
  const daemon = await runDockerCli({
    executable: input.executable,
    argv: ["version", "--format", "{{.Server.Version}}"],
    timeoutMs: input.timeoutMs,
    outputLimitBytes: OUTPUT_LIMIT,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
  if (daemon.kind === "aborted") return unavailable("ABORTED", false)
  if (daemon.kind !== "completed" || daemon.exitCode !== 0)
    return unavailable("DOCKER_UNAVAILABLE", true)
  const first = await inspectOnce(input)
  if (first.kind === "unavailable") return first
  const second = await inspectOnce(input)
  if (second.kind === "unavailable") return second
  if (
    first.identity.imageId !== second.identity.imageId ||
    first.identity.architecture !== second.identity.architecture
  )
    return unavailable("IMAGE_IDENTITY_MISMATCH", false)
  return first
}

async function inspectOnce(
  input: Readonly<{
    executable: string
    reference: string
    timeoutMs: number
    signal?: AbortSignal
  }>,
): Promise<DockerExactImageResult> {
  const result = await runDockerCli({
    executable: input.executable,
    argv: ["image", "inspect", input.reference],
    timeoutMs: input.timeoutMs,
    outputLimitBytes: OUTPUT_LIMIT,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
  if (result.kind === "aborted") return unavailable("ABORTED", false)
  if (result.kind === "spawn_error" && result.code === "DOCKER_DAEMON_BINDING_MISMATCH")
    return unavailable("DOCKER_UNAVAILABLE", true)
  if (result.kind !== "completed" || result.exitCode !== 0)
    return unavailable("IMAGE_UNAVAILABLE", true)
  try {
    const values = result.stdout.json()
    const value = Array.isArray(values) && values.length === 1 ? values[0] : undefined
    if (
      !isRecord(value) ||
      typeof value["Id"] !== "string" ||
      !/^sha256:[a-f0-9]{64}$/u.test(value["Id"]) ||
      value["Os"] !== "linux" ||
      typeof value["Architecture"] !== "string" ||
      value["Architecture"].length === 0 ||
      !Array.isArray(value["RepoDigests"])
    )
      return unavailable("IMAGE_IDENTITY_MISMATCH", false)
    if (!value["RepoDigests"].includes(input.reference))
      return {
        ...unavailable("IMAGE_IDENTITY_MISMATCH", false),
        reported_repo_digests: value["RepoDigests"].filter(
          (entry): entry is string => typeof entry === "string" && dockerImageRepoDigest(entry),
        ),
      }
    return {
      kind: "available",
      identity: Object.freeze({
        imageId: value["Id"],
        platform: "linux",
        architecture: value["Architecture"],
      }),
    }
  } catch {
    return unavailable("IMAGE_IDENTITY_MISMATCH", false)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function unavailable<C extends Extract<DockerExactImageResult, { kind: "unavailable" }>["code"]>(
  code: C,
  retryable: boolean,
): Readonly<{ kind: "unavailable"; code: C; retryable: boolean }> {
  return { kind: "unavailable", code, retryable }
}
