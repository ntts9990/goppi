import { mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { CliErrorV2Schema } from "../../src/application/command-presentation.js"
import { refuseLiveCommand } from "../../src/application/live-command.js"
import { createLocalCommandPort } from "../../src/application/live-execution/command.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import { runCli } from "../../src/cli/run.js"

const GATE = ["gate", "--run", "try-1"]
/** Every command that said the integrity key was missing in a folder that is no project. */
const COMMANDS = [
  GATE,
  ["report", "--run", "try-1"],
  ["measure", "--run", "try-1"],
  ["baseline", "inspect", "--run", "b1"],
  ["baseline", "inspect-activity", "--run", "b1"],
  ["baseline", "check-verifier", "--run", "b1", "--spec", "s.json"],
  ["baseline", "reconcile-activity", "--run", "b1", "--attestation", "s.json"],
  ["assessment", "paired-show", "--assessment", "a1"],
  ["assessment", "paired-grade", "--assessment", "a1"],
  [
    ...["assessment", "paired-submit", "--assessment", "a1", "--case", "c1", "--arm", "baseline"],
    ...["--repeat", "0", "--input", "s.json"],
  ],
]

let root: string

beforeEach(async () => {
  vi.stubEnv("LC_ALL", "C")
  root = await mkdtemp(join(tmpdir(), "goppi-not-a-project-"))
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

describe("a command in a folder that is not a goppi project", () => {
  it("says so for every command that reads the integrity key, and writes nothing", async () => {
    for (const command of COMMANDS) {
      const { exit, stdout } = await run(root, [...command, "--human"])
      expect(exit, command.join(" ")).toBe(3)
      expect(stdout.split("\n").slice(0, 2)).toEqual([
        "ERROR: This folder is not a goppi project. It has no .goppi folder.",
        `goppi ${command[0]}: refused (PROJECT_NOT_FOUND)`,
      ])
      expect(stdout).toContain("run goppi try to make an example")
      expect(stdout).not.toContain("key")
    }
    expect(await readdir(root)).toEqual([])
  })

  it("also says so in review-material, whose only output is human", async () => {
    const review = ["assessment", "review-material", "--assessment", "a1", "--include-private"]
    expect((await run(root, [...review, "--human"])).stdout).toContain("(PROJECT_NOT_FOUND)")
  })

  it("puts the code and the next step in the JSON result and on standard error", async () => {
    const { exit, stdout, stderr } = await run(root, [...GATE, "--json"])
    expect(exit).toBe(3)
    const { data, ...result } = JSON.parse(stdout)
    expect(result).toMatchObject({ status: "refused", code: "COMMAND_FAILED", exit_code: 3 })
    expect(data.failure_code).toBe("PROJECT_NOT_FOUND")
    const { error } = CliErrorV2Schema.parse(JSON.parse(stderr))
    expect(error).toEqual({
      code: "PROJECT_NOT_FOUND",
      message: data.message,
      remediation: data.remediation,
    })
  })

  it.each([
    ["C", "Go to the project folder, then run the same command again: cd goppi-try"],
    ["ko_KR.UTF-8", "프로젝트 폴더로 이동한 뒤 같은 명령을 다시 실행하세요: cd goppi-try"],
  ])("names the one project directly inside the folder (%s)", async (locale, next) => {
    vi.stubEnv("LC_ALL", locale)
    await project("goppi-try")
    await mkdir(join(root, "notes"))
    expect((await run(root, [...GATE, "--human"])).stdout).toContain(`Remediation: ${next}\n`)
  })

  it("speaks Korean without a project nearby", async () => {
    vi.stubEnv("LC_ALL", "ko_KR.UTF-8")
    const { stdout } = await run(root, [...GATE, "--human"])
    expect(stdout).toContain("ERROR: 이 폴더는 goppi 프로젝트가 아닙니다.")
    expect(stdout).toContain("goppi try로 예제를 만드세요")
  })

  it("leads up from a folder inside a project", async () => {
    await project("goppi-try")
    const below = join(root, "goppi-try/harness/tools")
    await mkdir(below, { recursive: true })
    expect((await run(below, [...GATE, "--human"])).stdout).toContain("again: cd ../..\n")
  })

  it("names no folder when it would have to guess or quote", async () => {
    const general = async () => {
      const { stdout } = await run(root, [...GATE, "--human"])
      expect(stdout).toContain("(PROJECT_NOT_FOUND)")
      expect(stdout).toContain("Go to your goppi project folder")
      expect(stdout).not.toContain("cd ")
    }
    await project("one; run this")
    await general()
    await rename(join(root, "one; run this"), join(root, "one"))
    await project("two")
    await general()
    // A link and a folder that only looks like a project are not suggested.
    await rename(join(root, "two"), join(root, "..", `${root.split("/").at(-1)}-away`))
    const away = `${root}-away`
    try {
      await rm(join(root, "one"), { recursive: true })
      await symlink(away, join(root, "linked"))
      await mkdir(join(root, "partial/.goppi"), { recursive: true })
      await general()
    } finally {
      await rm(away, { recursive: true, force: true })
    }
  })
})

describe("a project whose integrity key is missing", () => {
  it.each([
    ["only the key is gone", ".goppi/local-integrity/identity.json"],
    ["records are left without a configuration", ".goppi/runs/by-alias/try-1.json"],
    ["the .goppi folder is empty", ".goppi/"],
    ["only the marker of goppi try is left", ".goppi-try.json"],
    [".goppi was renamed", ".goppi.bak/config.json"],
    [".goppi is a file", ".goppi"],
  ])("keeps the refusal about the key when %s", async (_state, path) => {
    // A project next to the remnant must not turn the answer into "wrong folder".
    await project("goppi-try")
    await mkdir(join(root, path, path.endsWith("/") ? "." : ".."), {
      recursive: true,
      mode: 0o700,
    })
    if (!path.endsWith("/")) await writeFile(join(root, path), "{}")
    if (path.endsWith("identity.json")) {
      await rm(join(root, ".goppi"), { recursive: true })
      await loadLocalIntegrityKey(root, { create: true })
      await rm(join(root, ".goppi/local-integrity/key.json"))
    }
    const { exit, stdout, stderr } = await run(root, [...GATE, "--json"])
    expect(exit).toBe(3)
    expect(stdout).not.toContain("PROJECT_NOT_FOUND")
    expect(stderr).toBe("")
    if (path === ".goppi") return
    const { data } = JSON.parse(stdout)
    expect(data.failure_code).toBe("LOCAL_INTEGRITY_KEY_MISSING")
    expect(data.remediation).toContain("key")
    expect(data.message).toBeUndefined()
  })

  it("keeps it when a broken link stands where .goppi was", async () => {
    await symlink(join(root, "gone"), join(root, ".goppi"))
    expect((await run(root, [...GATE, "--json"])).stdout).not.toContain("PROJECT_NOT_FOUND")
  })

  it("keeps it when the folder has too many entries to look at", async () => {
    await Promise.all(
      Array.from({ length: 10_001 }, (_, index) => mkdir(join(root, `entry-${index}`))),
    )
    expect((await run(root, [...GATE, "--json"])).stdout).toContain("LOCAL_INTEGRITY_KEY_MISSING")
  })
})

async function project(name: string): Promise<void> {
  await mkdir(join(root, name, ".goppi"), { recursive: true })
  await writeFile(join(root, name, ".goppi/config.json"), "{}")
}

async function run(cwd: string, argv: readonly string[]) {
  let stdout = ""
  let stderr = ""
  const execute = createApplicationCommandService({
    executeLiveCommand: refuseLiveCommand,
    executeLocalCommand: createLocalCommandPort({}),
  })
  const exit = await runCli(
    argv,
    {
      cwd,
      env: {},
      platform: process.platform,
      nodeVersion: process.versions.node,
      stdout: (text) => {
        stdout += text
      },
      stderr: (text) => {
        stderr += text
      },
    },
    execute,
  )
  return { exit, stdout, stderr }
}
