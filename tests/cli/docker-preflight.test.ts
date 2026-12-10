import { describe, expect, it } from "vitest"

import { DockerPreflightRefusal, preflightDockerImages } from "../../src/cli/docker-preflight.js"

const IMAGE = `node@sha256:${"a".repeat(64)}`

describe("Docker preflight", () => {
  it("refuses a missing Docker CLI through the seal's own check", async () => {
    const failure = await preflightDockerImages([IMAGE], "/no/such/docker").catch(
      (cause: unknown) => cause,
    )

    expect(failure).toBeInstanceOf(DockerPreflightRefusal)
    expect(failure).toMatchObject({
      code: "DOCKER_EXECUTABLE_UNAVAILABLE",
      remediation: expect.stringContaining("GOPPI_DOCKER_EXECUTABLE"),
    })
  })

  it("names the pull command for an invalid image identity", async () => {
    const code = "DOCKER_IMAGE_IDENTITY_INVALID"
    const inspect = async () => {
      throw Object.assign(new Error(code), { code })
    }

    const failure = await preflightDockerImages([IMAGE], undefined, inspect).catch(
      (cause: unknown) => cause,
    )

    expect(failure).toMatchObject({ code })
    expect((failure as DockerPreflightRefusal).remediation).toContain(`docker pull ${IMAGE}`)
    expect((failure as DockerPreflightRefusal).remediation).toContain("Pull it again")
  })

  it("distinguishes an image inspection timeout from a missing image", async () => {
    const inspect = async () => {
      throw Object.assign(new Error("DOCKER_IMAGE_INSPECTION_TIMEOUT"), {
        code: "DOCKER_IMAGE_INSPECTION_TIMEOUT",
      })
    }

    const failure = await preflightDockerImages([IMAGE], undefined, inspect).catch(
      (cause: unknown) => cause,
    )

    expect(failure).toBeInstanceOf(DockerPreflightRefusal)
    expect(failure).toMatchObject({
      code: "DOCKER_IMAGE_INSPECTION_TIMEOUT",
      remediation: expect.stringMatching(/timed out/i),
    })
    expect((failure as DockerPreflightRefusal).remediation).toContain("docker info")
  })

  it("makes exact pull guidance conditional when inspection itself failed", async () => {
    const inspect = async () => {
      throw Object.assign(new Error("DOCKER_IMAGE_INSPECTION_FAILED"), {
        code: "DOCKER_IMAGE_INSPECTION_FAILED",
      })
    }

    const failure = await preflightDockerImages([IMAGE], undefined, inspect).catch(
      (cause: unknown) => cause,
    )

    expect(failure).toBeInstanceOf(DockerPreflightRefusal)
    expect(failure).toMatchObject({
      code: "DOCKER_IMAGE_INSPECTION_FAILED",
      remediation: expect.stringContaining("docker info"),
    })
    expect((failure as DockerPreflightRefusal).remediation).toContain(
      "If Docker is responsive and a pinned digest is absent locally",
    )
    expect((failure as DockerPreflightRefusal).remediation).toContain(`docker pull ${IMAGE}`)
  })

  it("does not dress an unexpected failure up as a missing prerequisite", async () => {
    const unexpected = Object.assign(new Error("boom"), { code: "EACCES" })

    await expect(
      preflightDockerImages([IMAGE], undefined, async () => {
        throw unexpected
      }),
    ).rejects.toBe(unexpected)
  })
})
