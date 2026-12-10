import { chmod, link, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { normalizeLocalGlmCredential } from "../../../src/application/live-execution/credentials.js"
import { resolveLocalGlmCredential } from "../../../src/cli/local-credentials.js"
import { GLM_CODING_PLAN_URL } from "../../../src/contracts/pi-provider.js"

describe("explicit local GLM credential resolution", () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "goppi-credential-test-"))
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it("normalizes only the exact private ZAI credential shape", () => {
    const normalized = normalizeLocalGlmCredential({ ZAI_API_KEY: "dummy-private-token" })
    expect(normalized).toEqual({ ZAI_API_KEY: "dummy-private-token" })
    expect(Object.isFrozen(normalized)).toBe(true)
    for (const invalid of [
      {},
      { GLM_API_KEY: "dummy-private-token" },
      { ZAI_API_KEY: "dummy-private-token", EXTRA: "private-extra-canary" },
      { ZAI_API_KEY: " dummy-private-token" },
    ]) {
      const error = (() => {
        try {
          normalizeLocalGlmCredential(invalid)
          return undefined
        } catch (cause) {
          return cause
        }
      })()
      expect(error).toMatchObject({ code: expect.stringMatching(/^GLM_/u) })
      expect(JSON.stringify(error)).not.toContain("private")
    }
  })

  it("reads the user-requested private env file with native dotenv parsing", async () => {
    await writeFile(
      join(root, ".env"),
      `GLM_API_KEY="dummy-file-token"\nGOPPI_GLM_BASE_URL=${GLM_CODING_PLAN_URL}\n`,
      { mode: 0o600 },
    )
    expect(await resolveLocalGlmCredential({ projectRoot: root, environment: {} })).toEqual({
      ZAI_API_KEY: "dummy-file-token",
    })
  })

  it("uses the supplied process credential without reading project env", async () => {
    await symlink("missing-target", join(root, ".env"))
    expect(
      await resolveLocalGlmCredential({
        projectRoot: root,
        environment: { GLM_API_KEY: "dummy-process-token", UNRELATED_KEY: "unrelated" },
      }),
    ).toEqual({ ZAI_API_KEY: "dummy-process-token" })
  })

  it.each([undefined, "", "configured", " configured ", "configured\t", "\u00a0configured\u00a0"])(
    "rejects missing or sanitized keys: %s",
    async (key) => {
      await expect(
        resolveLocalGlmCredential({ projectRoot: root, environment: { GLM_API_KEY: key } }),
      ).rejects.toMatchObject({ code: "GLM_CREDENTIAL_MISSING" })
    },
  )

  it.each([" dummy-token", "dummy-token ", "dummy-token\t"])(
    "rejects padded process credentials without exposing their value",
    async (key) => {
      const error = await resolveLocalGlmCredential({
        projectRoot: root,
        environment: { GLM_API_KEY: key },
      }).catch((cause: unknown) => cause)
      expect(error).toMatchObject({ code: "GLM_ENV_INVALID" })
      expect(JSON.stringify(error)).not.toContain("dummy-token")
      expect(error).not.toHaveProperty("cause")
    },
  )

  it("applies the same validation to quoted dotenv values", async () => {
    await writeFile(join(root, ".env"), 'GLM_API_KEY=" configured "\n', { mode: 0o600 })
    await expect(
      resolveLocalGlmCredential({ projectRoot: root, environment: {} }),
    ).rejects.toMatchObject({ code: "GLM_CREDENTIAL_MISSING" })
    await writeFile(join(root, ".env"), 'GLM_API_KEY=" dummy-token "\n', { mode: 0o600 })
    await expect(
      resolveLocalGlmCredential({ projectRoot: root, environment: {} }),
    ).rejects.toMatchObject({ code: "GLM_ENV_INVALID" })
  })

  it("refuses a key too short for the leak scan to find, without its value", async () => {
    // One character short of the scan's minimum (16), however it reaches Goppi.
    const short = "goppi-key-15chr"
    expect(short).toHaveLength(15)
    await writeFile(join(root, ".env"), `GLM_API_KEY=${short}\n`, { mode: 0o600 })
    for (const resolve of [
      async () => normalizeLocalGlmCredential({ ZAI_API_KEY: short }),
      () => resolveLocalGlmCredential({ projectRoot: root, environment: { GLM_API_KEY: short } }),
      () => resolveLocalGlmCredential({ projectRoot: root, environment: {} }),
    ]) {
      const error = await resolve().catch((cause: unknown) => cause)
      expect(error).toMatchObject({ code: "GLM_CREDENTIAL_TOO_SHORT" })
      expect(JSON.stringify(error)).not.toContain(short)
      expect(error).not.toHaveProperty("cause")
    }
    expect(normalizeLocalGlmCredential({ ZAI_API_KEY: `${short}x` })).toEqual({
      ZAI_API_KEY: `${short}x`,
    })
  })

  it("refuses a different endpoint before returning the credential", async () => {
    await expect(
      resolveLocalGlmCredential({
        projectRoot: root,
        environment: { GLM_API_KEY: "dummy-token", GOPPI_GLM_BASE_URL: "https://example.test" },
      }),
    ).rejects.toMatchObject({ code: "GLM_ENDPOINT_CONFLICT" })
  })

  it.each(["readable", "hardlink", "symlink", "oversized", "invalid_utf8"])(
    "rejects unsafe private env material: %s",
    async (kind) => {
      const path = join(root, ".env")
      await writeFile(path, "GLM_API_KEY=dummy-canary\n", { mode: 0o600 })
      if (kind === "readable") await chmod(path, 0o644)
      if (kind === "hardlink") await link(path, join(root, "linked"))
      if (kind === "symlink") {
        await rm(path)
        await writeFile(join(root, "target"), "GLM_API_KEY=dummy-canary", { mode: 0o600 })
        await symlink("target", path)
      }
      if (kind === "oversized") await writeFile(path, "x".repeat(65_537))
      if (kind === "invalid_utf8") await writeFile(path, Buffer.from([0xff, 0xfe]))
      const error = await resolveLocalGlmCredential({ projectRoot: root, environment: {} }).catch(
        (cause: unknown) => cause,
      )
      expect(error).toMatchObject({ code: "GLM_ENV_INVALID" })
      expect(JSON.stringify(error)).not.toContain("dummy-canary")
      expect(error).not.toHaveProperty("cause")
    },
  )
})
