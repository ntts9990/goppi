import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { z } from "zod"
import { refuseLiveCommand } from "../../../src/application/live-command.js"
import { createLocalCommandPort } from "../../../src/application/live-execution/command.js"
import { createApplicationCommandService } from "../../../src/application/orchestration/command-service.js"
import { runCli } from "../../../src/cli/run.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import { CANDIDATE_JSON_SCORER_ID } from "../../../src/evalset/candidate-call-contracts.js"
import { assignSplit } from "../../../src/evalset/split.js"
import { createCompareVerifierProgram } from "../../../src/verifier/compare-verifier-scripts.js"

// CLI projects shared by the split salt draft and approval tests.

// The key formula is restated here rather than imported, so a drifted key fails these tests.
const SPLIT_SALT_KEY_DOMAIN = "goppi:private-split-salt-key:v1"
const SPEC_PATH = ".goppi/authoring/evalset.json"
const APPROVAL_SPEC_PATH = ".goppi/authoring/evalset-approval.json"
export const CASE_IDS = Array.from({ length: 8 }, (_, index) => `split-salt-case-${index + 1}`)
export const PRE_RULE = fileURLToPath(
  new URL("../../fixtures/pre-rule-curated-draft/", import.meta.url),
)
const roots: string[] = []

export async function removeProjects(): Promise<void> {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
}

export const RefusalSchema = z.object({
  status: z.literal("refused"),
  code: z.string(),
  data: z.object({
    failure_code: z.string(),
    invalid_fields: z.array(z.string()).optional(),
    remediation: z.string(),
  }),
})

export const DraftSchema = z.object({
  status: z.literal("success"),
  data: z.object({
    action: z.literal("evalset_draft"),
    draft_digest: z.string(),
    evalset_digest: z.string(),
    approval_spec_status: z.enum(["created", "existing_preserved"]),
    split_salt_record: z.enum(["created", "reused", "not_used"]),
  }),
})

export const CALL_CASE_IDS = ["split-salt-call-a", "split-salt-call-b"] as const

const StoredDraftSchema = z
  .object({
    split_salt_origin: z.string().optional(),
    evalset: z.object({ split_policy: z.object({ salt: z.string() }) }),
  })
  .readonly()

