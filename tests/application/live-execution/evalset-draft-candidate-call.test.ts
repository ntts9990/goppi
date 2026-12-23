import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import { z } from "zod"
import { refuseLiveCommand } from "../../../src/application/live-command.js"
import { createLocalCommandPort } from "../../../src/application/live-execution/command.js"
import { createApplicationCommandService } from "../../../src/application/orchestration/command-service.js"
import { runCli } from "../../../src/cli/run.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import {
  CANDIDATE_JSON_SCORER_ID,
  CandidateJsonCallSchema,
  calculateCandidateJsonCallDigest,
  candidateJsonInvocation,
} from "../../../src/evalset/candidate-call-contracts.js"
import { assignSplit } from "../../../src/evalset/split.js"
import { createCompareVerifierProgram } from "../../../src/verifier/compare-verifier-scripts.js"

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("goppi evalset draft candidate call nonce", () => {
  it("rejects NFC-colliding JSON keys before writing a draft", async () => {
    const project = await createProject()
    const spec = authoringSpec()
    await project.writeSpec({
      ...spec,
      cases: spec.cases.map((evalCase, index) =>
        index === 0
          ? {
              ...evalCase,
              verifier_body: canonicalJson({
                schema: "goppi.compare_expected.v1",
                kind: "json",
                expected_file: "expected.json",
                expected: '{"caf\u00e9":1,"cafe\u0301":2}',
              }),
            }
          : evalCase,
      ),
    })
    const before = await project.files()

    const drafted = await project.draft()

    expect(drafted.exitCode).toBe(3)
    expect(await project.files()).toEqual(before)
  })
  it("refuses a nonce written into the authoring spec before writing anything", async () => {
    const project = await createProject()
    await project.writeSpec(authoringSpec({ commitment_nonce: "0".repeat(64) }))
    const before = await project.files()

    const drafted = await project.draft()

    expect(drafted.exitCode).toBe(3)
    expect(drafted.result).toMatchObject({
      status: "refused",
      code: "COMMAND_INPUT_INVALID",
      data: {
        failure_code: "LOCAL_COMMAND_INPUT_INVALID",
        invalid_fields: ["cases[0].candidate_call", "cases[1].candidate_call"],
        remediation: expect.stringContaining("commitment_nonce"),
      },
    })
    expect(await project.files()).toEqual(before)
  })

  it("keeps the general spec guidance for any other invalid call field", async () => {
    const project = await createProject()
    await project.writeSpec(authoringSpec({ commitmentNonce: "0".repeat(64) }))
    const before = await project.files()

    const drafted = await project.draft()

    expect(drafted.exitCode).toBe(3)
    expect(drafted.result).toMatchObject({
      status: "refused",
      code: "COMMAND_INPUT_INVALID",
      data: {
        failure_code: "LOCAL_COMMAND_INPUT_INVALID",
        remediation: "Use the exact command syntax and a strict project-relative JSON spec.",
      },
    })
    expect(drafted.result).not.toHaveProperty("data.invalid_fields")
    expect(await project.files()).toEqual(before)
  })

  it("generates a private 256-bit nonce for each call and reuses it on a redraft", async () => {
    const project = await createProject()
    const spec = authoringSpec()
    await project.writeSpec(spec)
    const specText = await project.readSpec()

    const drafted = await project.draft()
    expect(drafted.exitCode).toBe(0)
    const output = DraftOutputSchema.parse(drafted.result).data
    const calls = await project.privateCalls(output.evalset_digest)
    const nonces = spec.cases.map((authored) => {
      const call = calls.get(authored.case_id)
      if (call === undefined) throw new Error("missing private call")
      expect(candidateJsonInvocation(call)).toEqual(authored.candidate_call)
      expect(call.commitment_nonce).toMatch(/^[a-f0-9]{64}$/u)
      return call.commitment_nonce
    })
    // Both cases call src/answer.mjs#answer; each still gets its own nonce.
    expect(new Set(nonces).size).toBe(spec.cases.length)

    const publicDraft = await project.publicDraft(output.draft_digest)
    for (const publicCase of PublicDraftSchema.parse(JSON.parse(publicDraft)).evalset.cases) {
      const call = calls.get(publicCase.case_id)
      if (call === undefined) throw new Error("missing private call")
      expect(publicCase.candidate_call_digest).toBe(calculateCandidateJsonCallDigest(call))
    }
    for (const nonce of nonces) {
      expect(publicDraft).not.toContain(nonce)
      expect(drafted.stdout).not.toContain(nonce)
    }
    expect(await project.readSpec()).toBe(specText)

    const redrafted = await project.draft()
    expect(DraftOutputSchema.parse(redrafted.result).data.draft_digest).toBe(output.draft_digest)

    const other = await createProject()
    await other.writeSpec(spec)
    const otherOutput = DraftOutputSchema.parse((await other.draft()).result).data
    const otherCalls = await other.privateCalls(otherOutput.evalset_digest)
    for (const [index, authored] of spec.cases.entries()) {
      expect(otherCalls.get(authored.case_id)?.commitment_nonce).not.toBe(nonces[index])
    }
    expect(otherOutput.evalset_digest).not.toBe(output.evalset_digest)
  })
})

