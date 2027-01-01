import { realpath, rm } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { runLocalNativeCycle } from "../../src/application/live-execution/cycle.js"
import { createLegacyTerminalClosureFixtures } from "./legacy-terminal-closure-fixtures.js"
import { canaryLocations, runCapturedCli, treeEntries } from "./split-salt-canary.js"

const { roots, nativeFixture, temporaryRoot } = createLegacyTerminalClosureFixtures(
  new Set<string>(),
)

// The local example's published synthetic salt. Only the example module spells it, so a project
// holds it only where drafting stored the split.
const SALT = "local-docker-synthetic-split-18"
// The example runner prints each answer as JSON with an "answer" key. Its source and the sealed
// verifier spell the answer schema but write that key as a JavaScript identifier, so the key in
// JSON form, raw or escaped inside another string, appears only where an answer itself was kept.
const ANSWER_SCHEMA = "goppi.synthetic_arithmetic_answer.v1"
const ANSWER_KEYS = ['"answer"', '\\"answer\\"']
const ANSWER_CODE_ROLES = new Set(["baseline_snapshot", "candidate_snapshot", "sealed_plan"])
// A closure keeps every collected file as a base64 object; the salt may appear only decoded there.
const CLOSURE_OBJECT =
  /^\.goppi\/legacy-terminal-closures\/private\/[a-f0-9]{64}\/objects\/sha256\/([a-f0-9]{64})\.json \(decoded\)$/u
const PRIVATE_LINE =
  "Private: contains the split salt, harness snapshots and raw execution records; keep with .goppi private material, never in shared or sync folders"

const ClosureResultSchema = z.object({
  data: z.object({
    closure_id: z.string(),
    archive_root: z.string(),
    private_contents: z.array(z.string()),
    handling: z.string(),
    entries: z.array(z.object({ raw_sha256: z.string(), roles: z.array(z.string()) })),
  }),
})

// Four closures of one native run take about 50 s alone and pass 60 s under a loaded parallel run.
vi.setConfig({ testTimeout: 120_000 })

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("terminal closure and the split salt", () => {
  it("keeps the salt inside closure objects only and names what the closure holds", async () => {
    const project = await nativeFixture()
    await runLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: project.root,
      plan: project.plan,
      runAlias: "salt-canary",
      resolveCredential: project.resolveCredential,
    })
    expect(await canaryLocations(join(project.root, ".goppi/evalset/approved"), SALT)).not.toEqual(
      [],
    )
    const outputs = await temporaryRoot("salt-canary-outputs")
    const archive = (format: string, leaf: string) =>
      runCapturedCli(
        [
          "run",
          "archive-terminal",
          "--run",
          "salt-canary",
          "--output",
          join(outputs, leaf),
          "--writers-quiesced",
          format,
        ],
        project.root,
      )

    const archived = await archive("--json", "archive")
    const archivedHuman = await archive("--human", "archive-human")
    const closure = ClosureResultSchema.parse(JSON.parse(archived.stdout)).data
    const destination = await temporaryRoot("salt-canary-destination")
    const humanDestination = await temporaryRoot("salt-canary-human-destination")
    const restore = (format: string, cwd: string) =>
      runCapturedCli(
        [
          "run",
          "restore-terminal",
          "--archive-root",
          join(outputs, "archive"),
          "--closure",
          closure.closure_id,
          format,
        ],
        cwd,
      )
    const restored = [
      await restore("--json", destination),
      await restore("--human", humanDestination),
    ]
    const shown = await Promise.all(
      ["--json", "--human"].map((format) =>
        runCapturedCli(
          ["run", "show-terminal", "--closure", closure.closure_id, format],
          destination,
        ),
      ),
    )
    const exportTerminal = (format: string, leaf: string) =>
      runCapturedCli(
        [
          "run",
          "export-terminal",
          "--closure",
          closure.closure_id,
          "--output",
          join(outputs, leaf),
          format,
        ],
        destination,
      )
    const exported = await exportTerminal("--json", "export")
    const exportedHuman = await exportTerminal("--human", "export-human")

    const rolesByObject = new Map(
      closure.entries.map((entry) => [entry.raw_sha256.slice("sha256:".length), entry.roles]),
    )
    const runs = [archived, archivedHuman, ...restored, ...shown, exported, exportedHuman]
    expect(runs.map(({ exit }) => exit)).toEqual(runs.map(() => 0))
    for (const { stdout, stderr } of runs) expect(`${stdout}${stderr}`).not.toContain(SALT)

    for (const leaf of ["archive", "archive-human", "export", "export-human"]) {
      const tree = join(outputs, leaf)
      const found = await canaryLocations(tree, SALT)
      expect(found).not.toEqual([])
      expect(found.filter((path) => !CLOSURE_OBJECT.test(path))).toEqual([])
      const entries = await treeEntries(tree)
      expect(entries.filter(({ kind }) => kind !== "directory" && kind !== "file")).toEqual([])
      for (const entry of entries)
        expect([entry.path, entry.mode]).toEqual([
          entry.path,
          entry.kind === "directory" ? 0o700 : 0o600,
        ])
      // The scan reads decoded objects: the code that writes and checks answers is found, and
      // only there. No kept record holds an answer.
      const answerCode = await canaryLocations(tree, ANSWER_SCHEMA)
      expect(answerCode).not.toEqual([])
      expect(
        answerCode
          .flatMap((path) => rolesByObject.get(CLOSURE_OBJECT.exec(path)?.[1] ?? "") ?? [path])
          .filter((role) => !ANSWER_CODE_ROLES.has(role)),
      ).toEqual([])
      for (const key of ANSWER_KEYS) expect(await canaryLocations(tree, key)).toEqual([])
    }

    const exportedClosure = ClosureResultSchema.parse(JSON.parse(exported.stdout)).data
    for (const result of [closure, exportedClosure]) {
      expect(result.private_contents).toEqual([
        "harness_snapshots",
        "raw_execution_records",
        "split_salt",
      ])
      expect(result.handling).toBe("keep_with_private_material_never_shared_or_synced")
      const roles = new Set(result.entries.flatMap((entry) => entry.roles))
      for (const role of [
        "approved_evalset",
        "baseline_snapshot",
        "candidate_snapshot",
        "authenticated_result",
      ])
        expect(roles.has(role)).toBe(true)
    }
    expect(closure.archive_root).toBe(join(await realpath(outputs), "archive"))
    for (const human of [archivedHuman, exportedHuman]) {
      expect(human.stdout).toContain("\nFiles: ")
      expect(human.stdout).toContain(`\n${PRIVATE_LINE}\n`)
    }
  })
})
