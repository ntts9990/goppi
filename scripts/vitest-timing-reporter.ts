import { randomUUID } from "node:crypto"
import { mkdir, rename, rm, writeFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"

import type { Reporter, TestModule } from "vitest/node"

const DEFAULT_REPORT = "qa-evidence/vitest-timing/product-files.json"

function duration(value: number | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
}

function fileTiming(testModule: TestModule) {
  const diagnostic = testModule.diagnostic()
  return {
    file: testModule.relativeModuleId,
    state: testModule.state(),
    test_span_ms: duration(diagnostic.duration),
    collect_ms: duration(diagnostic.collectDuration),
    setup_ms: duration(diagnostic.setupDuration),
    prepare_ms: duration(diagnostic.prepareDuration),
    environment_ms: duration(diagnostic.environmentSetupDuration),
  }
}

// biome-ignore lint/style/noDefaultExport: Vitest loads custom reporters through a default export.
export default class TestTimingReporter implements Reporter {
  private readonly outputPath: string

  constructor(outputPath: string = DEFAULT_REPORT) {
    this.outputPath = resolve(outputPath)
  }

  async onTestRunEnd(testModules: ReadonlyArray<TestModule>): Promise<void> {
    const temporaryPath = `${this.outputPath}.${process.pid}.${randomUUID()}.tmp`
    try {
      const report = {
        schema: "goppi.vitest_file_timings.v1",
        generated_at: new Date().toISOString(),
        files: testModules
          .map(fileTiming)
          .sort((left, right) => left.file.localeCompare(right.file)),
      }
      await mkdir(dirname(this.outputPath), { recursive: true, mode: 0o700 })
      await writeFile(temporaryPath, `${JSON.stringify(report)}\n`, { flag: "wx", mode: 0o600 })
      await rename(temporaryPath, this.outputPath)
    } catch (cause) {
      await rm(temporaryPath, { force: true }).catch(() => undefined)
      const code = cause && typeof cause === "object" && "code" in cause ? cause.code : "unknown"
      try {
        console.warn(`goppi test timing: report unavailable (${String(code)})`)
      } catch {
        // Timing is advisory; a broken diagnostic stream cannot change the test result.
      }
    }
  }
}
