import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"
import { z } from "zod"

import { LocalAaError } from "../../../src/application/local-aa/errors.js"
import {
  readAuthenticatedArtifact,
  writeAuthenticatedArtifact,
} from "../../../src/application/local-aa/store.js"
import {
  ProjectArtifactTooLargeError,
  ProjectReadBudgetExceededError,
} from "../../../src/project/artifacts.js"
import { ProjectError } from "../../../src/project/errors.js"

const KEY = new Uint8Array(32)
const PATH = ".goppi/records/one.json"
const schema = z.object({ value: z.number() })
const roots: string[] = []
const budget = () => ({ remainingBytes: 4096 })
const verify = (value: unknown) => schema.parse(value)

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture(text?: string) {
  const root = await mkdtemp(join(tmpdir(), "goppi-authenticated-artifact-"))
  roots.push(root)
  if (text !== undefined) {
    await mkdir(dirname(join(root, PATH)), { recursive: true, mode: 0o700 })
    await writeFile(join(root, PATH), text, { mode: 0o600 })
  }
  return root
}

describe("authenticated artifact storage behavior", () => {
  it("returns absent before invoking the verifier or inspecting its key", async () => {
    const root = await fixture()
    const verifier = vi.fn(verify)
    const remaining = budget()
    await expect(
      readAuthenticatedArtifact(root, PATH, schema, verifier, new Uint8Array(0), {
        maxBytes: 128,
        budget: remaining,
      }),
    ).resolves.toBeUndefined()
    expect(verifier).not.toHaveBeenCalled()
    expect(remaining.remainingBytes).toBe(4096)
    expect(await readdir(root)).toEqual([])
  })

  it("validates the schema but gives raw read data to the verifier and returns its result", async () => {
    const root = await fixture('{"extra":true,"value":1}\n')
    const result = { value: 2 }
    const verifier = vi.fn(() => result)
    const remaining = budget()
    expect(
      await readAuthenticatedArtifact(root, PATH, schema.passthrough(), verifier, KEY, {
        maxBytes: 128,
        budget: remaining,
      }),
    ).toBe(result)
    expect(verifier).toHaveBeenCalledWith({ extra: true, value: 1 }, KEY)
    expect(remaining.remainingBytes).toBe(4096 - Buffer.byteLength('{"extra":true,"value":1}\n'))
  })

  it("rejects a lossy read before invoking its verifier", async () => {
    const root = await fixture('{"extra":true,"value":1}\n')
    const verifier = vi.fn(verify)
    await expect(
      readAuthenticatedArtifact(root, PATH, schema, verifier, KEY, {
        maxBytes: 128,
        budget: budget(),
      }),
    ).rejects.toMatchObject({ name: "LocalAaError", code: "LOCAL_AA_ARTIFACT_INVALID" })
    expect(verifier).not.toHaveBeenCalled()
  })

  it.each(['{"value":1}', '{"value": 1}\n', '{"value":1}\n\n'])(
    "rejects noncanonical bytes %j without invoking the verifier",
    async (text) => {
      const root = await fixture(text)
      const verifier = vi.fn(verify)
      await expect(
        readAuthenticatedArtifact(root, PATH, schema, verifier, KEY, {
          maxBytes: 128,
          budget: budget(),
        }),
      ).rejects.toMatchObject({ name: "LocalAaError", code: "LOCAL_AA_ARTIFACT_INVALID" })
      expect(verifier).not.toHaveBeenCalled()
    },
  )

  it("preserves parse, schema and verifier causes without exposing them as successful reads", async () => {
    const root = await fixture("invalid-json\n")
    const read = () =>
      readAuthenticatedArtifact(root, PATH, schema, verify, KEY, {
        maxBytes: 128,
        budget: budget(),
      })
    await expect(read()).rejects.toMatchObject({ cause: expect.any(SyntaxError) })
    await writeFile(join(root, PATH), '{"value":"wrong"}\n')
    await expect(read()).rejects.toMatchObject({ cause: expect.any(z.ZodError) })
    await writeFile(join(root, PATH), '{"value":1}\n')
    const cause = new Error("verifier rejected")
    await expect(
      readAuthenticatedArtifact(
        root,
        PATH,
        schema,
        () => {
          throw cause
        },
        KEY,
        {
          maxBytes: 128,
          budget: budget(),
        },
      ),
    ).rejects.toMatchObject({ name: "LocalAaError", code: "LOCAL_AA_ARTIFACT_INVALID", cause })
  })

  it("preserves an existing A/A invalid-artifact error by identity", async () => {
    const root = await fixture('{"value":1}\n')
    const cause = new LocalAaError("LOCAL_AA_ARTIFACT_INVALID", { artifact: "one" })
    await expect(
      readAuthenticatedArtifact(
        root,
        PATH,
        schema,
        () => {
          throw cause
        },
        KEY,
        {
          maxBytes: 128,
          budget: budget(),
        },
      ),
    ).rejects.toBe(cause)
  })

  it("validates key, schema, verifier and byte limit before creating storage", async () => {
    const root = await fixture()
    const verifier = vi.fn(verify)
    await expect(
      writeAuthenticatedArtifact(
        root,
        PATH,
        schema,
        verifier,
        new Uint8Array(1),
        128,
        { value: 1 },
        budget(),
      ),
    ).rejects.toMatchObject({ name: "LocalAaError", code: "LOCAL_AA_INPUT_INVALID" })
    expect(verifier).not.toHaveBeenCalled()
    await expect(
      writeAuthenticatedArtifact(
        root,
        PATH,
        schema,
        verifier,
        KEY,
        128,
        { value: "wrong" } as unknown as { value: number },
        budget(),
      ),
    ).rejects.toBeInstanceOf(z.ZodError)
    expect(verifier).not.toHaveBeenCalled()
    const cause = new Error("write verifier rejected")
    await expect(
      writeAuthenticatedArtifact(
        root,
        PATH,
        schema,
        () => {
          throw cause
        },
        KEY,
        128,
        { value: 1 },
        budget(),
      ),
    ).rejects.toBe(cause)
    await expect(
      writeAuthenticatedArtifact(root, PATH, schema, verifier, KEY, 1, { value: 1 }, budget()),
    ).rejects.toBeInstanceOf(ProjectArtifactTooLargeError)
    expect(await readdir(root)).toEqual([])
  })

  it("writes lossless values, ignores verifier return values, and keeps replay immutable and bounded", async () => {
    const root = await fixture()
    const verifier = vi.fn(() => ({ value: 99 }))
    const input = { value: 1 }
    const remaining = budget()
    const write = (value = input, readBudget = remaining) =>
      writeAuthenticatedArtifact(root, PATH, schema, verifier, KEY, 128, value, readBudget)
    await write()
    expect(verifier).toHaveBeenCalledWith({ value: 1 }, KEY)
    const bytes = '{"value":1}\n'
    expect(await readFile(join(root, PATH), "utf8")).toBe(bytes)
    expect(remaining.remainingBytes).toBe(4096)
    expect((await stat(join(root, PATH))).mode & 0o777).toBe(0o600)
    expect((await stat(dirname(join(root, PATH)))).mode & 0o777).toBe(0o700)
    await write()
    expect(remaining.remainingBytes).toBe(4096 - Buffer.byteLength(bytes))
    await expect(write({ value: 2 })).rejects.toMatchObject({
      name: "LocalAaError",
      code: "LOCAL_AA_IDENTITY_CONFLICT",
    })
    await expect(write(input, { remainingBytes: 0 })).rejects.toBeInstanceOf(
      ProjectReadBudgetExceededError,
    )
    expect(await readFile(join(root, PATH), "utf8")).toBe(bytes)
  })

  it("rejects input fields discarded by a schema before calling the verifier", async () => {
    const root = await fixture()
    const verifier = vi.fn(verify)
    const lossyInput = { value: 1, extra: true }
    await expect(
      writeAuthenticatedArtifact(root, PATH, schema, verifier, KEY, 128, lossyInput, budget()),
    ).rejects.toMatchObject({ name: "LocalAaError", code: "LOCAL_AA_ARTIFACT_INVALID" })
    expect(verifier).not.toHaveBeenCalled()
    expect(await readdir(root)).toEqual([])
  })

  it("rejects a schema that mutates the supplied object before authentication", async () => {
    const root = await fixture()
    const mutatingSchema = z.object({
      payload: z.any().transform((value: { text: string }) => {
        value.text = value.text.trim()
        return value
      }),
    })
    const input = { payload: { text: " changed " } }
    const verifier = vi.fn((value: unknown) => mutatingSchema.parse(value))
    await expect(
      writeAuthenticatedArtifact(root, PATH, mutatingSchema, verifier, KEY, 128, input, budget()),
    ).rejects.toMatchObject({ name: "LocalAaError", code: "LOCAL_AA_ARTIFACT_INVALID" })
    expect(input.payload.text).toBe("changed")
    expect(verifier).not.toHaveBeenCalled()
    expect(await readdir(root)).toEqual([])
  })

  it("preserves filesystem and byte-budget errors rather than treating them as absent", async () => {
    const root = await fixture('{"value":1}\n')
    const read = (maxBytes: number, remainingBytes: number, path = PATH) =>
      readAuthenticatedArtifact(root, path, schema, verify, KEY, {
        maxBytes,
        budget: { remainingBytes },
      })
    await expect(read(1, 4096)).rejects.toBeInstanceOf(ProjectArtifactTooLargeError)
    await expect(read(128, 0)).rejects.toBeInstanceOf(ProjectReadBudgetExceededError)
    const link = ".goppi/records/link.json"
    await symlink(join(root, PATH), join(root, link))
    await expect(read(128, 4096, link)).rejects.toBeInstanceOf(ProjectError)
  })
})
