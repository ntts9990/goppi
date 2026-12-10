import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import { z } from "zod"

import * as baseline from "../../src/application/baseline-discovery/authenticated-artifacts.js"
import { BaselineDiscoveryError } from "../../src/application/baseline-discovery/errors.js"
import { LocalAaError } from "../../src/application/local-aa/errors.js"
import * as aa from "../../src/application/local-aa/store.js"
import { ProjectReadBudgetExceededError } from "../../src/project/artifacts.js"
import * as project from "../../src/project/authenticated-artifacts.js"
import { ProjectError } from "../../src/project/errors.js"

const KEY = new Uint8Array(32)
const PATH = ".goppi/records/one.json"
const schema = z.object({ value: z.number() })
const verify = (value: unknown) => schema.parse(value)
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "goppi-artifact-boundary-"))
  roots.push(root)
  return root
}

describe("authenticated artifact error boundaries", () => {
  it.each([
    {
      store: project,
      name: "project",
      ErrorType: ProjectError,
      invalid: "AUTHENTICATED_ARTIFACT_INVALID",
      key: "INTEGRITY_KEY_INVALID",
      conflict: "IMMUTABLE_CONFLICT",
    },
    {
      store: aa,
      name: "A/A",
      ErrorType: LocalAaError,
      invalid: "LOCAL_AA_ARTIFACT_INVALID",
      key: "LOCAL_AA_INPUT_INVALID",
      conflict: "LOCAL_AA_IDENTITY_CONFLICT",
    },
    {
      store: baseline,
      name: "baseline",
      ErrorType: BaselineDiscoveryError,
      invalid: "BASELINE_DISCOVERY_ARTIFACT_INVALID",
      key: "BASELINE_DISCOVERY_INPUT_INVALID",
      conflict: "BASELINE_DISCOVERY_IDENTITY_CONFLICT",
    },
  ])(
    "keeps $name failure meaning at its boundary",
    async ({ store, ErrorType, invalid, key, conflict }) => {
      const root = await fixture()
      const write = (value: number, integrityKey = KEY) =>
        store.writeAuthenticatedArtifact(
          root,
          PATH,
          schema,
          verify,
          integrityKey,
          128,
          { value },
          { remainingBytes: 4096 },
        )
      const read = (remainingBytes = 4096) =>
        store.readAuthenticatedArtifact(root, PATH, schema, verify, KEY, {
          maxBytes: 128,
          budget: { remainingBytes },
        })
      await expect(write(1, new Uint8Array(0))).rejects.toMatchObject({
        name: ErrorType.name,
        code: key,
      })
      await write(1)
      await expect(write(2)).rejects.toMatchObject({ name: ErrorType.name, code: conflict })
      await expect(read(0)).rejects.toBeInstanceOf(ProjectReadBudgetExceededError)
      expect(await readFile(join(root, PATH), "utf8")).toBe('{"value":1}\n')
      await writeFile(join(root, PATH), "invalid\n")
      await expect(read()).rejects.toMatchObject({ name: ErrorType.name, code: invalid })
      const failure = await read().catch((cause: unknown) => cause)
      expect(failure).toBeInstanceOf(ErrorType)
    },
  )

  it.each([
    ["LOCAL_AA_ARTIFACT_INVALID", "BASELINE_DISCOVERY_ARTIFACT_INVALID"],
    ["LOCAL_AA_INPUT_INVALID", "BASELINE_DISCOVERY_INPUT_INVALID"],
  ] as const)(
    "translates legacy native write authentication %s at the baseline boundary",
    async (code, expected) => {
      const root = await fixture()
      const cause = new LocalAaError(code)
      await expect(
        baseline.writeAuthenticatedArtifact(
          root,
          PATH,
          schema,
          () => {
            throw cause
          },
          KEY,
          128,
          { value: 1 },
          { remainingBytes: 4096 },
        ),
      ).rejects.toMatchObject({ name: "BaselineDiscoveryError", code: expected, cause })
    },
  )

  it("keeps filesystem path errors outside domain authentication translation", async () => {
    const root = await fixture()
    await mkdir(dirname(join(root, PATH)), { recursive: true, mode: 0o700 })
    await writeFile(join(root, PATH), '{"value":1}\n', { mode: 0o644 })
    await expect(
      baseline.readAuthenticatedArtifact(root, PATH, schema, verify, KEY, {
        maxBytes: 128,
        budget: { remainingBytes: 4096 },
      }),
    ).rejects.toMatchObject({ name: "ProjectError", code: "PATH_INVALID" })
  })

  it("publishes only one of two conflicting concurrent records without replacing its bytes", async () => {
    const root = await fixture()
    const write = (value: number) =>
      project.writeAuthenticatedArtifact(
        root,
        PATH,
        schema,
        verify,
        KEY,
        128,
        { value },
        { remainingBytes: 4096 },
      )
    const results = await Promise.allSettled([write(1), write(2)])
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { name: "ProjectError", code: "IMMUTABLE_CONFLICT" },
    })
    const winner = results[0]?.status === "fulfilled" ? 1 : 2
    expect(
      await project.readAuthenticatedArtifact(root, PATH, schema, verify, KEY, {
        maxBytes: 128,
        budget: { remainingBytes: 4096 },
      }),
    ).toEqual({ value: winner })
    await write(winner)
    expect(await readFile(join(root, PATH), "utf8")).toBe(`{"value":${winner}}\n`)
  })
})
