import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, describe, expect, it } from "vitest"

import {
  findPiInstallation,
  isPiInstallationCode,
  type PiInstallationError,
} from "../../src/runtime/pi-installation.js"

const PI = "@earendil-works/pi-coding-agent"
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function temporaryRoot(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "goppi-pi-installation-")))
  roots.push(root)
  return root
}

async function file(path: string, content: string, mode = 0o600): Promise<string> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content)
  await chmod(path, mode)
  return path
}

/** A Pi package as npm unpacks it below `modules`, and its command file. */
async function piPackage(modules: string, version: string, name = PI) {
  const root = join(modules, PI)
  await file(join(root, "package.json"), JSON.stringify({ name, version }))
  const cli = await file(join(root, "dist/bundle/cli.js"), "#!/usr/bin/env node\n", 0o755)
  return { root, cli }
}

/** npm, Yarn and Bun link the command to the package's own file. */
async function npmInstallation(prefix: string, version: string) {
  const { root, cli } = await piPackage(join(prefix, "lib/node_modules"), version)
  await mkdir(join(prefix, "bin"), { recursive: true })
  await symlink(cli, join(prefix, "bin/pi"))
  return { root, bin: join(prefix, "bin") }
}

/** The module that searches, in a folder where Node.js resolves no Pi unless a test puts one. */
const goppiModule = (root: string) => pathToFileURL(join(root, "goppi/dist/cli.mjs")).href

async function refusal(search: Promise<unknown>): Promise<PiInstallationError> {
  return search.then(
    () => expect.unreachable("the search must refuse"),
    (cause: PiInstallationError) => cause,
  )
}

