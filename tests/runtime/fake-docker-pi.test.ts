import { execFile } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"

import { afterEach, describe, expect, it } from "vitest"

import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { createFakeDockerPi } from "./fake-docker-pi.js"

// The fake's own daemon rule, so that the flows tested through it rest on it: a bind mount's source
// is there when the create arrives, as the product's owners make sure of on the host.
const execFileAsync = promisify(execFile)
const IMAGE = `node@sha256:${"a".repeat(64)}`
const IMAGE_ID = `sha256:${"1".repeat(64)}`
const parents: string[] = []
const refusal = (source: string) =>
  `Error response from daemon: invalid mount config for type "bind": bind source path does not exist: ${source}\n`

afterEach(async () => {
  for (const parent of parents.splice(0)) await rm(parent, { recursive: true, force: true })
})

async function fake() {
  const parent = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-fake-docker-"))
  parents.push(parent)
  return {
    parent,
    fake: await createFakeDockerPi(
      parent,
      { [IMAGE]: { id: IMAGE_ID, env: [] } },
      { journal: join(parent, "journal") },
    ),
  }
}

/** One named `create --pull never` of the image with these `--mount` values, answered as the fake does. */
async function create(executable: string, name: string, ...mounts: readonly string[]) {
  const argv = [
    "create",
    "--pull",
    "never",
    "--name",
    name,
    ...mounts.flatMap((mount) => ["--mount", mount]),
    IMAGE,
  ]
  return execFileAsync(executable, argv, { encoding: "utf8" }).then(
    (done) => ({ code: 0, stdout: done.stdout, stderr: done.stderr }),
    (cause: NodeJS.ErrnoException & { stdout?: string; stderr?: string }) => ({
      code: typeof cause.code === "number" ? cause.code : -1,
      stdout: cause.stdout ?? "",
      stderr: cause.stderr ?? "",
    }),
  )
}

describe("fake Docker CLI bind mounts", () => {
  it("refuses a create whose bind source is absent, as the daemon does, and makes no container", async () => {
    const { parent, fake: docker } = await fake()
    const absent = join(parent, "attempts/pi-1/workspace")
    expect(
      await create(docker.executable, "goppi-candidate", `type=bind,src=${absent},dst=/work`),
    ).toEqual({ code: 1, stdout: "", stderr: refusal(absent) })
    expect((await docker.state()).containers).toEqual({})
    expect((await docker.calls()).map((call) => call.argv[0])).toEqual(["create"])
  })

  it("checks every bind source of a create and names the first that is absent", async () => {
    const { parent, fake: docker } = await fake()
    const present = join(parent, "controls")
    await mkdir(present, { mode: 0o700 })
    const absent = join(parent, "attempts/pi-1/workspace")
    const later = join(parent, "attempts/pi-1/controls")
    const refused = await create(
      docker.executable,
      "goppi-candidate",
      `type=bind,src=${present},dst=/goppi/controls,readonly`,
      `type=bind,src=${absent},dst=/work`,
      `type=bind,src=${later},dst=/later`,
    )
    expect(refused).toEqual({ code: 1, stdout: "", stderr: refusal(absent) })
  })

  it("creates the container when each bind source is there, taking a quoted source as its path", async () => {
    const { parent, fake: docker } = await fake()
    const workspace = join(parent, "a,workspace")
    await mkdir(workspace, { mode: 0o700 })
    await writeFile(join(parent, "script.js"), "process.exit(0)\n")
    const accepted = await create(
      docker.executable,
      "goppi-candidate",
      `type=bind,src="${workspace}",dst=/work`,
      `type=bind,src=${join(parent, "script.js")},dst=/work/test.js,readonly,bind-recursive=disabled`,
      `type=volume,src=not-a-host-path,dst=/goppi/gateway,readonly`,
    )
    expect(accepted).toEqual({
      code: 0,
      stdout: expect.stringMatching(/^[0-9a-f]{64}\n$/u),
      stderr: "",
    })
    expect(Object.keys((await docker.state()).containers)).toEqual([accepted.stdout.trim()])
  })

  it("checks a source when each create arrives, not once", async () => {
    const { parent, fake: docker } = await fake()
    const workspace = join(parent, "workspace")
    await mkdir(workspace, { mode: 0o700 })
    const mount = `type=bind,src=${workspace},dst=/work`
    expect((await create(docker.executable, "goppi-first", mount)).code).toBe(0)
    await rm(workspace, { recursive: true, force: true })
    expect(await create(docker.executable, "goppi-second", mount)).toEqual({
      code: 1,
      stdout: "",
      stderr: refusal(workspace),
    })
  })
})
