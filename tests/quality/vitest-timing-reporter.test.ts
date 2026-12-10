import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { expect, it, vi } from "vitest"
import type { TestModule } from "vitest/node"

import TestTimingReporter from "../../scripts/vitest-timing-reporter.js"

const moduleResult = {
  relativeModuleId: "tests/example.test.ts",
  state: () => "passed",
  diagnostic: () => ({
    duration: 12,
    collectDuration: 3,
    setupDuration: 2,
    prepareDuration: 4,
    environmentSetupDuration: 5,
  }),
} as unknown as TestModule

it("writes a private atomic file with file-level timings only", async () => {
  const root = await mkdtemp(join(tmpdir(), "goppi-test-timing-"))
  try {
    const directory = join(root, "timings")
    const output = join(directory, "files.json")
    await mkdir(directory)
    await writeFile(output, "stale", { mode: 0o644 })

    await new TestTimingReporter(output).onTestRunEnd([moduleResult])

    const report = JSON.parse(await readFile(output, "utf8"))
    expect(report.schema).toBe("goppi.vitest_file_timings.v1")
    expect(report.generated_at).toEqual(expect.any(String))
    expect(report.files).toEqual([
      {
        file: "tests/example.test.ts",
        state: "passed",
        test_span_ms: 12,
        collect_ms: 3,
        setup_ms: 2,
        prepare_ms: 4,
        environment_ms: 5,
      },
    ])
    expect((await stat(output)).mode & 0o777).toBe(0o600)
    expect(await readdir(directory)).toEqual(["files.json"])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it("warns without throwing when the diagnostic destination is unwritable", async () => {
  const root = await mkdtemp(join(tmpdir(), "goppi-test-timing-"))
  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
  try {
    const blocker = join(root, "blocker")
    await writeFile(blocker, "not a directory")

    await expect(
      new TestTimingReporter(join(blocker, "files.json")).onTestRunEnd([moduleResult]),
    ).resolves.toBeUndefined()
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("report unavailable"))
    expect(await readdir(root)).toEqual(["blocker"])
  } finally {
    warning.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})