describe("the user's Pi installation", () => {
  it("finds the package that a linked pi command on PATH starts", async () => {
    const root = await temporaryRoot()
    const pi = await npmInstallation(join(root, "prefix"), "1.8.0")
    const PATH = ["", join(root, "missing"), pi.bin].join(delimiter)

    await expect(findPiInstallation("1.8.0", { PATH }, goppiModule(root))).resolves.toEqual({
      root: pi.root,
      version: "1.8.0",
    })
  })

  it("finds the package that pnpm's command script names", async () => {
    const root = await temporaryRoot()
    const pi = await piPackage(join(root, "global/5/node_modules"), "1.8.0")
    await file(
      join(root, "pi"),
      `#!/bin/sh\nbasedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")\nexec node  "$basedir/global/5/node_modules/${PI}/dist/bundle/cli.js" "$@"\n`,
      0o755,
    )

    await expect(findPiInstallation("1.8.0", { PATH: root }, goppiModule(root))).resolves.toEqual({
      root: pi.root,
      version: "1.8.0",
    })
  })

  it("reads the pnpm command script of this repository's own Pi", async () => {
    const bin = join(import.meta.dirname, "../../node_modules/.bin")
    const root = await temporaryRoot()

    const found = await findPiInstallation("1.8.0", { PATH: bin }, goppiModule(root))
    expect(JSON.parse(await readFile(join(found.root, "package.json"), "utf8"))).toMatchObject({
      name: PI,
      version: "1.8.0",
    })
  })

  it("finds the current release of Pi's own installer", async () => {
    const root = await temporaryRoot()
    await file(join(root, "agent/bin/pi"), "#!/bin/sh\n# starts the current release\n", 0o755)
    await file(join(root, "agent/install/current-version"), "1.8.0\n")
    const release = join(root, "agent/install/releases/1.8.0/node_modules")
    const pi = await piPackage(release, "1.8.0")
    await mkdir(join(root, "bin"))
    await symlink(join(root, "agent/bin/pi"), join(root, "bin/pi"))

    await expect(
      findPiInstallation("1.8.0", { PATH: join(root, "bin") }, goppiModule(root)),
    ).resolves.toEqual({ root: pi.root, version: "1.8.0" })
  })

  it("finds the Pi installed beside Goppi before PATH", async () => {
    const root = await temporaryRoot()
    const beside = await piPackage(join(root, "node_modules"), "1.8.0")
    const other = await npmInstallation(join(root, "prefix"), "1.8.0")

    await expect(
      findPiInstallation("1.8.0", { PATH: other.bin }, goppiModule(root)),
    ).resolves.toEqual({ root: beside.root, version: "1.8.0" })
  })

  it("passes over other Pi versions to find the wanted one", async () => {
    const root = await temporaryRoot()
    await piPackage(join(root, "node_modules"), "1.10.0")
    const newer = await npmInstallation(join(root, "newer"), "1.11.0")
    const wanted = await npmInstallation(join(root, "wanted"), "1.8.0")
    const PATH = [newer.bin, wanted.bin].join(delimiter)

    await expect(findPiInstallation("1.8.0", { PATH }, goppiModule(root))).resolves.toEqual({
      root: wanted.root,
      version: "1.8.0",
    })
  })

  it("uses only GOPPI_PI_EXECUTABLE when it is set", async () => {
    const root = await temporaryRoot()
    const usual = await npmInstallation(join(root, "usual"), "1.11.0")
    const separate = await npmInstallation(join(root, "separate"), "1.8.0")

    await expect(
      findPiInstallation(
        "1.8.0",
        { PATH: usual.bin, GOPPI_PI_EXECUTABLE: join(separate.bin, "pi") },
        goppiModule(root),
      ),
    ).resolves.toEqual({ root: separate.root, version: "1.8.0" })
    // The selected Pi is the user's decision, so Goppi does not replace it with a usable one.
    const refused = await refusal(
      findPiInstallation(
        "1.8.0",
        { PATH: separate.bin, GOPPI_PI_EXECUTABLE: join(usual.bin, "pi") },
        goppiModule(root),
      ),
    )
    expect(refused.code).toBe("NATIVE_PI_VERSION_UNSUPPORTED")
  })

  it("names the version and folder of an unsupported Pi, and how to correct it", async () => {
    const root = await temporaryRoot()
    const pi = await npmInstallation(join(root, "prefix"), "1.11.0")

    const refused = await refusal(findPiInstallation("1.8.0", { PATH: pi.bin }, goppiModule(root)))
    expect(refused.code).toBe("NATIVE_PI_VERSION_UNSUPPORTED")
    expect(refused.context.remediation).toContain(
      `Native Pi runs need Pi 1.8.0, but Goppi found Pi 1.11.0 in '${pi.root}'.`,
    )
    expect(refused.context.remediation).toContain(
      `Run npm install -g --ignore-scripts ${PI}@1.8.0 to make`,
    )
    expect(refused.context.remediation).toContain("Then set GOPPI_PI_EXECUTABLE to")
  })

  it.each([
    ["missing", (path: string) => rm(path)],
    ["empty", (path: string) => writeFile(path, "")],
    ["cut", (path: string) => writeFile(path, '{"name":')],
  ])("names a %s package.json of Pi, and how to install Pi again", async (_label, damage) => {
    const root = await temporaryRoot()
    const pi = await npmInstallation(join(root, "prefix"), "1.8.0")
    const beside = await piPackage(join(root, "node_modules"), "1.8.0")
    await damage(join(pi.root, "package.json"))
    await damage(join(beside.root, "package.json"))

    for (const [from, damaged] of [
      [goppiModule(join(root, "elsewhere")), pi.root],
      [goppiModule(root), beside.root],
    ] as const) {
      // Node.js finds the Pi beside Goppi also from a folder below, so the first search selects Pi.
      const env =
        damaged === pi.root ? { GOPPI_PI_EXECUTABLE: join(pi.bin, "pi") } : { PATH: pi.bin }
      const refused = await refusal(findPiInstallation("1.8.0", env, from))
      expect(refused.code).toBe("NATIVE_PI_INSTALLATION_INVALID")
      expect(refused.context.remediation).toContain(`'${join(damaged, "package.json")}' is missing`)
      expect(refused.context.remediation).toContain(
        `To install Pi again, run npm install -g --ignore-scripts ${PI}@1.8.0.`,
      )
    }

    // A damaged Pi does not hide a usable one that comes later.
    const usable = await npmInstallation(join(root, "usable"), "1.8.0")
    const PATH = [pi.bin, usable.bin].join(delimiter)
    await expect(findPiInstallation("1.8.0", { PATH }, goppiModule(root))).resolves.toEqual({
      root: usable.root,
      version: "1.8.0",
    })
    // GOPPI_PI_EXECUTABLE is the user's decision, so Goppi does not replace that damaged Pi.
    const selected = await refusal(
      findPiInstallation(
        "1.8.0",
        { PATH: usable.bin, GOPPI_PI_EXECUTABLE: join(pi.bin, "pi") },
        goppiModule(join(root, "elsewhere")),
      ),
    )
    expect(selected.code).toBe("NATIVE_PI_INSTALLATION_INVALID")
    expect(selected.context.remediation).toContain(`'${join(pi.root, "package.json")}' is missing`)
  })

  it("refuses when no Pi is installed", async () => {
    const root = await temporaryRoot()
    for (const env of [{}, { PATH: "" }, { PATH: root }]) {
      const refused = await refusal(findPiInstallation("1.8.0", env, goppiModule(root)))
      expect(refused.code).toBe("NATIVE_PI_NOT_FOUND")
      expect(isPiInstallationCode(refused.code)).toBe(true)
      expect(refused.context.remediation).toContain("Goppi did not find one.")
      expect(refused.context.remediation).toContain(`${PI}@1.8.0`)
    }
  })

  it.each([
    [
      "another program",
      async (root: string) => file(join(root, "pi"), "#!/bin/sh\nexit 0\n", 0o755),
    ],
    [
      "a package with another name",
      async (root: string) => {
        const { cli } = await piPackage(join(root, "other/node_modules"), "1.8.0", "someone-pi")
        await symlink(cli, join(root, "pi"))
        return cli
      },
    ],
    [
      "a release name that leaves the installer's folder",
      async (root: string) => {
        await piPackage(join(root, "outside/node_modules"), "1.8.0")
        await file(join(root, "install/current-version"), "../../outside\n")
        await mkdir(join(root, "install/releases"))
        const command = await file(join(root, "bin/pi"), "#!/bin/sh\n", 0o755)
        await symlink(command, join(root, "pi"))
        return command
      },
    ],
  ])("does not take %s for Pi, and names the command", async (_label, install) => {
    const root = await temporaryRoot()
    const command = await install(root)

    const refused = await refusal(findPiInstallation("1.8.0", { PATH: root }, goppiModule(root)))
    expect(refused.code).toBe("NATIVE_PI_NOT_FOUND")
    expect(refused.context.remediation).toContain(
      `Goppi found '${command}', but it does not start an npm installation of Pi.`,
    )
  })

  it("names a GOPPI_PI_EXECUTABLE that is no executable file", async () => {
    const root = await temporaryRoot()
    const pi = await npmInstallation(join(root, "prefix"), "1.8.0")
    const missing = join(root, "missing\u001b[31m")

    const refused = await refusal(
      findPiInstallation(
        "1.8.0",
        { PATH: pi.bin, GOPPI_PI_EXECUTABLE: missing },
        goppiModule(root),
      ),
    )
    expect(refused.code).toBe("NATIVE_PI_NOT_FOUND")
    expect(refused.context.remediation).toContain("GOPPI_PI_EXECUTABLE is '")
    expect(refused.context.remediation).not.toContain("\u001b")
  })
})
