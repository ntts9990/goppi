import { createHash } from "node:crypto"
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, describe, expect, it } from "vitest"

import type { ApplicationCommandRequest } from "../../../src/application/command-contracts.js"
import { executeAssessmentCommand } from "../../../src/application/offline-assessment/command.js"
import { exportOperatorAnswerAssessment } from "../../../src/application/offline-assessment/exchange-export.js"
import { validateOperatorAnswerExchangeClosure } from "../../../src/application/offline-assessment/exchange-profile.js"
import {
  compareAuthenticatedStoredOperatorAnswerAssessments,
  inspectOperatorAnswerAssessment,
  inspectStoredOperatorAnswerAssessment,
  loadAuthenticatedOperatorAnswerExchangeSnapshot,
} from "../../../src/application/offline-assessment/service.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { approveCanarySaltEvalset, canaryLocations, runCapturedCli } from "../split-salt-canary.js"

const FIXTURE_ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../fixtures/legacy-offline-assessment",
)
const WRITER_CAPTURE_ROOT = join(FIXTURE_ROOT, "writer-capture")
const roots = new Set<string>()
const EXPORT_GOLDEN = [
  {
    name: "assessment.json",
    bytes: 1317,
    sha256: "ce74499b9d9a3df1ac64896bb893c8ba850c0f0566bcf824e3213c075289af63",
  },
  {
    name: "evidence-result.json",
    bytes: 1292,
    sha256: "348b735902d33dfe5b8581cdf3a2f27f72f521a989df9ce88aab52c977fbad7f",
  },
  {
    name: "schema.json",
    bytes: 7177,
    sha256: "7622dade4a321965250013432de9d194aae9a61c2509a57692168fb977468341",
  },
  {
    name: "ume1-schema.json",
    bytes: 13042,
    sha256: "871b3967641728aae20974368e382fb1b571b1432b873e704ad1aae52e645245",
  },
  {
    name: "manifest.json",
    bytes: 913,
    sha256: "f09bbe4eb2683a7820972e16951fc9674736c5f63af70fe3b35280e5c9f961df",
  },
] as const
const LEGACY_PROJECTION_GOLDEN = {
  "legacy-v1-terminal": {
    show: "91a627d3ec9a6e41dcdbb01f4fde9fe1505eaf8953dc9b0a838d1bc43bdb997e",
    stored: "e842173dec604265b42c895322d7fc753bf2f286fffc3f8ef1c6520bf4c23b58",
  },
  "legacy-v1-candidate": {
    show: "05c99f075b0d097b8cf1ce9d462b759598c2bb873b31f4d1508fdeb665480050",
    stored: "bcc641dbb1f4d6e0d72cd604b77310ae4e384b34270fa18917795aaf0bc77b2f",
  },
  "legacy-v1-blocked-controls": {
    show: "108aecba1447fb1e63a95930ea4a4da807107229fb458edcff77a58f7b4d466a",
    stored: "885b7c4aa2047be0430f2d3ba069afb04eb034355c08c43dcb38ee43593a4db3",
  },
  "legacy-v1-partial-operational": {
    show: "4851ebbcfb239add6589d28189af6cd33753ec041c950d60e9507c30930c472b",
    stored: "b9df47a1805ebeee928a2b14d00e644066a06a450c95a03cdd4c8e2203ec55c9",
  },
} as const
const LEGACY_PARTIAL_SHOW_GOLDEN =
  "46b96656175657ab3a91ac81af93beb3b4004e57214d8fc6b2adceb3cab49a23"
