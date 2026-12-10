import { lstat, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import {
  PrivateSaltPublicationError,
  publishPrivateSaltBeforeExchange,
} from "../../src/project/private-salt-publication.js"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("private salt publication before an exchange", () => {
  it("publishes the salt alone in a new private directory and leaves the exchange unwritten", async () => {
    const { projectRoot, exchangeOutput, saltOutput } = await destinations()
    const saltBytes = Buffer.from('{"salt":"original"}\n')
    await publishPrivateSaltBeforeExchange({
      projectRoot,
      exchangeOutput,
      saltOutput,
      saltFile: "salt.json",
      saltBytes,
      maxSaltBytes: 512,
    })
    expect((await lstat(saltOutput)).mode & 0o777).toBe(0o700)
    expect(await readdir(saltOutput)).toEqual(["salt.json"])
    expect((await lstat(join(saltOutput, "salt.json"))).mode & 0o777).toBe(0o600)
    expect(await readFile(join(saltOutput, "salt.json"))).toEqual(saltBytes)
    await expect(lstat(exchangeOutput)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses a salt whose bytes change after publication even when its private mode stays", async () => {
    const { projectRoot, exchangeOutput, saltOutput } = await destinations()
    const published = publishPrivateSaltBeforeExchange({
      projectRoot,
      exchangeOutput,
      saltOutput,
      saltFile: "salt.json",
      saltBytes: Buffer.from('{"salt":"original"}\n'),
      maxSaltBytes: 512,
      afterSaltWrite: () => writeFile(join(saltOutput, "salt.json"), '{"salt":"replaced"}\n'),
    })
    await expect(published).rejects.toBeInstanceOf(PrivateSaltPublicationError)
    await expect(published).rejects.toMatchObject({ destination: "salt" })
    expect((await lstat(join(saltOutput, "salt.json"))).mode & 0o777).toBe(0o600)
    await expect(lstat(exchangeOutput)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("names the exchange destination when that one is unusable and writes no salt", async () => {
    const { projectRoot, saltOutput } = await destinations()
    await expect(
      publishPrivateSaltBeforeExchange({
        projectRoot,
        exchangeOutput: join(projectRoot, "exchange-inside-project"),
        saltOutput,
        saltFile: "salt.json",
        saltBytes: Buffer.from('{"salt":"original"}\n'),
        maxSaltBytes: 512,
      }),
    ).rejects.toMatchObject({ destination: "exchange" })
    await expect(lstat(saltOutput)).rejects.toMatchObject({ code: "ENOENT" })
  })
})

async function destinations() {
  const projectRoot = await temporary("goppi-salt-publication-project-")
  const parent = await temporary("goppi-salt-publication-output-")
  return { projectRoot, exchangeOutput: join(parent, "exchange"), saltOutput: join(parent, "salt") }
}

async function temporary(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  return root
}
