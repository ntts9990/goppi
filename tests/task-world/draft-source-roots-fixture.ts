import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

/** Git with no user or system configuration and fixed identities, so commit IDs are stable. */
export function fixedGit(repository: string, arguments_: readonly string[]): string {
  return execFileSync(
    "git",
    [
      "-C",
      repository,
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...arguments_,
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Task World Test",
        GIT_AUTHOR_EMAIL: "task-world@example.invalid",
        GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
        GIT_COMMITTER_NAME: "Task World Test",
        GIT_COMMITTER_EMAIL: "task-world@example.invalid",
        GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      },
    },
  )
}

/**
 * A repository with a base commit holding `files` and a single-parent fix commit rewriting
 * `fixPath` to `fixContent`. Identical inputs produce identical commit IDs.
 */
export async function createFixedRepository(
  files: Readonly<Record<string, string>>,
  fixPath: string,
  fixContent: string,
  register: (path: string) => void,
): Promise<Readonly<{ repository: string; base: string; fix: string }>> {
  const repository = await mkdtemp(join(tmpdir(), "goppi-task-world-roots-"))
  register(repository)
  fixedGit(repository, ["init", "-q", "--object-format=sha1"])
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(repository, path)), { recursive: true })
    await writeFile(join(repository, path), content)
  }
  fixedGit(repository, ["add", "-A"])
  fixedGit(repository, ["commit", "-qm", "base"])
  const base = fixedGit(repository, ["rev-parse", "HEAD"]).trim()
  await mkdir(dirname(join(repository, fixPath)), { recursive: true })
  await writeFile(join(repository, fixPath), fixContent)
  fixedGit(repository, ["add", "-A"])
  fixedGit(repository, ["commit", "-qm", "fix"])
  const fix = fixedGit(repository, ["rev-parse", "HEAD"]).trim()
  return { repository, base, fix }
}

/** The single-`src/` layout whose draft output must stay byte-identical without source roots. */
export const SRC_LAYOUT_FILES = {
  "src/total.mjs": "export const total = (a, b) => a + b\n",
  "src/index.ts": "export { total } from './total.mjs'\n",
  "src/tests/total.ts": "export const totalCheck = 'HELD'\n",
  "apps/web/lib/total.mjs": "export const total = (a, b) => a + b\n",
} as const

export const SRC_LAYOUT_FIX = {
  path: "src/total.mjs",
  content: "export const total = (a, b) => Number(a) + Number(b)\n",
} as const

export const TOTAL_TASK = {
  problem: "total concatenates numeric strings",
  action: "call total('1','2')",
  expected: "total returns 3",
} as const

/**
 * The agent view and review digest that `createTaskWorldDraft` printed for the `src/` layout
 * fixture before source roots existed (integration branch d6a73472). Without source roots the
 * draft must keep these bytes.
 */
export const SRC_LAYOUT_GOLDEN = {
  fix_commit: "83a716b47bf3376fff70b0b8a6baacfbcb9fd877",
  agent_json:
    '{"schema":"goppi.task_world_agent_draft.v1","base_commit":"cd1e7e5bfcbe458b12cec1a80a829045fb08633b","base_tree_oid":"a92ea9330fe89b064d15b04da9acc15168c5c2b4","problem":"total concatenates numeric strings","action":"call total(\'1\',\'2\')","expected":"total returns 3","relevant_files":[{"path":"src/total.mjs","blob_oid":"2a856773b2f4e39ebb75f7d8a36c09d18bdd549f","sha256":"sha256:fc686d3984325f68023e092cc6a0b693c69a8040697e686bb7214340439a23ea","size_bytes":37,"matched_terms":["total"],"matching_lines":[1],"evidence":"observed_base_blob"},{"path":"src/index.ts","blob_oid":"ee762d43ff927a39528d1a12c113a80621a94b78","sha256":"sha256:63c7faa31cc7947015cea68c55bd3a4f322e7eb2873d8491b2c006b9b8ee7404","size_bytes":36,"matched_terms":["total"],"matching_lines":[1],"evidence":"observed_base_blob"}],"relevance_status":"inferred_matches","search_scope":{"profile":"src_only_excluding_tests_and_verifiers","eligible_files":2,"inspected_files":2,"skipped_large_files":0,"skipped_unreadable_files":0,"skipped_unsafe_paths":0,"complete":true},"status":"draft_not_approved","reference_isolation":"not_established","content_digest":"sha256:9bd33c11f0641fd5b2d81b3971cbf89a66e3a97bef6586307bdf529a3d6d61ff"}',
  review_digest: "sha256:a4db75b76b511eee9d7147eabee0987eebc46f49da45f9160ec119b50c1b78f9",
} as const

/** A3 output for a monorepo with no source under the default `src/` root. */
export const ZERO_ELIGIBLE_FILES = {
  "apps/web/lib/total.mjs": "export const total = (a, b) => a + b\n",
  "README.md": "monorepo\n",
} as const

export const ZERO_ELIGIBLE_FIX = {
  path: "apps/web/lib/total.mjs",
  content: "export const total = (a, b) => Number(a) + Number(b)\n",
} as const

export const ZERO_ELIGIBLE_GOLDEN = {
  fix_commit: "b17bbaa4c9d20cc88d33ebce7851a542003113d2",
  agent_json:
    '{"schema":"goppi.task_world_agent_draft.v1","base_commit":"e962b6b314dc32602abb2308932cef84e39d9f06","base_tree_oid":"7b15a161cc1c50631fdc6559a361b358ba936422","problem":"total concatenates numeric strings","action":"call total(\'1\',\'2\')","expected":"total returns 3","relevant_files":[],"relevance_status":"unsupported_source_layout","search_scope":{"profile":"src_only_excluding_tests_and_verifiers","eligible_files":0,"inspected_files":0,"skipped_large_files":0,"skipped_unreadable_files":0,"skipped_unsafe_paths":0,"complete":false},"status":"draft_not_approved","reference_isolation":"not_established","content_digest":"sha256:6ca57a84c6f08ea131bcce1a887216e2afae7e11d2f527b7c34ff0f41592a6dd"}',
  review_digest: "sha256:145b351c959e3768cef03c517aa4d9ff1e21df7a873058daa63c79af456d6284",
  scope_digest: "sha256:51eae5ac6dfb3623d7a274398578ab4cbcf0762bc4c9ed8fcc317194a2e961b2",
} as const
