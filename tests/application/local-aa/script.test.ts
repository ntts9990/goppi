import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { writeImmutableProjectText } from "../../../src/project/immutable-artifacts.js"

const script = fileURLToPath(new URL("../../../scripts/run-local-aa-pair.ts", import.meta.url))
const loader = import.meta.resolve("tsx")
const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("repository A/A command refusal", () => {
  it.each([
    ["--plan", "../outside.json", "--run", "one"],
    ["--plan", "/absolute.json", "--run", "one"],
    ["--plan", ".goppi/input.json", "--run", "../bad"],
    ["--plan", ".goppi/input.json", "--run", "one", "--docker", "/bin/sh"],
    ["--run", "one", "--run", "two", "--plan", ".goppi/input.json"],
  ])("rejects invalid arguments before creating A/A state: %j", async (...args) => {
    const root = await temporaryRoot()
    const output = await invoke(root, args)
    expect(output.code).toBe(1)
    expect(output.stdout).toBe("")
    expect(output.stderr).toBe("LOCAL_AA_INPUT_OR_EXECUTION_FAILED\n")
    await expect(stat(join(root, ".goppi/aa-pairs"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("redacts malformed and oversized plan input", async () => {
    const root = await temporaryRoot()
    const canary = "AA_INPUT_PRIVATE_CANARY"
    await writeImmutableProjectText(root, ".goppi/inputs/bad.json", `{${canary}`)
    await writeImmutableProjectText(
      root,
      ".goppi/inputs/large.json",
      canary + " ".repeat(1024 * 1024),
    )
    for (const name of ["bad", "large"]) {
      const output = await invoke(root, ["--plan", `.goppi/inputs/${name}.json`, "--run", "one"])
      expect(output.code).toBe(1)
      expect(output.stdout).toBe("")
      expect(output.stderr).not.toContain(canary)
      expect(output.stderr).toBe("LOCAL_AA_INPUT_OR_EXECUTION_FAILED\n")
    }
    await expect(stat(join(root, ".goppi/aa-pairs"))).rejects.toMatchObject({ code: "ENOENT" })
  })
})

async function temporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), "goppi-aa-script-"))
  roots.push(root)
  return root
}

async function invoke(root: string, args: readonly string[]) {
  const child = spawn(process.execPath, ["--import", loader, script, ...args], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GOPPI_DOCKER_EXECUTABLE: "/should-not-be-used" },
  })
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (value: Buffer) => {
    stdout += value.toString()
  })
  child.stderr.on("data", (value: Buffer) => {
    stderr += value.toString()
  })
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000)
  try {
    const [code] = (await once(child, "close")) as [number | null, NodeJS.Signals | null]
    return { code, stdout, stderr }
  } finally {
    clearTimeout(timer)
  }
}
