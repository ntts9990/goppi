import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
  type ApplicationCommandRequest,
  sealApplicationCommandResult,
} from "../../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import { runStoredCommand } from "./fake-provider-project.js"

let root: string

/** The capture script beside `goppi-0.0.5-compatible-endpoint` made these records. */
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "goppi-published-limit-stops-"))
  const fixture = JSON.parse(
    await readFile(
      new URL("../../fixtures/stdout-limit-records/goppi-0.0.5.json", import.meta.url),
      "utf8",
    ),
  ) as { producer: unknown; files: Record<string, string> }
  expect(fixture.producer).toEqual({ package: "@ntts9990/goppi", version: "0.0.5" })
  for (const [path, text] of Object.entries(fixture.files)) {
    await mkdir(dirname(join(root, path)), { recursive: true, mode: 0o700 })
    await writeFile(join(root, path), text, { mode: 0o600 })
  }
  await writeFile(join(root, "unused-grant.json"), "{}", { mode: 0o600 })
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

async function humanText(command: ApplicationCommandRequest["command"], args: readonly string[]) {
  return renderApplicationCommand(await runStoredCommand(root, command, args))
}

const BASELINE = ["--run", "stored-baseline"]
const PAIRED = ["--run", "stored-paired"]

describe("runs of the published Goppi 0.0.5 in which the stdout limit stopped a correct answer", () => {
  it.each<[string, ApplicationCommandRequest["command"], string[], string]>([
    ["run show", "run", ["show", ...PAIRED], "baseline 4 attempts, candidate 0 attempts"],
    ["gate", "gate", PAIRED, "baseline 4 attempts, candidate 0 attempts"],
    ["report", "report", PAIRED, "baseline 4 attempts, candidate 0 attempts"],
    ["baseline inspect", "baseline", ["inspect", ...BASELINE], "2 attempts"],
    // A completed alias returns its stored result, so `execute` shows old records too.
    [
      "baseline execute",
      "baseline",
      ["execute", ...BASELINE, "--authorization", "unused-grant.json"],
      "2 attempts",
    ],
  ])("say so in goppi %s", async (_name, command, args, attempts) => {
    const text = await humanText(command, args)
    expect(text).toContain(
      `Stopped by the stdout limit: ${attempts}. The limit is resources.stdout_bytes in the plan (65536 bytes).`,
    )
    expect(text).toContain("Goppi stopped these attempts before the end and counts them as failed,")
  })

  it.each([
    ["better", true],
    ["worse", true],
    ["unchanged", true],
    ["incomplete", false],
    ["not_measured", false],
  ] as const)(
    "warn about the comparison for the observed change %s: %s, without a comparison result",
    async (observedChange, warns) => {
      const shown = await runStoredCommand(root, "gate", PAIRED)
      const none = { checked: 4, not_checked: 0, stopped_before_answer: 0, output_limit: 0 }
      const rest = { before_output_limit: 0, limit_unknown: 0, other_cut_responses: 0 }
      const data = {
        ...(shown.data as Readonly<Record<string, unknown>>),
        observed_change: observedChange,
        comparison_result: "not_available",
        comparison_result_reason: "stage_closed",
        cut_answers: {
          baseline: { ...none, ...rest, output_limit: 4 },
          candidate: { ...none, ...rest },
        },
      }
      const { content_digest: _digest, ...result } = shown
      const text = renderApplicationCommand(sealApplicationCommandResult({ ...result, data }))
      expect(text).toContain("Cut answers: baseline 4 of 4, candidate 0 of 4.")
      expect(text.includes("Caution: the baseline has more cut answers.")).toBe(warns)
      expect(text.includes("They can change the comparison result.")).toBe(warns)
    },
  )
})
