import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { createClaudeAccountRunner } from "../../src/application/live-execution/native-claude-account.js"
import { claudeStartCommand } from "../../src/application/live-execution/native-claude-start-command.js"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const runnerAt = (path: string) =>
  createClaudeAccountRunner({
    model: "claude-haiku-4-5",
    executable: { path, content_digest: `sha256:${"a".repeat(64)}` },
    cliVersion: "2.1.341",
    credentialEnvName: "CLAUDE_TEST_KEY",
  })

/**
 * A folder for one test, and the start of a file or a shell in it. `mktemp` on macOS does not read
 * `TMPDIR`, so a `mktemp` of the test makes each folder of the command below `temporary`.
 */
async function workspace(launcher: string, name = "my claude") {
  const root = await mkdtemp(join(tmpdir(), "goppi-start-command-"))
  roots.push(root)
  // `env` reads a path with "=" as a variable, and a shell reads the other characters.
  const folder = join(root, "a=b $HOME 'x'")
  const temporary = join(root, "tmp")
  const tools = join(root, "tools")
  for (const path of [folder, temporary, tools]) await mkdir(path)
  await writeFile(
    join(tools, "mktemp"),
    `#!/bin/sh\necho made >> "${root}/made"\nmkdir "${temporary}/new" && echo "${temporary}/new"\n`,
    { mode: 0o700 },
  )
  const path = join(folder, name)
  await writeFile(path, `#!/bin/sh\n${launcher}\n`, { mode: 0o700 })
  return {
    root,
    folder,
    path,
    command: claudeStartCommand(runnerAt(path)) ?? "",
    env: { PATH: `${tools}:${process.env["PATH"]}` },
    /** The folders that the command made, and what is left of them. */
    folders: async () => ({
      made: (await readFile(join(root, "made"), "utf8")).split("made").length - 1,
      left: await readdir(temporary),
    }),
  }
}

/** The shells that Goppi names for the command. A computer can be without zsh. */
const SHELLS = ["sh", "bash", "zsh"].map((shell) => ({
  shell,
  missing: spawnSync(shell, ["-c", "exit 0"]).error !== undefined,
}))

it("starts a copy, so a launcher that needs a file beside it fails as in a Goppi case", async () => {
  const { path, folder, command, env, folders } = await workspace(
    '[ -e "$(dirname "$0")/beside" ] || { echo "no file beside" >&2; exit 7; }\necho started',
  )
  await writeFile(join(folder, "beside"), "")
  const start = (file: string, args: readonly string[]) =>
    spawnSync(file, args, { env, encoding: "utf8" })
  expect(start(path, [])).toMatchObject({ status: 0, stdout: "started\n" })
  expect(start("sh", ["-c", command])).toMatchObject({
    status: 7,
    stdout: "",
    stderr: "no file beside\n",
  })
  expect(await folders()).toEqual({ made: 1, left: [] })
})

it("starts a file with a name that env would read as a variable", async () => {
  const { command, env, folders } = await workspace("echo started; exit 5", "cl=aude")
  expect(spawnSync("sh", ["-c", command], { env, encoding: "utf8" })).toMatchObject({
    status: 5,
    stdout: "started\n",
    stderr: "",
  })
  expect(await folders()).toEqual({ made: 1, left: [] })
})

for (const { shell, missing } of SHELLS)
  it.skipIf(missing)(`deletes its folder when Ctrl-C ends it in ${shell}`, async () => {
    const { root, command, env, folders } = await workspace("echo started; exec sleep 30")
    // As in a terminal, Ctrl-C reaches the shell and Claude Code: both are in this new group.
    const child = spawn(shell, ["-c", command], {
      env,
      cwd: root,
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    })
    const ended = once(child, "exit")
    await once(child.stdout, "data")
    if (child.pid === undefined) throw new Error("the shell did not start")
    process.kill(-child.pid, "SIGINT")
    await ended
    // The outer shell of `sh -c` can end before the one that deletes the folder.
    await vi.waitFor(async () => expect(await folders()).toEqual({ made: 1, left: [] }))
  })

it("gives no command for a path that a terminal does not show, or for another runner", () => {
  expect(claudeStartCommand(runnerAt("/opt/claude\u001b[2J"))).toBeUndefined()
  expect(claudeStartCommand({ profile: "pi_1_8_0" })).toBeUndefined()
  expect(claudeStartCommand(undefined)).toBeUndefined()
})
