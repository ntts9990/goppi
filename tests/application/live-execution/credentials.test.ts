import { chmod, link, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { normalizeLocalProviderCredential } from "../../../src/application/live-execution/credentials.js"
import { resolveLocalProviderCredential } from "../../../src/cli/local-credentials.js"
import {
  EXAMPLE_CREDENTIAL_ENV as ENV,
  EXAMPLE_SECOND_CREDENTIAL_ENV as OTHER_ENV,
} from "../../support/provider-selection.js"

describe("explicit provider credential resolution", () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "goppi-credential-test-"))
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it("normalizes only the exact credential shape under the declared variable name", () => {
    const normalized = normalizeLocalProviderCredential({ [ENV]: "dummy-private-token" }, ENV)
    expect(normalized).toEqual({ [ENV]: "dummy-private-token" })
    expect(Object.isFrozen(normalized)).toBe(true)
    for (const invalid of [
      {},
      { [OTHER_ENV]: "dummy-private-token" },
      { [ENV]: "dummy-private-token", EXTRA: "private-extra-canary" },
      { [ENV]: " dummy-private-token" },
    ]) {
      const error = (() => {
        try {
          normalizeLocalProviderCredential(invalid, ENV)
          return undefined
        } catch (cause) {
          return cause
        }
      })()
      expect(error).toMatchObject({ code: expect.stringMatching(/^PROVIDER_/u) })
      expect(JSON.stringify(error)).not.toContain("private")
    }
  })

  it("never resolves under a name the plan did not declare", () => {
    const refusal = (name: string) =>
      (() => {
        try {
          normalizeLocalProviderCredential({ [name]: "dummy-private-token" }, name)
          return undefined
        } catch (cause) {
          return cause
        }
      })()
    for (const name of ["PATH", "DOCKER_HOST", "HOME", "lowercase", "", "1BAD"]) {
      expect(refusal(name)).toMatchObject({ code: "PROVIDER_ENV_INVALID" })
    }
    // A key present under another declared name is not picked up.
    expect(
      (() => {
        try {
          normalizeLocalProviderCredential({ [OTHER_ENV]: "dummy-private-token" }, ENV)
          return undefined
        } catch (cause) {
          return cause
        }
      })(),
    ).toMatchObject({ code: "PROVIDER_CREDENTIAL_MISSING" })
  })

  it("reads the declared variable from the protected project env file with native dotenv parsing", async () => {
    await writeFile(join(root, ".env"), `${ENV}="dummy-file-token"\n`, { mode: 0o600 })
    expect(
      await resolveLocalProviderCredential({
        projectRoot: root,
        environment: {},
        credentialEnvName: ENV,
      }),
    ).toEqual({
      [ENV]: "dummy-file-token",
    })
  })

  it("uses the supplied process credential without reading project env", async () => {
    await symlink("missing-target", join(root, ".env"))
    expect(
      await resolveLocalProviderCredential({
        projectRoot: root,
        environment: { [ENV]: "dummy-process-token", UNRELATED_KEY: "unrelated" },
        credentialEnvName: ENV,
      }),
    ).toEqual({ [ENV]: "dummy-process-token" })
  })

  it.each([undefined, "", "configured", " configured ", "configured\t", "\u00a0configured\u00a0"])(
    "rejects missing or sanitized keys: %s",
    async (key) => {
      await expect(
        resolveLocalProviderCredential({
          projectRoot: root,
          environment: { [ENV]: key },
          credentialEnvName: ENV,
        }),
      ).rejects.toMatchObject({ code: "PROVIDER_CREDENTIAL_MISSING" })
    },
  )

  it.each([" dummy-token", "dummy-token ", "dummy-token\t"])(
    "rejects padded process credentials without exposing their value",
    async (key) => {
      const error = await resolveLocalProviderCredential({
        projectRoot: root,
        environment: { [ENV]: key },
        credentialEnvName: ENV,
      }).catch((cause: unknown) => cause)
      expect(error).toMatchObject({ code: "PROVIDER_ENV_INVALID" })
      expect(JSON.stringify(error)).not.toContain("dummy-token")
      expect(error).not.toHaveProperty("cause")
    },
  )

  it("applies the same validation to quoted dotenv values", async () => {
    await writeFile(join(root, ".env"), `${ENV}=" configured "\n`, { mode: 0o600 })
    await expect(
      resolveLocalProviderCredential({
        projectRoot: root,
        environment: {},
        credentialEnvName: ENV,
      }),
    ).rejects.toMatchObject({ code: "PROVIDER_CREDENTIAL_MISSING" })
    await writeFile(join(root, ".env"), `${ENV}=" dummy-token "\n`, { mode: 0o600 })
    await expect(
      resolveLocalProviderCredential({
        projectRoot: root,
        environment: {},
        credentialEnvName: ENV,
      }),
    ).rejects.toMatchObject({ code: "PROVIDER_ENV_INVALID" })
  })

  it("refuses a key too short for the leak scan to find, without its value", async () => {
    // One character short of the scan's minimum (16), however it reaches Goppi.
    const short = "goppi-key-15chr"
    expect(short).toHaveLength(15)
    await writeFile(join(root, ".env"), `${ENV}=${short}\n`, { mode: 0o600 })
    for (const resolve of [
      async () => normalizeLocalProviderCredential({ [ENV]: short }, ENV),
      () =>
        resolveLocalProviderCredential({
          projectRoot: root,
          environment: { [ENV]: short },
          credentialEnvName: ENV,
        }),
      () =>
        resolveLocalProviderCredential({
          projectRoot: root,
          environment: {},
          credentialEnvName: ENV,
        }),
    ]) {
      const error = await resolve().catch((cause: unknown) => cause)
      expect(error).toMatchObject({ code: "PROVIDER_CREDENTIAL_TOO_SHORT" })
      expect(JSON.stringify(error)).not.toContain(short)
      expect(error).not.toHaveProperty("cause")
    }
    expect(normalizeLocalProviderCredential({ [ENV]: `${short}x` }, ENV)).toEqual({
      [ENV]: `${short}x`,
    })
  })

  it("refuses a declared name that is not a valid credential variable", async () => {
    await expect(
      resolveLocalProviderCredential({
        projectRoot: root,
        environment: {},
        credentialEnvName: "PATH",
      }),
    ).rejects.toMatchObject({ code: "PROVIDER_ENV_INVALID" })
  })

  it.each(["readable", "hardlink", "symlink", "oversized", "invalid_utf8"])(
    "rejects unsafe private env material: %s",
    async (kind) => {
      const path = join(root, ".env")
      await writeFile(path, `${ENV}=dummy-canary\n`, { mode: 0o600 })
      if (kind === "readable") await chmod(path, 0o644)
      if (kind === "hardlink") await link(path, join(root, "linked"))
      if (kind === "symlink") {
        await rm(path)
        await writeFile(join(root, "target"), `${ENV}=dummy-canary`, { mode: 0o600 })
        await symlink("target", path)
      }
      if (kind === "oversized") await writeFile(path, "x".repeat(65_537))
      if (kind === "invalid_utf8") await writeFile(path, Buffer.from([0xff, 0xfe]))
      const error = await resolveLocalProviderCredential({
        projectRoot: root,
        environment: {},
        credentialEnvName: ENV,
      }).catch((cause: unknown) => cause)
      expect(error).toMatchObject({ code: "PROVIDER_ENV_INVALID" })
      expect(JSON.stringify(error)).not.toContain("dummy-canary")
      expect(error).not.toHaveProperty("cause")
    },
  )
})
