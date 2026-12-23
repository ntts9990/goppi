import { access, mkdir } from "node:fs/promises"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { executeSecureProcess } from "../../src/runtime/secure-executor.js"
import { createTrustedFixtureAuthority } from "../../src/security/execution-authority.js"
import { temporaryDirectory } from "../support/temporary-directory.js"

describe("secure Git metadata audit", () => {
  it("refuses an obfuscated destructive Git construction before child spawn", async () => {
    // Given
    const root = await temporaryDirectory("goppi-secure-git-")
    await mkdir(join(root, "harness"))
    const marker = join(root, "spawned")
    const script = [
      `require("node:fs").writeFileSync(${JSON.stringify(marker)},"spawned")`,
      "const command=['g','it'].join('')",
      "const action=['re','set'].join('')",
      "require('node:child_process').spawnSync(command,[action,'--hard'])",
    ].join(";")
    const expiresAtUnixMs = Date.now() + 30_000
    const authority = await createTrustedFixtureAuthority({
      operation: "fixture",
      runId: "run-reflog",
      root,
      cwdRelativePath: "harness",
      executable: process.execPath,
      argv: ["-e", script],
      input: "",
      configDigest: "sha256:reflog",
      protectedRelativePaths: [],
      expiresAtUnixMs,
    })

    // When
    const result = await executeSecureProcess({
      executable: process.execPath,
      argv: ["-e", script],
      root,
      cwdRelativePath: "harness",
      harnessRelativePath: "harness",
      protectedRelativePaths: [],
      executionMode: "trusted_fixture",
      operation: "fixture",
      runId: "run-reflog",
      configDigest: "sha256:reflog",
      authorityExpiresAtUnixMs: expiresAtUnixMs,
      authority,
      timeoutMs: 5_000,
      outputLimitBytes: 1_024,
      environment: {},
      environmentAllowlist: [],
    })

    // Then
    expect(result).toEqual({ kind: "refused", code: "ISOLATED_EXECUTION_UNAVAILABLE" })
    await expect(access(marker)).rejects.toBeDefined()
  })
})
