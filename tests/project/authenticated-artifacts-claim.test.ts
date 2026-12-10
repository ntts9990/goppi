import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { expect, it, vi } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { claimAuthenticatedArtifact } from "../../src/project/authenticated-artifacts.js"

const key = new Uint8Array(32).fill(5)
const path = ".goppi/claims/owner.json"

function verify(input: unknown, material: Uint8Array) {
  if (material.length !== 32 || typeof input !== "object" || input === null)
    throw new Error("INVALID_CLAIM")
  const value = Reflect.get(input, "value")
  if (typeof value !== "string") throw new Error("INVALID_CLAIM")
  return { schema: "claim-test", value }
}

it("publishes only the verifier return and never treats occupied bytes as a fresh claim", async () => {
  const root = await mkdtemp(join(tmpdir(), "goppi-claim-owner-"))
  try {
    const verifier = vi.fn(verify)
    expect(
      await claimAuthenticatedArtifact(root, path, verifier, key, {
        value: "first",
        unverified_input: "discard me",
      }),
    ).toBe("claimed")
    expect(verifier).toHaveBeenCalledTimes(1)
    const target = join(root, path)
    const original = await readFile(target, "utf8")
    expect(original).toBe(`${canonicalJson({ schema: "claim-test", value: "first" })}\n`)
    expect((await stat(target)).mode & 0o777).toBe(0o600)
    expect(await claimAuthenticatedArtifact(root, path, verifier, key, { value: "second" })).toBe(
      "existing",
    )
    expect(verifier).toHaveBeenCalledTimes(2)
    expect(await readFile(target, "utf8")).toBe(original)

    await writeFile(target, "{not-json\n")
    expect(await claimAuthenticatedArtifact(root, path, verifier, key, { value: "third" })).toBe(
      "existing",
    )
    expect(verifier).toHaveBeenCalledTimes(3)
    expect(await readFile(target, "utf8")).toBe("{not-json\n")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it("validates before touching storage and elects exactly one concurrent claimant", async () => {
  const root = await mkdtemp(join(tmpdir(), "goppi-claim-race-"))
  try {
    await expect(claimAuthenticatedArtifact(root, path, verify, key, { value: 3 })).rejects.toThrow(
      "INVALID_CLAIM",
    )
    await expect(stat(join(root, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        claimAuthenticatedArtifact(root, path, verify, key, { value: `claim-${index}` }),
      ),
    )
    expect(results.filter((result) => result === "claimed")).toHaveLength(1)
    expect(results.filter((result) => result === "existing")).toHaveLength(7)
    const winner = JSON.parse(await readFile(join(root, path), "utf8")) as {
      schema: string
      value: string
    }
    expect(winner.schema).toBe("claim-test")
    expect(winner.value).toMatch(/^claim-[0-7]$/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