const LEGACY_COMPARISON_GOLDEN = [
  [
    "legacy-v1-terminal",
    "legacy-v1-candidate",
    "201f3d7aee318eb36ac2ec6377c3d951b35359a3e23eae97a4d52ea9881fdf58",
  ],
  [
    "legacy-v1-candidate",
    "legacy-v1-terminal",
    "08f54ffb59183250dde68ac8c7c5c7eb98bf8187bd20cfe11b55e303b02e5657",
  ],
  [
    "legacy-v1-terminal",
    "legacy-v1-terminal",
    "6723cf387cc5199529387803a267c9345305fede5ddd336e106729e613336a2b",
  ],
  [
    "legacy-v1-terminal",
    "legacy-v1-blocked-controls",
    "34448c2e8cbb3609d5e36a5bb0b8e2dc9ec026d84a844e24156c0e533c2b1355",
  ],
  [
    "legacy-v1-terminal",
    "legacy-v1-partial-operational",
    "f2d93c68fbf212e084ec93d9fb98c74ffe019ef31c017bc31704d30ec0c81bba",
  ],
] as const

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("legacy v1 stored offline assessment fixtures", () => {
  it("pins complete historical projection and comparison bytes, including incomplete state", async () => {
    const projectRoot = await materializeFixture()
    for (const [assessmentId, golden] of Object.entries(LEGACY_PROJECTION_GOLDEN)) {
      const shown = await inspectStoredOperatorAnswerAssessment({ projectRoot, assessmentId })
      const stored = await loadAuthenticatedOperatorAnswerExchangeSnapshot({
        projectRoot,
        assessmentId,
      })
      expect(hashCanonical(shown.outcome.assessment)).toBe(golden.show)
      expect(hashCanonical(stored.public_view)).toBe(golden.stored)
    }
    const partial = await inspectStoredOperatorAnswerAssessment({
      projectRoot,
      assessmentId: "legacy-v1-partial",
    })
    expect(hashCanonical(partial.outcome.assessment)).toBe(LEGACY_PARTIAL_SHOW_GOLDEN)
    for (const [baselineAssessmentId, candidateAssessmentId, golden] of LEGACY_COMPARISON_GOLDEN) {
      const comparison = await compareAuthenticatedStoredOperatorAnswerAssessments({
        projectRoot,
        baselineAssessmentId,
        candidateAssessmentId,
      })
      expect(hashCanonical(comparison)).toBe(golden)
    }
  })

  it("replays and shows completed terminal evidence through current read APIs", async () => {
    const projectRoot = await materializeFixture()

    const [snapshot, inspected, candidate, shown] = await Promise.all([
      loadAuthenticatedOperatorAnswerExchangeSnapshot({
        projectRoot,
        assessmentId: "legacy-v1-terminal",
      }),
      inspectStoredOperatorAnswerAssessment({
        projectRoot,
        assessmentId: "legacy-v1-terminal",
      }),
      inspectOperatorAnswerAssessment({
        projectRoot,
        assessmentId: "legacy-v1-candidate",
      }),
      executeAssessmentCommand({
        schema: "goppi.command_request.v1",
        command: "assessment",
        args: ["show", "--assessment", "legacy-v1-terminal"],
        format: "json",
        host: { kind: "cli", trusted: true, has_ui: false },
        system: {
          cwd: projectRoot,
          env: {},
          node_version: process.versions.node,
          platform: process.platform,
        },
      } satisfies ApplicationCommandRequest),
    ])

    expect(snapshot.public_view).toMatchObject({
      action: "assess_answers",
      view_state: "terminal",
      terminal_status: "complete",
      counts: { binary_true: 1, binary_false: 1, cases_not_provided: 1 },
    })
    expect(inspected).toMatchObject({
      kind: "historical",
      outcome: {
        invocation: {
          mode: "read_only_inspection",
          verifier_process_starts: {
            observed: 0,
            observed_not_started: 0,
            unresolved: 0,
            completeness: "complete",
          },
        },
        assessment: {
          action: "inspect_assessment",
          view_state: "terminal",
          terminal_status: "complete",
          controls: { controls_matched: 2 },
          counts: {
            cases_planned: 3,
            binary_true: 1,
            binary_false: 1,
            cases_not_provided: 1,
          },
        },
      },
    })
    expect(shown).toMatchObject({
      status: "success",
      code: "COMMAND_COMPLETED",
      exit_code: 0,
      data: {
        schema: "goppi.offline_answer_assessment_command.v1",
        invocation: {
          mode: "read_only_inspection",
          verifier_process_starts: { observed: 0, observed_not_started: 0, unresolved: 0 },
        },
        assessment: {
          action: "inspect_assessment",
          assessment_id: "legacy-v1-terminal",
          terminal_status: "complete",
        },
      },
    })
    expect(candidate).toMatchObject({
      invocation: { mode: "read_only_inspection" },
      assessment: {
        action: "inspect_assessment",
        view_state: "terminal",
        terminal_status: "complete",
        counts: { cases_planned: 3, binary_true: 0, binary_false: 2 },
        cases: [
          { case_id: "offline-case-001", disposition: "verifier_binary_false" },
          { case_id: "offline-case-002", disposition: "verifier_binary_false" },
          { case_id: "offline-case-004", disposition: "not_provided" },
        ],
      },
    })
    await expect(readdir(join(projectRoot, ".goppi/native-attempts"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("reads an exact terminal project captured from the historical writer", async () => {
    const projectRoot = await materializeFixture(WRITER_CAPTURE_ROOT)

    const stored = await inspectStoredOperatorAnswerAssessment({
      projectRoot,
      assessmentId: "legacy-v1-writer-capture",
    })

    expect(stored).toMatchObject({
      kind: "historical",
      outcome: {
        invocation: {
          mode: "read_only_inspection",
          verifier_process_starts: {
            observed: 0,
            observed_not_started: 0,
            unresolved: 0,
            completeness: "complete",
          },
        },
        assessment: {
          action: "inspect_assessment",
          assessment_id: "legacy-v1-writer-capture",
          view_state: "terminal",
          terminal_status: "complete",
          controls: { controls_matched: 2 },
          counts: {
            cases_planned: 3,
            submissions_provided: 2,
            cases_not_provided: 1,
            binary_true: 1,
            binary_false: 1,
          },
        },
      },
    })
    expect(hashCanonical(stored.outcome.assessment)).toBe(
      "5f7a425194ef2f574aa20c6dd8f5adbc3fc8676e7172a73e529e7b06680d5841",
    )
    await expect(readdir(join(projectRoot, ".goppi/native-attempts"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("compares two authenticated historical v1 results in both directions", async () => {
    const projectRoot = await materializeFixture()

    const [forward, reverse, same] = await Promise.all([
      compareAuthenticatedStoredOperatorAnswerAssessments({
        projectRoot,
        baselineAssessmentId: "legacy-v1-terminal",
        candidateAssessmentId: "legacy-v1-candidate",
      }),
      compareAuthenticatedStoredOperatorAnswerAssessments({
        projectRoot,
        baselineAssessmentId: "legacy-v1-candidate",
        candidateAssessmentId: "legacy-v1-terminal",
      }),
      compareAuthenticatedStoredOperatorAnswerAssessments({
        projectRoot,
        baselineAssessmentId: "legacy-v1-terminal",
        candidateAssessmentId: "legacy-v1-terminal",
      }),
    ])

    expect(forward).toMatchObject({
      comparison_state: "eligible_descriptive",
      comparison_digest: "sha256:312002c0e262c3d7aeb238be303c86f772c97bf39c572d5c50adbb523ccfed67",
      binary_cells: { one_to_one: 0, one_to_zero: 1, zero_to_one: 0, zero_to_zero: 1 },
      source_local_authentication_checked: true,
    })
    expect(reverse).toMatchObject({
      comparison_state: "eligible_descriptive",
      comparison_digest: "sha256:d9c03ec4b3a05b5fb1b2b1bbf036c13af368afe1666e7d6e5437390e2e9d9c98",
      binary_cells: { one_to_one: 0, one_to_zero: 0, zero_to_one: 1, zero_to_zero: 1 },
      source_local_authentication_checked: true,
    })
    expect(reverse.comparison_digest).not.toBe(forward.comparison_digest)
    expect(same).toMatchObject({
      comparison_state: "not_comparable",
      mismatch_reasons: ["same_assessment"],
      source_local_authentication_checked: true,
    })
    await expect(readdir(join(projectRoot, ".goppi/native-attempts"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("reconstructs historical blocked and partial-operational terminal variants", async () => {
    const projectRoot = await materializeFixture()

    const [
      blocked,
      partialOperational,
      blockedSnapshot,
      partialSnapshot,
      blockedComparison,
      partialComparison,
    ] = await Promise.all([
      inspectStoredOperatorAnswerAssessment({
        projectRoot,
        assessmentId: "legacy-v1-blocked-controls",
      }),
      inspectStoredOperatorAnswerAssessment({
        projectRoot,
        assessmentId: "legacy-v1-partial-operational",
      }),
      loadAuthenticatedOperatorAnswerExchangeSnapshot({
        projectRoot,
        assessmentId: "legacy-v1-blocked-controls",
      }),
      loadAuthenticatedOperatorAnswerExchangeSnapshot({
        projectRoot,
        assessmentId: "legacy-v1-partial-operational",
      }),
      compareAuthenticatedStoredOperatorAnswerAssessments({
        projectRoot,
        baselineAssessmentId: "legacy-v1-terminal",
        candidateAssessmentId: "legacy-v1-blocked-controls",
      }),
      compareAuthenticatedStoredOperatorAnswerAssessments({
        projectRoot,
        baselineAssessmentId: "legacy-v1-terminal",
        candidateAssessmentId: "legacy-v1-partial-operational",
      }),
    ])

    expect(blocked).toMatchObject({
      kind: "historical",
      outcome: {
        invocation: {
          mode: "read_only_inspection",
          verifier_process_starts: { observed: 0, observed_not_started: 0, unresolved: 0 },
        },
        assessment: {
          view_state: "terminal",
          terminal_status: "blocked_controls",
          controls: { controls_matched: 1, controls_mismatched: 1 },
          counts: { cases_planned: 3, not_started: 2, cases_not_provided: 1 },
          cases: [
            { case_id: "offline-case-001", disposition: "not_started" },
            { case_id: "offline-case-002", disposition: "not_started" },
            { case_id: "offline-case-004", disposition: "not_provided" },
          ],
        },
      },
    })
    expect(partialOperational).toMatchObject({
      kind: "historical",
      outcome: {
        invocation: {
          mode: "read_only_inspection",
          verifier_process_starts: { observed: 0, observed_not_started: 0, unresolved: 0 },
        },
        assessment: {
          view_state: "terminal",
          terminal_status: "partial_operational",
          controls: { controls_matched: 2 },
          counts: {
            cases_planned: 3,
            unknown: 1,
            indeterminate: 1,
            operational_failure: 1,
          },
          cases: [
            { case_id: "offline-case-001", disposition: "verifier_unknown" },
            { case_id: "offline-case-002", disposition: "verifier_indeterminate" },
            { case_id: "offline-case-004", disposition: "operational_failure" },
          ],
        },
      },
    })
    expect(blockedSnapshot.public_view).toMatchObject({
      action: "assess_answers",
      terminal_status: "blocked_controls",
      next_command:
        "goppi evalset inspect-assessment --assessment legacy-v1-blocked-controls --human",
    })
    expect(partialSnapshot.public_view).toMatchObject({
      action: "assess_answers",
      terminal_status: "partial_operational",
      next_command:
        "goppi evalset inspect-assessment --assessment legacy-v1-partial-operational --human",
    })
    expect(blockedComparison).toMatchObject({
      comparison_state: "diagnostic_only",
      diagnostic_reasons: ["control_qualification_failed", "terminal_not_complete"],
      source_local_authentication_checked: true,
    })
    expect(partialComparison).toMatchObject({
      comparison_state: "diagnostic_only",
      diagnostic_reasons: ["terminal_not_complete"],
      source_local_authentication_checked: true,
    })
    await expect(readdir(join(projectRoot, ".goppi/native-attempts"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("exports an exact five-file authenticated closure", async () => {
    const projectRoot = await materializeFixture()

    const exportParent = await mkdtemp(join(tmpdir(), "goppi-legacy-v1-export-"))
    roots.add(exportParent)
    const outputRoot = join(exportParent, "exchange")
    const exported = await exportOperatorAnswerAssessment({
      projectRoot,
      assessmentId: "legacy-v1-terminal",
      outputRoot,
    })
    const artifacts = await Promise.all(
      EXPORT_GOLDEN.map(async ({ name }) => ({
        name,
        bytes: await readFile(join(outputRoot, name)),
      })),
    )
    expect(exported).toMatchObject({
      status: "exported",
      assessment_id: "legacy-v1-terminal",
      terminal_status: "complete",
      subject_count: 3,
      source_local_authentication_checked: true,
    })
    expect(validateOperatorAnswerExchangeClosure(artifacts).manifest.content_digest).toBe(
      exported.manifest_digest,
    )
    expect(
      artifacts.map(({ name, bytes }) => ({
        name,
        bytes: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      })),
    ).toEqual(EXPORT_GOLDEN)
  })

  it("reports an authenticated partial row prefix as activity unknown without process starts", async () => {
    const projectRoot = await materializeFixture()

    const inspected = await inspectOperatorAnswerAssessment({
      projectRoot,
      assessmentId: "legacy-v1-partial",
    })

    expect(inspected).toMatchObject({
      invocation: {
        mode: "read_only_inspection",
        verifier_process_starts: {
          observed: 0,
          observed_not_started: 0,
          unresolved: 0,
          completeness: "complete",
        },
      },
      assessment: {
        view_state: "activity_unknown",
        terminal_status: null,
        next_action: "investigate_unresolved_activity",
        counts: { count_scope: "authenticated_prefix", cases_planned: 3 },
        cases: [],
      },
    })
    await expect(readdir(join(projectRoot, ".goppi/native-attempts"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("rejects a canonical stored artifact whose authenticated content was changed", async () => {
    const projectRoot = await materializeFixture()
    const intentPath = join(
      projectRoot,
      ".goppi/offline-assessments/legacy-v1-terminal/intent.json",
    )
    const original = await readFile(intentPath, "utf8")
    await writeFile(intentPath, original.replace('"fixture-agent"', '"changed-agent"'), {
      mode: 0o600,
    })

    await expect(
      inspectOperatorAnswerAssessment({
        projectRoot,
        assessmentId: "legacy-v1-terminal",
      }),
    ).rejects.toMatchObject({ code: "OFFLINE_ASSESSMENT_ARTIFACT_INVALID" })
    await expect(readdir(join(projectRoot, ".goppi/native-attempts"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("refuses historical inspection when its original integrity key is lost", async () => {
    const projectRoot = await materializeFixture()
    await rm(join(projectRoot, ".goppi/local-integrity/key.json"))

    await expect(
      inspectStoredOperatorAnswerAssessment({
        projectRoot,
        assessmentId: "legacy-v1-terminal",
      }),
    ).rejects.toMatchObject({ code: "OFFLINE_ASSESSMENT_ARTIFACT_INVALID" })
    await expect(readdir(join(projectRoot, ".goppi/native-attempts"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("rejects a copied completed directory under another assessment identity", async () => {
    const projectRoot = await materializeFixture()
    await cp(
      join(projectRoot, ".goppi/offline-assessments/legacy-v1-terminal"),
      join(projectRoot, ".goppi/offline-assessments/copied-history"),
      { recursive: true },
    )

    await expect(
      inspectStoredOperatorAnswerAssessment({
        projectRoot,
        assessmentId: "copied-history",
      }),
    ).rejects.toMatchObject({ code: "OFFLINE_ASSESSMENT_ARTIFACT_INVALID" })
  })
})

function hashCanonical(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex")
}

type FixtureManifest = Readonly<{
  schema: "goppi.legacy_offline_assessment_fixture_manifest.v1"
  files: readonly Readonly<{ path: string; bytes: number; sha256: string }>[]
}>

describe("legacy assessment export and the evaluation-set split salt", () => {
  it("never reads an approved evaluation set, so its salt stays out of the exchange", async () => {
    const salt = "split-salt-canary-a4d27e9b0c3f6185"
    const projectRoot = await materializeFixture()
    await approveCanarySaltEvalset(projectRoot, salt)
    expect(await canaryLocations(join(projectRoot, ".goppi/evalset/approved"), salt)).not.toEqual(
      [],
    )
    const parent = await mkdtemp(join(tmpdir(), "goppi-legacy-salt-canary-"))
    roots.add(parent)

    const runs = []
    for (const format of ["--json", "--human"])
      runs.push(
        await runCapturedCli(
          [
            "evalset",
            "export-assessment",
            "--assessment",
            "legacy-v1-terminal",
            "--output",
            join(parent, `exchange${format}`),
            format,
          ],
          projectRoot,
        ),
      )

    expect(runs.map(({ exit }) => exit)).toEqual([0, 0])
    for (const { stdout, stderr } of runs) expect(`${stdout}${stderr}`).not.toContain(salt)
    expect(await readdir(parent)).toHaveLength(2)
    expect(await canaryLocations(parent, salt)).toEqual([])
  })
})

async function materializeFixture(fixtureRoot = FIXTURE_ROOT): Promise<string> {
  const projectRoot = await mkdtemp(join(tmpdir(), "goppi-legacy-v1-project-"))
  roots.add(projectRoot)
  const manifest = JSON.parse(
    await readFile(join(fixtureRoot, "manifest.json"), "utf8"),
  ) as FixtureManifest
  expect(manifest.schema).toBe("goppi.legacy_offline_assessment_fixture_manifest.v1")

  for (const file of manifest.files) {
    const source = join(fixtureRoot, "project", file.path)
    const target = join(projectRoot, file.path)
    const bytes = await readFile(source)
    expect(bytes.byteLength).toBe(file.bytes)
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(file.sha256)
    const text = bytes.toString("utf8")
    expect(text).toBe(`${canonicalJson(JSON.parse(text))}\n`)
    await ensurePrivateDirectory(dirname(target), projectRoot)
    await writeFile(target, bytes, { mode: 0o600 })
    expect((await stat(target)).mode & 0o777).toBe(0o600)
  }
  return projectRoot
}

async function ensurePrivateDirectory(path: string, projectRoot: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  for (let current = path; current.startsWith(projectRoot); current = dirname(current)) {
    await chmod(current, 0o700)
    expect((await stat(current)).mode & 0o777).toBe(0o700)
    if (current === projectRoot) break
  }
}