const CASE_IDS = ["cn1-call-a", "cn1-call-b"] as const

const DraftOutputSchema = z.object({
  status: z.literal("success"),
  data: z.object({
    action: z.literal("evalset_draft"),
    draft_digest: z.string(),
    evalset_digest: z.string(),
  }),
})

const PublicDraftSchema = z.object({
  evalset: z.object({
    cases: z.array(z.object({ case_id: z.string(), candidate_call_digest: z.string() })),
  }),
})

const PrivateCallsSchema = z.union([
  z.object({
    explore_cases: z.array(z.object({ case_id: z.string(), candidate_call: z.unknown() })),
  }),
  z.object({
    confirm_cases: z.array(z.object({ case_id: z.string(), candidate_call: z.unknown() })),
  }),
])

async function createProject() {
  const root = await mkdtemp(join(tmpdir(), "goppi-candidate-call-draft-"))
  roots.push(root)
  const execute = createApplicationCommandService({
    executeLiveCommand: refuseLiveCommand,
    executeLocalCommand: createLocalCommandPort({ resolveCredential: async () => ({}) }),
  })
  const cli = async (argv: readonly string[]) => {
    let stdout = ""
    const exitCode = await runCli(
      [...argv, "--json-envelope"],
      {
        cwd: root,
        env: {},
        platform: process.platform,
        nodeVersion: "24.20.0",
        stdout: (text) => {
          stdout += text
        },
        stderr: () => {},
      },
      execute,
    )
    return { exitCode, stdout, result: JSON.parse(stdout) as unknown }
  }
  const initialized = await cli(["init", "example", "--scenario", "better"])
  const specPath = z
    .object({ data: z.object({ paths: z.object({ evalset_authoring: z.string() }) }) })
    .parse(initialized.result).data.paths.evalset_authoring
  return {
    writeSpec: (spec: unknown) => writeFile(join(root, specPath), JSON.stringify(spec), "utf8"),
    readSpec: () => readFile(join(root, specPath), "utf8"),
    draft: () => cli(["evalset", "draft", "--spec", specPath]),
    files: () => listFiles(join(root, ".goppi")),
    publicDraft: (draftDigest: string) =>
      readFile(join(root, ".goppi/evalset/draft", `${hex(draftDigest)}.json`), "utf8"),
    privateCalls: async (evalsetDigest: string) => {
      const calls = new Map<string, z.infer<typeof CandidateJsonCallSchema>>()
      for (const name of ["explore.json", "confirm.json"]) {
        const path = join(root, ".goppi/evalset/private", hex(evalsetDigest), name)
        const artifact = PrivateCallsSchema.parse(JSON.parse(await readFile(path, "utf8")))
        const cases = "explore_cases" in artifact ? artifact.explore_cases : artifact.confirm_cases
        for (const item of cases)
          calls.set(item.case_id, CandidateJsonCallSchema.parse(item.candidate_call))
      }
      return calls
    },
  }
}

function authoringSpec(callExtra: Readonly<Record<string, string>> = {}) {
  return {
    schema: "goppi.evalset_authoring_spec.v1" as const,
    evalset_id: "cn1-candidate-call-nonce",
    created_at: "2026-11-16T00:00:00Z",
    classification: "synthetic_fixture" as const,
    split_policy: splitPolicy(),
    cases: CASE_IDS.map((caseId, index) => ({
      case_id: caseId,
      family: "cn1-candidate-call",
      instruction: `Export answer() from src/answer.mjs returning {"value":${index + 1}}.`,
      verifier: { verifier_id: CANDIDATE_JSON_SCORER_ID, outcome: "binary" as const },
      budget: { max_steps: 1, max_tokens: 64, max_cost_usd: 0, timeout_ms: 5_000 },
      source: { kind: "synthetic" as const, reference: `cn1/${caseId}` },
      verifier_body: createCompareVerifierProgram({
        kind: "json",
        expected: JSON.stringify({ value: index + 1 }),
      }).body,
      candidate_call: {
        schema: "goppi.candidate_json_call.v1" as const,
        module_path: "src/answer.mjs",
        export_name: "answer",
        arguments: [] as const,
        ...callExtra,
      },
    })),
  }
}

/** Puts the two cases in different splits, so draft has explore and confirm material. */
function splitPolicy() {
  for (let index = 0; index < 1_000; index += 1) {
    const policy = {
      schema: "goppi.split_policy.v1" as const,
      algorithm: "sha256_threshold_v1" as const,
      salt: `cn1-candidate-call-nonce-${index}`,
      confirm_fraction: 0.5,
    }
    if (assignSplit(CASE_IDS[0], policy) !== assignSplit(CASE_IDS[1], policy)) return policy
  }
  throw new Error("no salt splits the two cases")
}

async function listFiles(directory: string): Promise<readonly string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()
}

function hex(digest: string): string {
  return digest.slice("sha256:".length)
}
