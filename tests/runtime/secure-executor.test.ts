import { access, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"

import { describe, expect, it } from "vitest"

import {
  createTrustedFixtureExecutionPort,
  executeSecureProcess,
} from "../../src/runtime/secure-executor.js"
import { probeVerifiedIsolationAuthority } from "../../src/security/capabilities.js"
import { createTrustedFixtureAuthority } from "../../src/security/execution-authority.js"
import { temporaryDirectory } from "../support/temporary-directory.js"

describe("executeSecureProcess", () => {
  it("refuses live execution before spawn when verified isolation is absent", async () => {
    // Given
    const root = await temporaryDirectory("goppi-secure-")
    await mkdir(join(root, "harness"))
    const marker = join(root, "spawned")
    const expiresAtUnixMs = Date.now() + 30_000

    // When
    const result = await executeSecureProcess({
      executable: process.execPath,
      argv: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)},'yes')`],
      root,
      cwdRelativePath: "harness",
      harnessRelativePath: "harness",
      protectedRelativePaths: ["evalset"],
      executionMode: "live",
      operation: "runner",
      runId: "run-live",
      configDigest: "sha256:live",
      authorityExpiresAtUnixMs: expiresAtUnixMs,
      authority: await probeVerifiedIsolationAuthority({
        root,
        executable: process.execPath,
        protectedRelativePaths: ["evalset"],
      }),
      timeoutMs: 1_000,
      outputLimitBytes: 1_024,
      environment: {},
      environmentAllowlist: [],
    })

    // Then
    expect(result).toEqual({ kind: "refused", code: "ISOLATED_EXECUTION_UNAVAILABLE" })
    await expect(access(marker)).rejects.toBeDefined()
  })

  it("refuses a destructive Git request before spawn when isolation is unavailable", async () => {
    // Given
    const root = await temporaryDirectory("goppi-secure-")
    await mkdir(join(root, "harness"))
    const expiresAtUnixMs = Date.now() + 30_000
    const script = "require('node:child_process').spawnSync('git',['reset','--hard'])"
    const authority = await createTrustedFixtureAuthority({
      operation: "fixture",
      runId: "run-git",
      root,
      cwdRelativePath: "harness",
      executable: process.execPath,
      argv: ["-e", script],
      input: "",
      configDigest: "sha256:git",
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
      runId: "run-git",
      configDigest: "sha256:git",
      authorityExpiresAtUnixMs: expiresAtUnixMs,
      authority,
      timeoutMs: 1_000,
      outputLimitBytes: 1_024,
      environment: {},
      environmentAllowlist: [],
    })

    // Then
    expect(result).toEqual({ kind: "refused", code: "ISOLATED_EXECUTION_UNAVAILABLE" })
  })

  it("refuses before a fixture can write outside both the root and harness", async () => {
    // Given
    const root = await temporaryDirectory("goppi-secure-")
    await mkdir(join(root, "harness"))
    const outsideRoot = await temporaryDirectory("goppi-secure-outside-")
    const outsideHarnessMarker = join(root, "outside-harness.txt")
    const outsideRootMarker = join(outsideRoot, "outside-root.txt")
    const expiresAtUnixMs = Date.now() + 30_000
    const argv = [
      "-e",
      [
        "const fs=require('node:fs')",
        `fs.writeFileSync(${JSON.stringify(outsideHarnessMarker)},'evidence')`,
        `fs.writeFileSync(${JSON.stringify(outsideRootMarker)},'evidence')`,
      ].join(";"),
    ]
    const authority = await createTrustedFixtureAuthority({
      operation: "fixture",
      runId: "run-outside",
      root,
      cwdRelativePath: "harness",
      executable: process.execPath,
      argv,
      input: "",
      configDigest: "sha256:outside",
      protectedRelativePaths: [],
      expiresAtUnixMs,
    })

    // When
    const result = await executeSecureProcess({
      executable: process.execPath,
      argv,
      root,
      cwdRelativePath: "harness",
      harnessRelativePath: "harness",
      protectedRelativePaths: [],
      executionMode: "trusted_fixture",
      operation: "fixture",
      runId: "run-outside",
      configDigest: "sha256:outside",
      authorityExpiresAtUnixMs: expiresAtUnixMs,
      authority,
      timeoutMs: 5_000,
      outputLimitBytes: 1_024,
      environment: {},
      environmentAllowlist: [],
    })

    // Then
    expect(result).toEqual({ kind: "refused", code: "ISOLATED_EXECUTION_UNAVAILABLE" })
    await expect(access(outsideHarnessMarker)).rejects.toBeDefined()
    await expect(access(outsideRootMarker)).rejects.toBeDefined()
  })

  it("rejects a caller-forged authority before spawn", async () => {
    // Given
    const root = await temporaryDirectory("goppi-secure-")
    await mkdir(join(root, "harness"))
    const marker = join(root, "spawned")
    const expiresAtUnixMs = Date.now() + 30_000

    // When
    const result = await executeSecureProcess({
      executable: process.execPath,
      argv: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)},'yes')`],
      root,
      cwdRelativePath: "harness",
      harnessRelativePath: "harness",
      protectedRelativePaths: [],
      executionMode: "live",
      operation: "runner",
      runId: "run-forged",
      configDigest: "sha256:forged",
      authorityExpiresAtUnixMs: expiresAtUnixMs,
      authority: { kind: "ready", isolation: "container" },
      timeoutMs: 1_000,
      outputLimitBytes: 1_024,
      environment: {},
      environmentAllowlist: [],
    })

    // Then
    expect(result).toEqual({ kind: "refused", code: "INVALID_EXECUTION_AUTHORITY" })
    await expect(access(marker)).rejects.toBeDefined()
  })

  it("does not let trusted fixture authority read protected material", async () => {
    // Given
    const root = await temporaryDirectory("goppi-secure-")
    await mkdir(join(root, "harness"))
    await mkdir(join(root, "evalset"))
    const marker = join(root, "spawned")
    const expiresAtUnixMs = Date.now() + 30_000

    // When
    const create = createTrustedFixtureAuthority({
      operation: "fixture",
      runId: "run-protected",
      root,
      cwdRelativePath: "harness",
      executable: process.execPath,
      argv: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)},'yes')`],
      input: "",
      configDigest: "sha256:protected",
      protectedRelativePaths: ["evalset"],
      expiresAtUnixMs,
    })

    // Then
    await expect(create).rejects.toMatchObject({ code: "PROTECTED_PATH_ACCESS" })
    await expect(access(marker)).rejects.toBeDefined()
  })

  it("exposes a single-use guarded fixture execution port", async () => {
    // Given
    const root = await temporaryDirectory("goppi-port-")
    await mkdir(join(root, "harness"))
    const firstMarker = join(root, "harness", "first")
    const secondMarker = join(root, "harness", "second")
    const execute = await createTrustedFixtureExecutionPort({
      operation: "runner",
      runId: "run-port",
      configDigest: "sha256:port",
      root,
      cwdRelativePath: "harness",
      harnessRelativePath: "harness",
    })

    // When
    const first = await execute({
      executable: process.execPath,
      argv: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(firstMarker)},'yes')`],
      timeoutMs: 5_000,
      outputLimitBytes: 1_024,
      environment: {},
      environmentAllowlist: [],
    })
    const second = await execute({
      executable: process.execPath,
      argv: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(secondMarker)},'yes')`],
      timeoutMs: 5_000,
      outputLimitBytes: 1_024,
      environment: {},
      environmentAllowlist: [],
    })

    // Then
    expect(first).toEqual({ kind: "refused", code: "ISOLATED_EXECUTION_UNAVAILABLE" })
    expect(second).toEqual({ kind: "refused", code: "INVALID_EXECUTION_AUTHORITY" })
    await expect(access(firstMarker)).rejects.toBeDefined()
    await expect(access(secondMarker)).rejects.toBeDefined()
  })

  it.each([
    ["the shared temporary directory", tmpdir()],
    ["a directory outside the temporary directory", dirname(tmpdir())],
  ])("refuses a fixture port rooted at %s", async (_label, root) => {
    // Given
    const harness = relative(root, await temporaryDirectory("goppi-port-root-"))

    // When
    const create = createTrustedFixtureExecutionPort({
      operation: "runner",
      runId: "run-untrusted-root",
      configDigest: "sha256:untrusted-root",
      root,
      cwdRelativePath: harness,
      harnessRelativePath: harness,
    })

    // Then
    await expect(create).rejects.toMatchObject({ code: "UNTRUSTED_FIXTURE_ROOT" })
  })
})