export async function createProject() {
  const root = await mkdtemp(join(tmpdir(), "goppi-split-salt-draft-"))
  roots.push(root)
  const execute = createApplicationCommandService({
    executeLiveCommand: refuseLiveCommand,
    executeLocalCommand: createLocalCommandPort({ resolveCredential: async () => ({}) }),
  })
  const cli = async (argv: readonly string[], format = "--json-envelope") => {
    let stdout = ""
    let stderr = ""
    const exitCode = await runCli(
      [...argv, format],
      {
        cwd: root,
        env: {},
        platform: process.platform,
        nodeVersion: "24.20.0",
        stdout: (text) => {
          stdout += text
        },
        stderr: (text) => {
          stderr += text
        },
      },
      execute,
    )
    return {
      exitCode,
      stdout,
      stderr,
      result: format === "--json-envelope" ? (JSON.parse(stdout) as unknown) : undefined,
    }
  }
  const initialized = await cli(["init", "--target", "harness"])
  if (initialized.exitCode !== 0) throw new Error(initialized.stdout)
  await mkdir(join(root, ".goppi/authoring"), { recursive: true, mode: 0o700 })
  const recordPath = (evalsetId: string) =>
    `.goppi/authoring/private/split-salts/${hex(calculateLengthPrefixedSha256([SPLIT_SALT_KEY_DOMAIN, evalsetId]))}.json`
  return {
    root,
    recordPath,
    writeSpec: (spec: unknown) =>
      writeFile(join(root, SPEC_PATH), JSON.stringify(spec), { mode: 0o600 }),
    draft: (format?: string) => cli(["evalset", "draft", "--spec", SPEC_PATH], format),
    approve: (draft: string, format?: string) =>
      cli(["evalset", "approve", "--draft", draft, "--spec", APPROVAL_SPEC_PATH], format),
    writeApproval: (caseIds: readonly string[]) =>
      writeFile(
        join(root, APPROVAL_SPEC_PATH),
        JSON.stringify({
          schema: "goppi.evalset_approval_spec.v1",
          decision: "approved",
          reviewer_id: "split-salt-reviewer",
          decided_at: "2026-11-24T01:00:00Z",
          leakage_checklist: {
            no_solution_diffs: true,
            no_hidden_verifier_in_authoring: true,
            split_fixed_before_candidate_results: true,
            private_confirm_separated: true,
          },
          case_ids: caseIds,
        }),
        { mode: 0o600 },
      ),
    run: cli,
    files: () => listFiles(join(root, ".goppi")),
    privateAuthoringFiles: async () =>
      (await listFiles(join(root, ".goppi/authoring"))).filter((path) =>
        path.includes("/authoring/private/"),
      ),
    draftSalt: async (draftDigest: string) =>
      StoredDraftSchema.parse(
        JSON.parse(
          await readFile(join(root, ".goppi/evalset/draft", `${hex(draftDigest)}.json`), "utf8"),
        ),
      ).evalset.split_policy.salt,
    storedDraft: async (draftDigest: string) =>
      StoredDraftSchema.parse(
        JSON.parse(
          await readFile(join(root, ".goppi/evalset/draft", `${hex(draftDigest)}.json`), "utf8"),
        ),
      ),
    approvalReceipt: async (draftDigest: string): Promise<Readonly<Record<string, unknown>>> =>
      z
        .record(z.string(), z.unknown())
        .parse(
          JSON.parse(
            await readFile(
              join(root, ".goppi/evalset/approved", hex(draftDigest), "approval-receipt.json"),
              "utf8",
            ),
          ),
        ),
    record: async (evalsetId: string) => {
      const path = join(root, recordPath(evalsetId))
      return {
        text: await readFile(path, "utf8"),
        mode: (await stat(path)).mode & 0o777,
        directoryMode: (await stat(dirname(path))).mode & 0o777,
      }
    },
    writeRecord: async (evalsetId: string, input: Readonly<{ salt?: string; text?: string }>) => {
      const path = join(root, recordPath(evalsetId))
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      const text =
        input.text ??
        `${JSON.stringify({ evalset_id: evalsetId, salt: input.salt, schema: "goppi.private_split_salt.v1" })}\n`
      await writeFile(path, text, { mode: 0o600 })
    },
    materializePreRuleDraft: async () => {
      for (const path of await listFiles(join(PRE_RULE, "project/.goppi"))) {
        const target = join(root, ".goppi", path.slice(join(PRE_RULE, "project/.goppi").length))
        await mkdir(dirname(target), { recursive: true, mode: 0o700 })
        await writeFile(target, await readFile(path), { mode: 0o600 })
      }
    },
  }
}

export type AuthoringCase = Readonly<Record<string, unknown>>

export function curatedSpec(
  options: Readonly<{
    evalsetId?: string
    salt?: unknown
    confirmFraction?: number
    caseIds?: readonly string[]
    extraCase?: boolean
  }> = {},
) {
  const caseIds = [
    ...(options.caseIds ?? CASE_IDS),
    ...(options.extraCase ? ["split-salt-case-9"] : []),
  ]
  return {
    schema: "goppi.evalset_authoring_spec.v1",
    evalset_id: options.evalsetId ?? "split-salt-curated-v1",
    created_at: "2026-11-24T00:00:00Z",
    classification: "curated_development",
    split_policy: splitPolicy(options),
    cases: caseIds.map(
      (caseId, index): AuthoringCase => ({
        case_id: caseId,
        family: "split-salt",
        instruction: `Return ${index} plus ${index} as JSON with an answer field.`,
        verifier: { verifier_id: "split-salt-verifier-v1", outcome: "binary" },
        budget: { max_steps: 2, max_tokens: 256, max_cost_usd: 0, timeout_ms: 5_000 },
        source: { kind: "manual", reference: `manual:${caseId}` },
        verifier_body: JSON.stringify({ expected_answer: index * 2 }),
      }),
    ),
  }
}

