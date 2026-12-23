import { execFileSync } from "node:child_process"
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"

import { resolveProjectArtifactPath } from "../../src/project/artifacts.js"
import { temporaryDirectory } from "../support/temporary-directory.js"

const ownerFault = vi.hoisted(() => ({ path: undefined as string | undefined, uid: 0 }))
const openFault = vi.hoisted(() => ({ path: undefined as string | undefined }))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    lstat: (async (
      path: Parameters<typeof actual.lstat>[0],
      options?: Parameters<typeof actual.lstat>[1],
    ) => {
      if (ownerFault.path !== undefined && String(path) === ownerFault.path) {
        return {
          isDirectory: () => true,
          isFile: () => false,
          isSymbolicLink: () => false,
          uid: ownerFault.uid,
          mode: 0o700,
        }
      }
      return actual.lstat(path, options)
    }) as typeof actual.lstat,
    open: (async (...args: Parameters<typeof actual.open>) => {
      const [path] = args
      if (openFault.path !== undefined && String(path) === openFault.path) {
        const error = new Error("EACCES: permission denied, open") as NodeJS.ErrnoException
        error.code = "EACCES"
        throw error
      }
      return actual.open(...args)
    }) as typeof actual.open,
  }
})

describe("private namespace directory remediation", () => {
  it("does not suggest chmod for a spec segment that is a file, not a directory", async () => {
    // Given: `.goppi/fileseg` is a private FILE, not a directory (an ENOTDIR case)
    const root = await temporaryDirectory("goppi-remediation-file-")
    await mkdir(join(root, ".goppi"), { mode: 0o700 })
    await writeFile(join(root, ".goppi/fileseg"), "x", { mode: 0o600 })

    // When
    const rejection: unknown = await resolveProjectArtifactPath(
      root,
      ".goppi/fileseg/x.json",
    ).catch((cause: unknown) => cause)

    // Then: no chmod suggestion -- chmod cannot turn a file into a directory
    expect(rejection).toMatchObject({ code: "PATH_INVALID" })
    const remediation = remediationOf(rejection)
    expect(remediation).toBeDefined()
    expect(remediation).not.toContain("chmod")
    expect(remediation).not.toContain("mode")
    expect(remediation).toContain("is not a directory")
  })

  it("still suggests chmod for a real mode mismatch (regression)", async () => {
    // Given
    const root = await temporaryDirectory("goppi-remediation-mode-")
    await mkdir(join(root, ".goppi"), { mode: 0o700 })
    await mkdir(join(root, ".goppi/examples"), { mode: 0o755 })

    // When
    const rejection: unknown = await resolveProjectArtifactPath(
      root,
      ".goppi/examples/spec.json",
    ).catch((cause: unknown) => cause)

    // Then
    expect(rejection).toMatchObject({ code: "PATH_INVALID" })
    const remediation = remediationOf(rejection)
    expect(remediation).toContain("found mode 0755, required 0700")
    expect(remediation).toContain("chmod 700 '.goppi/examples'")
  })

  it("gives an ownership message, not a chmod suggestion, when the segment is owned by someone else", async () => {
    // Given: the real refusal is a mode mismatch, but a fresh lstat (mocked here in place of an
    // unreachable real chown to another uid) reports a different owner -- the ownership message
    // must win, because a chmod by this user cannot fix another user's directory.
    const root = await temporaryDirectory("goppi-remediation-owner-")
    await mkdir(join(root, ".goppi"), { mode: 0o700 })
    const segmentPath = join(root, ".goppi/examples")
    await mkdir(segmentPath, { mode: 0o755 })
    // resolveProjectArtifactPath canonicalizes the root (realpath) before building segment
    // paths, so the fault must match on that same canonical spelling.
    ownerFault.path = join(await realpath(root), ".goppi/examples")
    ownerFault.uid = 424242

    try {
      // When
      const rejection: unknown = await resolveProjectArtifactPath(
        root,
        ".goppi/examples/spec.json",
      ).catch((cause: unknown) => cause)

      // Then
      expect(rejection).toMatchObject({ code: "PATH_INVALID" })
      const remediation = remediationOf(rejection)
      expect(remediation).toBeDefined()
      expect(remediation).not.toContain("chmod")
      expect(remediation).toContain("owned by uid 424242")
      expect(remediation).toContain("chown")
    } finally {
      ownerFault.path = undefined
    }
  })

  it("falls back to the generic remediation when an already-0700 directory still refuses (e.g. EACCES on open)", async () => {
    // Given: the directory is exactly what verifyPrivateDirectory demands -- 0700, owned by
    // this process -- yet the real check still refuses (simulated: `open` itself throws EACCES,
    // as an ACL or extended attribute might cause on a real host). Nothing here can identify a
    // fixable cause, so there must be no chmod suggestion and no claim about a mode mismatch --
    // "found mode 0700, required 0700" would send the user in an unresolvable loop.
    const root = await temporaryDirectory("goppi-remediation-eacces-")
    await mkdir(join(root, ".goppi"), { mode: 0o700 })
    const segmentPath = join(root, ".goppi/examples")
    await mkdir(segmentPath, { mode: 0o700 })
    // resolveProjectArtifactPath canonicalizes the root (realpath) before building segment
    // paths, so the fault must match on that same canonical spelling.
    openFault.path = join(await realpath(root), ".goppi/examples")

    try {
      // When
      const rejection: unknown = await resolveProjectArtifactPath(
        root,
        ".goppi/examples/spec.json",
      ).catch((cause: unknown) => cause)

      // Then
      expect(rejection).toMatchObject({ code: "PATH_INVALID" })
      expect(remediationOf(rejection)).toBeUndefined()
    } finally {
      openFault.path = undefined
    }
  })

  it("names the path relative to the project root, never the private absolute filesystem path", async () => {
    // Given
    const root = await temporaryDirectory("goppi-remediation-relative-")
    // Only the last segment is wrong: recursive mkdir applies `mode` just to the leaf it
    // creates, so each ancestor is made private explicitly and only "better" is left open.
    await mkdir(join(root, ".goppi"), { mode: 0o700 })
    await mkdir(join(root, ".goppi/examples"), { mode: 0o700 })
    await mkdir(join(root, ".goppi/examples/local"), { mode: 0o700 })
    await mkdir(join(root, ".goppi/examples/local/better"), { mode: 0o755 })

    // When
    const rejection: unknown = await resolveProjectArtifactPath(
      root,
      ".goppi/examples/local/better/evalset-authoring.json",
    ).catch((cause: unknown) => cause)

    // Then
    const remediation = remediationOf(rejection)
    expect(remediation).toBeDefined()
    expect(remediation).toContain(".goppi/examples/local/better")
    expect(remediation).not.toContain(root)
    expect(remediation).not.toContain(tmpdir())
  })

  it("safely quotes a directory name with shell metacharacters: no injection, and the command works", async () => {
    // Given: a directory name that would run an extra command if copy-pasted unquoted
    const root = await temporaryDirectory("goppi-remediation-quote-")
    const canaryName = "PWNED_MARKER"
    const canary = join(root, canaryName)
    // No "/" in the payload: a directory NAME cannot contain one, so the injection attempt
    // must be expressible purely in metacharacters a shell -- not mkdir -- would interpret.
    const trickyName = `exa'mple;touch ${canaryName};echo`
    await mkdir(join(root, ".goppi"), { mode: 0o700 })
    const trickyDirectory = join(root, ".goppi", trickyName)
    await mkdir(trickyDirectory, { mode: 0o755 })
    await mkdir(join(trickyDirectory, "leaf"), { mode: 0o700 })
    await writeFile(join(trickyDirectory, "leaf/spec.json"), "{}\n", { mode: 0o600 })

    // When
    const rejection: unknown = await resolveProjectArtifactPath(
      root,
      `.goppi/${trickyName}/leaf/spec.json`,
    ).catch((cause: unknown) => cause)
    const remediation = remediationOf(rejection)
    expect(remediation).toBeDefined()
    const match = /run: (chmod 700 .+)$/.exec(remediation as string)
    expect(match).not.toBeNull()
    const command = (match as RegExpExecArray)[1] as string

    // Then: running the exact suggested command in a real shell must not execute the smuggled
    // `touch`, and must actually make the tricky directory private.
    execFileSync("sh", ["-c", command], { cwd: root })
    await expect(lstat(canary)).rejects.toMatchObject({ code: "ENOENT" })
    expect((await lstat(trickyDirectory)).mode & 0o777).toBe(0o700)
  })
})

function remediationOf(rejection: unknown): string | undefined {
  const context = (rejection as { context?: unknown } | undefined)?.context
  if (typeof context !== "object" || context === null || !("remediation" in context)) {
    return undefined
  }
  const remediation = context.remediation
  return typeof remediation === "string" ? remediation : undefined
}
