import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { writeImmutableProjectJson } from "../../src/project/immutable-artifacts.js"
import * as filesystem from "../../src/project/private-filesystem.js"
import type { ProposalArtifact } from "../../src/proposals/contracts.js"
import { loadStoredProposal } from "../../src/proposals/load.js"
import { createImportedProposalProvider } from "../../src/proposals/providers.js"
import { proposeReviewArtifact } from "../../src/proposals/service.js"
import { createFileProposalStore, type ProposalStore } from "../../src/proposals/store.js"
import { createProposalRequest, importedOutput } from "./fixtures.js"

const roots = new Set<string>()

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all([...roots].map((root) => rm(root, { force: true, recursive: true })))
  roots.clear()
})

describe("proposal immutable storage", () => {
  it("maps publication failures to a stable error without leaking the underlying cause", async () => {
    const root = await temporaryRoot("write-failure")
    const artifact = await captureProposalArtifact()
    vi.spyOn(filesystem, "publishPrivateFileNoReplace").mockRejectedValueOnce(
      new Error(`${root}: private-filesystem-cause-canary`),
    )
    const error = await createFileProposalStore(root)
      .put(artifact)
      .catch((cause: unknown) => cause)
    expect(error).toMatchObject({ code: "STORE_WRITE_FAILED" })
    expect(error).not.toHaveProperty("cause")
    expect(renderError(error)).not.toContain(root)
    expect(renderError(error)).not.toContain("private-filesystem-cause-canary")
  })

  it("redacts malformed private JSON from parser failures", async () => {
    const root = await temporaryRoot("parse-failure")
    const artifact = await captureProposalArtifact()
    const stored = await createFileProposalStore(root).put(artifact)
    await writeFile(stored.artifactPath, "private-json-parser-canary")
    const error = await loadStoredProposal(root, artifact.content_digest).catch(
      (cause: unknown) => cause,
    )
    expect(error).toMatchObject({ code: "IMMUTABLE_CONFLICT" })
    expect(error).not.toHaveProperty("cause")
    expect(renderError(error)).not.toContain("private-json-parser-canary")
  })

  it("publishes canonical private bytes at the stable digest paths", async () => {
    const root = await temporaryRoot("fresh")
    const artifact = await captureProposalArtifact()
    const digestName = artifact.content_digest.slice("sha256:".length)

    const stored = await createFileProposalStore(root).put(artifact)
    const canonicalRoot = await realpath(root)

    expect(stored).toEqual({
      artifactPath: join(canonicalRoot, ".goppi", "proposals", `${digestName}.json`),
      diffPath: join(canonicalRoot, ".goppi", "proposals", `${digestName}.diff`),
    })
    expect(await readFile(stored.artifactPath, "utf8")).toBe(`${canonicalJson(artifact)}\n`)
    expect(await readFile(stored.diffPath, "utf8")).toBe(artifact.unified_diff)
    await expectPrivateFile(stored.artifactPath)
    await expectPrivateFile(stored.diffPath)
    expect((await stat(dirname(stored.artifactPath))).mode & 0o777).toBe(0o700)
  })

  it("reuses the same inodes on exact retry and reopens through a fresh store", async () => {
    const root = await temporaryRoot("retry")
    const artifact = await captureProposalArtifact()
    const first = await createFileProposalStore(root).put(artifact)
    const before = await Promise.all([stat(first.artifactPath), stat(first.diffPath)])

    const second = await createFileProposalStore(root).put(artifact)
    const after = await Promise.all([stat(second.artifactPath), stat(second.diffPath)])

    expect(after.map(({ dev, ino }) => ({ dev, ino }))).toEqual(
      before.map(({ dev, ino }) => ({ dev, ino })),
    )
    await expect(loadStoredProposal(root, artifact.content_digest)).resolves.toEqual(artifact)
  })

  it("preflights a conflicting diff before creating the first JSON member", async () => {
    const root = await temporaryRoot("later-conflict")
    const artifact = await captureProposalArtifact()
    const paths = proposalPaths(root, artifact)
    await mkdir(dirname(paths.diff), { recursive: true, mode: 0o700 })
    await writeFile(paths.diff, "conflicting-diff-private-canary\n", { mode: 0o600 })

    await expect(createFileProposalStore(root).put(artifact)).rejects.toMatchObject({
      code: "IMMUTABLE_CONFLICT",
    })
    await expect(lstat(paths.json)).rejects.toMatchObject({ code: "ENOENT" })
    expect(await readFile(paths.diff, "utf8")).toBe("conflicting-diff-private-canary\n")
  })

  it("refuses an incomplete valid prefix until an exact retry completes it", async () => {
    const root = await temporaryRoot("prefix")
    const artifact = await captureProposalArtifact()
    const relativeJson = `.goppi/proposals/${artifact.content_digest.slice("sha256:".length)}.json`
    await writeImmutableProjectJson(root, relativeJson, artifact)

    await expect(loadStoredProposal(root, artifact.content_digest)).rejects.toMatchObject({
      code: "IMMUTABLE_CONFLICT",
    })

    await createFileProposalStore(root).put(artifact)
    await expect(loadStoredProposal(root, artifact.content_digest)).resolves.toEqual(artifact)
  })

  it("rejects tampered bytes without replacing them", async () => {
    const artifact = await captureProposalArtifact()
    const tamperRoot = await temporaryRoot("tamper")
    const tamperPaths = proposalPaths(tamperRoot, artifact)
    await mkdir(dirname(tamperPaths.diff), { recursive: true, mode: 0o700 })
    await writeFile(tamperPaths.diff, "tampered-private-canary\n", { mode: 0o600 })
    await expect(createFileProposalStore(tamperRoot).put(artifact)).rejects.toMatchObject({
      code: "IMMUTABLE_CONFLICT",
    })
    expect(await readFile(tamperPaths.diff, "utf8")).toBe("tampered-private-canary\n")
  })

  it("rejects widened permissions without repairing them", async () => {
    const artifact = await captureProposalArtifact()
    const modeRoot = await temporaryRoot("mode")
    const stored = await createFileProposalStore(modeRoot).put(artifact)
    await chmod(stored.diffPath, 0o644)
    await expect(createFileProposalStore(modeRoot).put(artifact)).rejects.toMatchObject({
      code: "STORE_PATH_REJECTED",
    })
    expect((await stat(stored.diffPath)).mode & 0o777).toBe(0o644)
  })

  it("rejects a symlinked member without reading through or modifying its referent", async () => {
    const root = await temporaryRoot("symlink")
    const outside = await temporaryRoot("symlink-outside")
    const artifact = await captureProposalArtifact()
    const paths = proposalPaths(root, artifact)
    const referent = join(outside, "private-diff-canary")
    await mkdir(dirname(paths.diff), { recursive: true, mode: 0o700 })
    await writeFile(referent, artifact.unified_diff, { mode: 0o600 })
    await symlink(referent, paths.diff)

    await expect(createFileProposalStore(root).put(artifact)).rejects.toMatchObject({
      code: "STORE_PATH_REJECTED",
    })
    expect(await readFile(referent, "utf8")).toBe(artifact.unified_diff)
    expect((await lstat(paths.diff)).isSymbolicLink()).toBe(true)
    await expect(lstat(paths.json)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("redacts private paths and artifact bytes from storage errors", async () => {
    const root = await temporaryRoot("redaction-private-root-canary")
    const artifact = await captureProposalArtifact()
    const paths = proposalPaths(root, artifact)
    const privateCanary = "proposal-private-content-canary"
    await mkdir(dirname(paths.diff), { recursive: true, mode: 0o700 })
    await writeFile(paths.diff, `${privateCanary}\n`, { mode: 0o600 })

    const error = await createFileProposalStore(root)
      .put(artifact)
      .catch((cause: unknown) => cause)
    expect(error).toMatchObject({ code: "IMMUTABLE_CONFLICT" })
    expect(renderError(error)).not.toContain(root)
    expect(renderError(error)).not.toContain(privateCanary)
    expect(renderError(error)).not.toContain(artifact.unified_diff)
  })
})

async function captureProposalArtifact(): Promise<ProposalArtifact> {
  let captured: ProposalArtifact | undefined
  const captureStore: ProposalStore = {
    put: async (artifact) => {
      captured = artifact
      return { artifactPath: "captured.json", diffPath: "captured.diff" }
    },
  }
  const result = await proposeReviewArtifact({
    request: createProposalRequest(),
    provider: createImportedProposalProvider(importedOutput),
    store: captureStore,
  })
  if (result.kind !== "proposal" || captured === undefined) {
    throw new Error("proposal fixture did not produce an artifact")
  }
  return captured
}

async function temporaryRoot(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `goppi-proposal-storage-${label}-`))
  roots.add(root)
  return root
}

function proposalPaths(root: string, artifact: ProposalArtifact) {
  const digestName = artifact.content_digest.slice("sha256:".length)
  const directory = join(root, ".goppi", "proposals")
  return {
    json: join(directory, `${digestName}.json`),
    diff: join(directory, `${digestName}.diff`),
  }
}

async function expectPrivateFile(path: string): Promise<void> {
  const value = await stat(path)
  expect(value.isFile()).toBe(true)
  expect(value.nlink).toBe(1)
  expect(value.mode & 0o777).toBe(0o600)
  if (typeof process.geteuid === "function") expect(value.uid).toBe(process.geteuid())
}

function renderError(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const detail = "detail" in error ? String(error.detail) : ""
  const cause =
    error.cause instanceof Error ? `${error.cause.message} ${renderError(error.cause)}` : ""
  return `${error.name} ${error.message} ${detail} ${cause}`
}