export function syntheticSpec(
  options: Readonly<{ salt?: unknown; confirmFraction?: number }> = {},
) {
  const spec = curatedSpec({ ...options, evalsetId: "split-salt-synthetic-v1" })
  return {
    ...spec,
    classification: "synthetic_fixture",
    cases: spec.cases.map((item) => ({
      ...item,
      source: { kind: "synthetic", reference: `synthetic:${String(item["case_id"])}` },
    })),
  }
}

export function callSpec(
  options: Readonly<{ curated?: boolean; salt?: unknown; confirmFraction?: number }> = {},
) {
  return {
    schema: "goppi.evalset_authoring_spec.v1",
    evalset_id: "split-salt-call-v1",
    created_at: "2026-11-24T00:00:00Z",
    classification: options.curated ? "curated_development" : "synthetic_fixture",
    split_policy: splitPolicy(options),
    cases: CALL_CASE_IDS.map((caseId, index) => ({
      case_id: caseId,
      family: "split-salt-call",
      instruction: `Export answer() from src/answer.mjs returning {"value":${index + 1}}.`,
      verifier: { verifier_id: CANDIDATE_JSON_SCORER_ID, outcome: "binary" },
      budget: { max_steps: 1, max_tokens: 64, max_cost_usd: 0, timeout_ms: 5_000 },
      source: options.curated
        ? { kind: "manual", reference: `manual:${caseId}` }
        : { kind: "synthetic", reference: `synthetic:${caseId}` },
      verifier_body: createCompareVerifierProgram({
        kind: "json",
        expected: JSON.stringify({ value: index + 1 }),
      }).body,
      candidate_call: {
        schema: "goppi.candidate_json_call.v1",
        module_path: "src/answer.mjs",
        export_name: "answer",
        arguments: [],
      },
    })),
  }
}

function splitPolicy(options: Readonly<{ salt?: unknown; confirmFraction?: number }>) {
  return {
    schema: "goppi.split_policy.v1",
    algorithm: "sha256_threshold_v1",
    confirm_fraction: options.confirmFraction ?? 0.5,
    ...("salt" in options ? { salt: options.salt } : {}),
  }
}

export function policy(salt: string) {
  return {
    schema: "goppi.split_policy.v1" as const,
    algorithm: "sha256_threshold_v1" as const,
    salt,
    confirm_fraction: 0.5,
  }
}

/** A deterministic 32-byte salt that leaves both splits nonempty for these cases. */
export function saltWithBothSplits(caseIds: readonly string[]): string {
  return findSalt(caseIds, (splits) => splits.includes("explore") && splits.includes("confirm"))
}

/** A deterministic 32-byte salt that puts every one of these cases in one split. */
export function saltWithOneSplit(caseIds: readonly string[]): string {
  return findSalt(caseIds, (splits) => new Set(splits).size === 1)
}

function findSalt(caseIds: readonly string[], accept: (splits: readonly string[]) => boolean) {
  for (let index = 0; index < 10_000; index += 1) {
    const salt = createHash("sha256").update(`split-salt-test-${index}`).digest().toString("base64")
    if (accept(caseIds.map((caseId) => assignSplit(caseId, policy(salt))))) return salt
  }
  throw new Error("no deterministic salt found")
}

export function requiredCase(value: AuthoringCase | undefined): AuthoringCase {
  if (value === undefined) throw new Error("missing case")
  return value
}

export async function listFiles(directory: string): Promise<readonly string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true }).catch(
    (cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return []
      throw cause
    },
  )
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()
}

export function hex(digest: string): string {
  return digest.slice("sha256:".length)
}
