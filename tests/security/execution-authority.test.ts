import { mkdir } from "node:fs/promises"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"

import {
  claimExecutionAuthorityForInternalUse,
  consumeExecutionAuthority,
  createTrustedFixtureAuthority,
  type ExecutionAuthorityRequest,
  validateExecutionAuthorityForInternalUse,
} from "../../src/security/execution-authority.js"
import { temporaryDirectory } from "../support/temporary-directory.js"

describe("execution authority", () => {
  it("is bound to the exact operation content and is single-use", async () => {
    // Given
    const request = await fixtureRequest()
    const authority = await createTrustedFixtureAuthority(request)

    // When
    const mismatched = await consumeExecutionAuthority(authority, {
      ...request,
      runId: "another-run",
    })
    const bindingFailure = await consumeExecutionAuthority(authority, {
      ...request,
      executable: join(request.root, "missing-executable"),
    })
    const consumed = await consumeExecutionAuthority(authority, request)
    const reused = await consumeExecutionAuthority(authority, request)

    // Then
    expect(mismatched).toBeNull()
    expect(bindingFailure).toBeNull()
    expect(consumed).toBe(authority)
    expect(reused).toBeNull()
  })

  it("atomically grants exactly one of two concurrent valid claims", async () => {
    // Given
    const request = await fixtureRequest()
    const authority = await createTrustedFixtureAuthority(request)
    let arrivals = 0
    let releaseClaims: () => void = () => undefined
    let confirmBothValidated: () => void = () => undefined
    const claimsReleased = new Promise<void>((resolve) => {
      releaseClaims = resolve
    })
    const bothValidated = new Promise<void>((resolve) => {
      confirmBothValidated = resolve
    })
    const hooks = {
      afterValidation: async () => {
        arrivals += 1
        if (arrivals === 2) confirmBothValidated()
        await claimsReleased
      },
    }

    // When
    const claims = Promise.all([
      claimExecutionAuthorityForInternalUse(authority, request, hooks),
      claimExecutionAuthorityForInternalUse(authority, request, hooks),
    ])
    await bothValidated
    releaseClaims()
    const [first, second] = await claims
    const winner = [first, second].find((result) => result.status === "consumed")

    // Then
    expect([first.status, second.status].sort()).toEqual(["already_consumed", "consumed"])
    expect(winner).toMatchObject({ status: "consumed", authority, binding: authority.binding })
  })

  it("leaves the authority available after mismatch or binding failure", async () => {
    // Given
    const request = await fixtureRequest()
    const authority = await createTrustedFixtureAuthority(request)

    // When
    const mismatched = await claimExecutionAuthorityForInternalUse(authority, {
      ...request,
      runId: "another-run",
    })
    const bindingFailure = await claimExecutionAuthorityForInternalUse(authority, {
      ...request,
      executable: join(request.root, "missing-executable"),
    })
    const valid = await claimExecutionAuthorityForInternalUse(authority, request)

    // Then
    expect(mismatched).toEqual({ status: "rejected" })
    expect(bindingFailure).toEqual({ status: "rejected" })
    expect(valid).toMatchObject({ status: "consumed", authority, binding: authority.binding })
  })

  it("rechecks expiry immediately before the synchronous claim transition", async () => {
    // Given
    const request = await fixtureRequest()
    const authority = await createTrustedFixtureAuthority(request)
    const now = vi
      .spyOn(Date, "now")
      .mockReturnValueOnce(request.expiresAtUnixMs - 1)
      .mockReturnValueOnce(request.expiresAtUnixMs - 1)
      .mockReturnValue(request.expiresAtUnixMs)

    // When
    const expired = await claimExecutionAuthorityForInternalUse(authority, request)
    now.mockRestore()
    const validAfterClockRecovery = await claimExecutionAuthorityForInternalUse(authority, request)

    // Then
    expect(expired).toEqual({ status: "rejected" })
    expect(validAfterClockRecovery).toMatchObject({
      status: "consumed",
      authority,
      binding: authority.binding,
    })
  })

  it("validates exact binding without consuming the authority", async () => {
    // Given
    const request = await fixtureRequest()
    const authority = await createTrustedFixtureAuthority(request)

    // When
    const validated = await validateExecutionAuthorityForInternalUse(authority, request)
    const consumed = await consumeExecutionAuthority(authority, request)

    // Then
    expect(validated).toEqual({ status: "available", authority, binding: authority.binding })
    expect(consumed).toBe(authority)
  })

  it("refuses non-allowlisted fixture executables", async () => {
    // Given
    const request = await fixtureRequest()

    // When
    const create = createTrustedFixtureAuthority({ ...request, executable: "/usr/bin/git" })

    // Then
    await expect(create).rejects.toMatchObject({ code: "UNTRUSTED_FIXTURE_EXECUTABLE" })
  })

  it("canonicalizes repeated path separators in the authority binding", async () => {
    // Given
    const request = await fixtureRequest()
    const authority = await createTrustedFixtureAuthority({
      ...request,
      cwdRelativePath: "././harness//",
    })

    // When
    const consumed = await consumeExecutionAuthority(authority, request)

    // Then
    expect(consumed).toBe(authority)
  })

  it("refuses expired or excessively long fixture grants", async () => {
    // Given
    const request = await fixtureRequest()

    // When / Then
    await expect(
      createTrustedFixtureAuthority({ ...request, expiresAtUnixMs: Date.now() - 1 }),
    ).rejects.toMatchObject({ code: "INVALID_EXECUTION_EXPIRY" })
    await expect(
      createTrustedFixtureAuthority({ ...request, expiresAtUnixMs: Date.now() + 120_000 }),
    ).rejects.toMatchObject({ code: "INVALID_EXECUTION_EXPIRY" })
  })
})

async function fixtureRequest(): Promise<ExecutionAuthorityRequest> {
  const root = await temporaryDirectory("goppi-authority-")
  await mkdir(join(root, "harness"))
  return {
    operation: "runner",
    runId: "run-1",
    root,
    cwdRelativePath: "harness",
    executable: process.execPath,
    argv: ["-e", "process.exit(0)"],
    input: "",
    configDigest: "sha256:fixture",
    protectedRelativePaths: [],
    expiresAtUnixMs: Date.now() + 30_000,
  }
}
