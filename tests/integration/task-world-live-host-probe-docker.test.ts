import { execFile } from "node:child_process"
import { promisify } from "node:util"

import { beforeAll, describe, expect, it } from "vitest"

import { resolveDockerExecutable } from "../../src/runtime/docker-cli.js"
import { probeTaskWorldLiveHost } from "../../src/runtime/task-world-live-host-probe.js"

const execFileAsync = promisify(execFile)
const enabled = process.env["GOPPI_DOCKER_TESTS"] === "1"
const describeDocker = enabled ? describe : describe.skip
// The pinned Node image the stage-0 probe measured, by repository digest; the probe pulls nothing.
const image = "node@sha256:e67514e5d0f6c46656005e1b693b2ec9d52e80b641307de684d4a015ba7a4eaf"
const missingImage = `node@sha256:${"0".repeat(64)}`
/** The pinned task image under a `repo:tag@digest` spelling Docker resolves but does not list. */
const taggedImage =
  "node:24-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e"

function executable(): string {
  const resolved = resolveDockerExecutable(process.env["GOPPI_DOCKER_EXECUTABLE"] ?? "docker")
  if (resolved === null) throw new Error("DOCKER_EXECUTABLE_REQUIRED")
  return resolved
}

/** The environment Docker runs with here, without a provider credential. */
function dockerEnvironment(): NodeJS.ProcessEnv {
  const { EXAMPLE_PROVIDER_API_KEY: _providerKey, ...env } = process.env
  return env
}

/** Every probe resource left on the daemon; the probe must remove what it made. */
async function probeResources(): Promise<string[]> {
  const env = dockerEnvironment()
  const list = async (argv: readonly string[]) =>
    (await execFileAsync(executable(), [...argv], { env })).stdout
      .split("\n")
      .filter((name) => name.startsWith("goppi-capability-"))
  return [
    ...(await list(["volume", "ls", "--format", "{{.Name}}"])),
    ...(await list(["container", "ls", "--all", "--format", "{{.Names}}"])),
  ]
}

describeDocker("live host capability probe on the real daemon", { timeout: 300_000 }, () => {
  // The images the probe must find are this file's to prepare: the probe pulls nothing, and no
  // other file that pulls one need run before this one, in its shard or locally.
  beforeAll(async () => {
    const env = dockerEnvironment()
    for (const reference of [image, taggedImage]) {
      try {
        await execFileAsync(executable(), ["image", "inspect", reference, "--format", "{{.Id}}"], {
          env,
          timeout: 30_000,
        })
      } catch {
        await execFileAsync(executable(), ["pull", reference], { env, timeout: 600_000 })
      }
    }
  }, 1_260_000)

  it("proves the Engine API and a live workspace volume, then removes the probe resources", async () => {
    const before = await probeResources()
    const result = await probeTaskWorldLiveHost({
      executable: executable(),
      image,
      piImage: image,
    })
    expect(result).toMatchObject({ kind: "supported", cleanup: "removed" })
    if (result.kind !== "supported") return
    expect(result.pi_image_id).toMatch(/^sha256:[a-f0-9]{64}$/u)
    expect(result.daemon.context_name.length).toBeGreaterThan(0)
    expect(result.daemon.engine_id.length).toBeGreaterThan(0)
    expect(result.duration_ms).toBeGreaterThan(0)
    // Reported for the slice record: how long the check adds to `task policy` on this host.
    console.info(`live host capability probe: ${result.duration_ms} ms`)
    expect(await probeResources()).toEqual(before)
  })

  it("refuses a missing gateway image without pulling, before making a volume", async () => {
    const before = await probeResources()
    expect(
      await probeTaskWorldLiveHost({
        executable: executable(),
        image: missingImage,
        piImage: image,
      }),
    ).toMatchObject({
      kind: "image_refused",
      role: "gateway",
      code: "IMAGE_UNAVAILABLE",
      reported_repo_digests: [],
      cleanup: "not_needed",
    })
    await expect(execFileAsync(executable(), ["image", "inspect", missingImage])).rejects.toThrow()
    expect(await probeResources()).toEqual(before)
  })

  it("refuses a pinned reference Docker does not list, naming the ones it does", async () => {
    const before = await probeResources()
    expect(
      await probeTaskWorldLiveHost({
        executable: executable(),
        image: taggedImage,
        piImage: image,
      }),
    ).toMatchObject({
      kind: "image_refused",
      role: "gateway",
      code: "IMAGE_IDENTITY_MISMATCH",
      reported_repo_digests: [taggedImage.replace(/^node:[^@]+@/u, "node@")],
      cleanup: "not_needed",
    })
    // A missing Pi image is refused without a pull.
    expect(
      await probeTaskWorldLiveHost({ executable: executable(), image, piImage: missingImage }),
    ).toMatchObject({
      kind: "image_refused",
      role: "pi",
      code: "IMAGE_UNAVAILABLE",
      reported_repo_digests: [],
    })
    await expect(execFileAsync(executable(), ["image", "inspect", missingImage])).rejects.toThrow()
    expect(await probeResources()).toEqual(before)
  })
})
