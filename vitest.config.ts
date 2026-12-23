import { defineConfig } from "vitest/config"

import DurationSequencer from "./scripts/vitest-duration-sequencer.js"
import TestTimingReporter from "./scripts/vitest-timing-reporter.js"

// biome-ignore lint/style/noDefaultExport: Vitest loads its root configuration through a default export.
export default defineConfig({
  test: {
    include: ["tests/**/*.{test,spec}.?(c|m)[jt]s?(x)"],
    globalSetup: ["tests/support/native-temporary-root.ts"],
    // Filesystem and child-process tests can exceed Vitest's 5 s default on a shared host.
    // Keep the deadline finite without failing an otherwise completed run under contention:
    // tests that take about 2 s on a fast workstation took 7-10 s on a GitHub-hosted 2-vCPU
    // runner (December 2026).
    testTimeout: 30_000,
    // Hooks start processes too. Vitest's 10 s default ended a full run on a busy Mac in a hook that
    // takes about 2 s alone and gives the process it starts 20 s.
    hookTimeout: 120_000,
    ...(process.env["GOPPI_VITEST_TIMING"] === "1"
      ? {
          reporters: [
            "default" as const,
            ...(process.env["GITHUB_ACTIONS"] === "true" ? (["github-actions"] as const) : []),
            new TestTimingReporter(),
          ],
        }
      : {}),
    maxWorkers: 2,
    // `--shard` takes a share planned from recorded file times, not a slice of path-hash order.
    sequence: { sequencer: DurationSequencer },
  },
})
