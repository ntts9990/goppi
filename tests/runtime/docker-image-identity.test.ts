import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { inspectExactDockerImage } from "../../src/runtime/docker-image-identity.js"

const digest = `sha256:${"a".repeat(64)}`
const reference = `goppi-pi@${digest}`
const roots = new Set<string>()

afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

describe("exact Docker image identity", () => {
  it("accepts only a complete RepoDigest reference with a stable linux image ID", async () => {
    const docker = await fakeDocker({ repoDigests: [reference] })
    await expect(inspect(docker.path, reference)).resolves.toEqual({
      kind: "available",
      identity: { imageId: digest, platform: "linux", architecture: "arm64" },
    })
    expect(await docker.calls()).toEqual([
      "version --format {{.Server.Version}}",
      `image inspect ${reference}`,
      `image inspect ${reference}`,
    ])
  })

  it.each([
    { label: "tag plus digest", requested: `goppi-pi:1.8.0@${digest}` },
    { label: "registry spelling", requested: `docker.io/library/goppi-pi@${digest}` },
    { label: "another repository", requested: `other@${digest}` },
  ])("rejects a $label reference whose digest suffix alone matches", async ({ requested }) => {
    const docker = await fakeDocker({ repoDigests: [reference, 42, "not a digest"] })
    // The references Docker lists for the image are named, so the reference can be corrected.
    await expect(inspect(docker.path, requested)).resolves.toEqual({
      kind: "unavailable",
      code: "IMAGE_IDENTITY_MISMATCH",
      retryable: false,
      reported_repo_digests: [reference],
    })
  })

  it.each([
    { label: "non-linux image", options: { os: "windows" } },
    { label: "malformed image ID", options: { id: "sha256:short" } },
    { label: "missing RepoDigests", options: { repoDigests: null } },
    { label: "changed image ID", options: { secondId: `sha256:${"b".repeat(64)}` } },
    { label: "non-JSON output", options: { raw: "not-json" } },
  ])("rejects a $label", async ({ options }) => {
    const docker = await fakeDocker({ repoDigests: [reference], ...options })
    await expect(inspect(docker.path, reference)).resolves.toEqual({
      kind: "unavailable",
      code: "IMAGE_IDENTITY_MISMATCH",
      retryable: false,
    })
  })

  it("separates an absent image from an unavailable daemon and an aborted check", async () => {
    const absent = await fakeDocker({ repoDigests: [reference], inspectExit: 1 })
    await expect(inspect(absent.path, reference)).resolves.toEqual({
      kind: "unavailable",
      code: "IMAGE_UNAVAILABLE",
      retryable: true,
    })
    const daemon = await fakeDocker({ repoDigests: [reference], versionExit: 1 })
    await expect(inspect(daemon.path, reference)).resolves.toEqual({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      retryable: true,
    })
    expect(await daemon.calls()).toEqual(["version --format {{.Server.Version}}"])
    const controller = new AbortController()
    controller.abort()
    await expect(
      inspectExactDockerImage({
        executable: absent.path,
        reference,
        timeoutMs: 5_000,
        signal: controller.signal,
      }),
    ).resolves.toEqual({ kind: "unavailable", code: "ABORTED", retryable: false })
  })

  it.each(["version", "image"] as const)(
    "aborts a hung docker %s call",
    async (hangs) => {
      const docker = await fakeDocker({ repoDigests: [reference], hangs })
      const controller = new AbortController()
      const inspection = inspectExactDockerImage({
        executable: docker.path,
        reference,
        timeoutMs: 60_000,
        signal: controller.signal,
      })
      await vi.waitFor(async () => expect((await docker.calls()).at(-1)).toMatch(`${hangs} `), {
        timeout: 30_000,
      })
      controller.abort()
      await expect(inspection).resolves.toEqual({
        kind: "unavailable",
        code: "ABORTED",
        retryable: false,
      })
    },
    60_000,
  )
})

function inspect(executable: string, requested: string) {
  return inspectExactDockerImage({ executable, reference: requested, timeoutMs: 5_000 })
}

async function fakeDocker(
  options: Readonly<{
    repoDigests: readonly unknown[] | null
    os?: string
    id?: string
    secondId?: string
    raw?: string
    inspectExit?: number
    versionExit?: number
    hangs?: "version" | "image"
  }>,
): Promise<Readonly<{ path: string; calls: () => Promise<string[]> }>> {
  const root = await mkdtemp(join(tmpdir(), "goppi-image-identity-"))
  roots.add(root)
  const path = join(root, "docker.mjs")
  const log = join(root, "calls.log")
  const image = (id: string) =>
    JSON.stringify([
      {
        Id: id,
        Os: options.os ?? "linux",
        Architecture: "arm64",
        RepoDigests: options.repoDigests,
      },
    ])
  await writeFile(
    path,
    [
      `#!${process.execPath}`,
      'import { appendFileSync, existsSync } from "node:fs"',
      "const argv = process.argv.slice(2)",
      `appendFileSync(${JSON.stringify(log)}, argv.join(" ") + "\\n")`,
      `if (argv[0] === ${JSON.stringify(options.hangs ?? "none")}) await new Promise((done) => setTimeout(done, 60_000))`,
      "if (argv[0] === 'version') {",
      `  if (${options.versionExit ?? 0} !== 0) process.exit(${options.versionExit ?? 0})`,
      "  process.stdout.write('29.9.2\\n'); process.exit(0)",
      "}",
      `if (${options.inspectExit ?? 0} !== 0) { process.stderr.write('No such image'); process.exit(${options.inspectExit ?? 0}) }`,
      `const marker = ${JSON.stringify(join(root, "inspected"))}`,
      "const second = existsSync(marker)",
      "appendFileSync(marker, 'x')",
      options.raw === undefined
        ? `process.stdout.write(second ? ${JSON.stringify(image(options.secondId ?? options.id ?? digest))} : ${JSON.stringify(image(options.id ?? digest))})`
        : `process.stdout.write(${JSON.stringify(options.raw)})`,
      "",
    ].join("\n"),
  )
  await chmod(path, 0o700)
  return {
    path,
    calls: async () => (await readFile(log, "utf8")).trim().split("\n"),
  }
}
