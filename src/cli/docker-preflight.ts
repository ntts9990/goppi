/**
 * The Docker prerequisite a CLI composite checks before it writes anything: the Docker CLI
 * resolves, and each pinned image is present locally under its exact repo digest. The check is
 * the one `config docker-plan seal` runs (`inspectLocalDockerImages`, which reaches Docker only
 * through `runDockerCli`), so a refusal here carries the same failure code the seal would have
 * reported, with a remediation a first-time operator can act on.
 */

import { inspectLocalDockerImages } from "../application/live-execution/command.js"

export type DockerImageInspector = (
  images: readonly string[],
  dockerExecutable: string | undefined,
  /** Aborting it stops the inspection and kills the Docker CLI's process group. */
  signal?: AbortSignal,
) => Promise<void>

export class DockerPreflightRefusal extends Error {
  readonly code: string
  readonly remediation: string

  constructor(code: string, remediation: string) {
    super(code)
    this.name = "DockerPreflightRefusal"
    this.code = code
    this.remediation = remediation
  }
}

/**
 * Throws `DockerPreflightRefusal` for the prerequisite codes and rethrows anything else,
 * so an unexpected failure is not reported as a missing prerequisite. The remediation says what
 * to fix; the caller says what it had written by then.
 */
export async function preflightDockerImages(
  images: readonly string[],
  dockerExecutable: string | undefined,
  inspect: DockerImageInspector = inspectLocalDockerImages,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await inspect(images, dockerExecutable, signal)
  } catch (cause) {
    const code =
      cause instanceof Error && "code" in cause && typeof cause.code === "string"
        ? cause.code
        : undefined
    const remediation = prerequisiteRemediation(code, images, dockerExecutable)
    if (code === undefined || remediation === undefined) throw cause
    throw new DockerPreflightRefusal(code, remediation)
  }
}

function prerequisiteRemediation(
  code: string | undefined,
  images: readonly string[],
  dockerExecutable: string | undefined,
): string | undefined {
  const pull = images.map((image) => `docker pull ${image}`).join("; ")
  switch (code) {
    case "DOCKER_EXECUTABLE_UNAVAILABLE":
      // An empty override is not "use docker on PATH": the run would look for an executable
      // named "" and fail, so it is refused here with the fix for the variable itself.
      return dockerExecutable === ""
        ? "GOPPI_DOCKER_EXECUTABLE is set but empty. Unset it to use docker from PATH, or set it to the Docker CLI's absolute path."
        : "Install Docker (Docker Desktop on macOS, Docker Engine on Linux) so docker is on PATH, or set GOPPI_DOCKER_EXECUTABLE to the Docker CLI's absolute path."
    case "DOCKER_IMAGE_INSPECTION_FAILED":
      return `Docker image inspection failed before Docker returned an image result. Check that docker info succeeds. If Docker is responsive and a pinned digest is absent locally, pull that exact image: ${pull}. Then retry.`
    case "DOCKER_IMAGE_INSPECTION_TIMEOUT":
      return "Docker image inspection timed out. Start Docker and check that docker info responds promptly, then retry."
    case "DOCKER_IMAGE_IDENTITY_INVALID":
      return `The local image does not carry the pinned repo digest. Pull it again: ${pull}.`
    default:
      return undefined
  }
}
