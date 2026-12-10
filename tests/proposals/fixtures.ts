import {
  calculateComponentSnapshotDigest,
  calculateHarnessFileDigest,
} from "../../src/proposals/digests.js"

const DIGEST_A = `sha256:${"a".repeat(64)}`
const DIGEST_C = `sha256:${"c".repeat(64)}`

const content = [
  "# Verification",
  "<!-- GOPPI:EVOLVE:verification:START -->",
  "Report completion when the task is done.",
  "<!-- GOPPI:EVOLVE:verification:END -->",
  "",
].join("\n")

const componentFiles = [
  {
    path: "harness/skills/verification/SKILL.md",
    digest: calculateHarnessFileDigest(content),
  },
] as const

const manifest = {
  system_prompt: DIGEST_A,
  tool_descriptions: DIGEST_A,
  tool_implementations: DIGEST_A,
  middleware: DIGEST_A,
  skills: calculateComponentSnapshotDigest(componentFiles),
  subagents: DIGEST_A,
  memory: DIGEST_A,
} as const

export const importedOutput = {
  schema: "goppi.provider_proposal.v1",
  component: "skills",
  path: "harness/skills/verification/SKILL.md",
  evolve_block_id: "verification",
  root_cause_hypothesis: "The current instruction omits the observed verification obligation.",
  replacement: "Run the verifier before reporting success.",
  prediction: {
    benefit: "The observed missing-verification failure should be prevented.",
    regressions: [{ risk: "Verification can add latency.", case_ids: ["explore:case-002"] }],
  },
  rollout_budget: { max_runs: 20, max_cost_usd: 25 },
} as const

type RequestPatch = Readonly<{
  readonly failure_summary?: Readonly<{
    readonly evidence_strength?: "strong" | "weak" | "ambiguous"
    readonly attributions?: readonly Readonly<{
      readonly component: "skills" | "memory"
      readonly evidence_refs: readonly string[]
    }>[]
  }>
}>

export function createProposalRequest(patch: RequestPatch = {}) {
  const failureSummary = {
    schema: "goppi.redacted_failure_summary.v1",
    summary_id: "failure-001",
    evidence_strength: "strong",
    failure_code: "verification_omitted",
    hypothesis: "The skills component omitted a required verification step.",
    attributions: [{ component: "skills", evidence_refs: [DIGEST_C] }],
    evidence_refs: [{ kind: "evidence", digest: DIGEST_C }],
    redaction: { status: "redacted", confirm_material: false, solution_material: false },
    ...patch.failure_summary,
  }
  return {
    schema: "goppi.proposal_request.v1",
    proposal_id: "proposal-001",
    created_at: "2026-08-27T00:00:00Z",
    parent: { harness_version: DIGEST_A, manifest },
    failure_summary: failureSummary,
    target: {
      component: "skills",
      path: "harness/skills/verification/SKILL.md",
      content,
      component_files: componentFiles,
      evolve_blocks: [
        {
          id: "verification",
          start_marker: "<!-- GOPPI:EVOLVE:verification:START -->",
          end_marker: "<!-- GOPPI:EVOLVE:verification:END -->",
        },
      ],
    },
    limits: { max_runs: 100, max_cost_usd: 100 },
  }
}
