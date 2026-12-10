import { createHash } from "node:crypto"
import { lstat, readdir, readFile } from "node:fs/promises"
import { join, relative } from "node:path"

import { refuseLiveCommand } from "../../src/application/live-command.js"
import { createLocalCommandPort } from "../../src/application/live-execution/command.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import { runCli } from "../../src/cli/run.js"
import { approveLocalEvalset, authorLocalEvalset } from "../../src/evalset/local-authoring.js"
import { splitSaltRecordPath } from "../../src/evalset/split-salt.js"
import { ensurePrivateProjectJsonTemplate } from "../../src/project/artifacts.js"

// Split salt helpers shared by tests: canary checks that keep a salt out of what goppi writes or
// prints, and a kept salt that makes a draft's salt one goppi generated.

/** A salt in the form goppi generates: 32 bytes, here derived from a label so tests can fix it. */
export function generatedFormSalt(label: string): string {
  return createHash("sha256").update(label).digest().toString("base64")
}

/**
 * Keeps a salt for an evalset_id where drafting keeps the salt it generates. A later draft of a
 * spec that writes no salt reuses it and marks it generated, so a test fixes a generated split.
 */
export async function keepSplitSalt(root: string, evalsetId: string, salt: string): Promise<void> {
  await ensurePrivateProjectJsonTemplate(root, splitSaltRecordPath(evalsetId), {
    schema: "goppi.private_split_salt.v1",
    evalset_id: evalsetId,
    salt,
  })
}

/**
 * Every place under a tree where a canary appears: in a file's raw bytes, or in the decoded value
 * of a JSON string under a key ending in `_base64`, the form closures and archives keep raw bytes
 * in. A decoded find is named `<path> (decoded)`.
 */
export async function canaryLocations(root: string, canary: string): Promise<readonly string[]> {
  const found: string[] = []
  for (const entry of await treeEntries(root)) {
    if (entry.kind !== "file") continue
    const bytes = await readFile(join(root, entry.path))
    if (bytes.includes(canary)) found.push(entry.path)
    if (decodedBase64Values(bytes).some((decoded) => decoded.includes(canary)))
      found.push(`${entry.path} (decoded)`)
  }
  return found.sort()
}

export type TreeEntry = Readonly<{
  path: string
  kind: "directory" | "file" | "symlink" | "other"
  mode: number
}>

/** The root and everything under it, without following symlinks. */
export async function treeEntries(root: string): Promise<readonly TreeEntry[]> {
  const entries: TreeEntry[] = [await treeEntry(root, root)]
  for (const child of await readdir(root, { recursive: true }))
    entries.push(await treeEntry(root, join(root, child)))
  return entries.sort((left, right) => left.path.localeCompare(right.path))
}

/**
 * Approves a synthetic evaluation set whose fixed split salt is the canary, for exports that must
 * not read it at all: their test proves the canary is in the project and absent from the output.
 */
export async function approveCanarySaltEvalset(root: string, salt: string): Promise<void> {
  const caseIds = Array.from({ length: 8 }, (_, index) => `salt-canary-case-${index + 1}`)
  const authored = await authorLocalEvalset(
    root,
    {
      schema: "goppi.evalset_authoring_spec.v1",
      evalset_id: "salt-canary-evalset-v1",
      created_at: "2026-11-24T00:00:00Z",
      classification: "synthetic_fixture",
      split_policy: {
        schema: "goppi.split_policy.v1",
        algorithm: "sha256_threshold_v1",
        salt,
        confirm_fraction: 0.5,
      },
      cases: caseIds.map((caseId, index) => ({
        case_id: caseId,
        family: "salt-canary",
        instruction: `Return ${index} plus ${index} as JSON with an answer field.`,
        verifier: { verifier_id: "salt-canary-verifier-v1", outcome: "binary" },
        budget: { max_steps: 1, max_tokens: 64, max_cost_usd: 0, timeout_ms: 5_000 },
        source: { kind: "synthetic", reference: `synthetic:${caseId}` },
        verifier_body: JSON.stringify({ expected_answer: index * 2 }),
      })),
    },
    { hasEarlierDraft: async () => false },
  )
  await approveLocalEvalset(root, authored.draft.content_digest, {
    schema: "goppi.evalset_approval_spec.v1",
    decision: "approved",
    reviewer_id: "salt-canary-reviewer",
    decided_at: "2026-11-24T01:00:00Z",
    case_ids: authored.public_case_ids,
    leakage_checklist: {
      no_solution_diffs: true,
      no_hidden_verifier_in_authoring: true,
      split_fixed_before_candidate_results: true,
      private_confirm_separated: true,
    },
  })
}

/** Runs one CLI command, wired as the installed CLI is but offline, and keeps both streams. */
export async function runCapturedCli(argv: readonly string[], cwd: string) {
  let stdout = ""
  let stderr = ""
  const exit = await runCli(
    argv,
    {
      cwd,
      env: {},
      platform: process.platform,
      nodeVersion: process.versions.node,
      stdout: (text) => {
        stdout += text
      },
      stderr: (text) => {
        stderr += text
      },
    },
    createApplicationCommandService({
      executeLiveCommand: refuseLiveCommand,
      executeLocalCommand: createLocalCommandPort({
        resolveCredential: async () => {
          throw new Error("canary tests run offline")
        },
      }),
    }),
  )
  return { exit, stdout, stderr }
}

async function treeEntry(root: string, path: string): Promise<TreeEntry> {
  const stats = await lstat(path)
  return {
    path: relative(root, path) || ".",
    kind: stats.isSymbolicLink()
      ? "symlink"
      : stats.isDirectory()
        ? "directory"
        : stats.isFile()
          ? "file"
          : "other",
    mode: stats.mode & 0o777,
  }
}

function decodedBase64Values(bytes: Buffer): readonly Buffer[] {
  const text = bytes.toString("utf8")
  const values: unknown[] = []
  for (const candidate of [text, ...text.split("\n")]) {
    try {
      values.push(JSON.parse(candidate))
    } catch {
      // Not one JSON value; JSON Lines files are read line by line.
    }
  }
  const decoded: Buffer[] = []
  const visit = (value: unknown, key: string | undefined) => {
    if (typeof value === "string" && key?.endsWith("_base64"))
      decoded.push(Buffer.from(value, "base64"))
    else if (Array.isArray(value)) for (const item of value) visit(item, undefined)
    else if (value !== null && typeof value === "object")
      for (const [name, item] of Object.entries(value)) visit(item, name)
  }
  for (const value of values) visit(value, undefined)
  return decoded
}
