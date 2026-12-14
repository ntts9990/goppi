import { resolveDockerExecutable } from "../../src/runtime/docker-cli.js"
import {
  type DockerUserNamespace,
  readDockerUserNamespace,
} from "../../src/runtime/docker-user-namespace.js"

let cached: Promise<DockerUserNamespace> | undefined

/**
 * The user namespace of the daemon the Docker tests use, read once through Goppi's own reader, so a
 * hand-built request carries the same `user_namespace` field Goppi's request builders would.
 */
export function testDockerUserNamespace(): Promise<DockerUserNamespace> {
  cached ??= (async () => {
    const executable = resolveDockerExecutable(process.env["GOPPI_DOCKER_EXECUTABLE"] ?? "docker")
    if (executable === null) throw new Error("DOCKER_EXECUTABLE_REQUIRED")
    const namespace = await readDockerUserNamespace({ executable, timeoutMs: 30_000 })
    if (namespace === null || namespace === "aborted")
      throw new Error("DOCKER_USER_NAMESPACE_UNAVAILABLE")
    return namespace
  })()
  return cached
}
