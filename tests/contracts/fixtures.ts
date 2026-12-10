export const DIGEST_A = `sha256:${"a".repeat(64)}`
export const DIGEST_B = `sha256:${"b".repeat(64)}`
export const DIGEST_C = `sha256:${"c".repeat(64)}`

export const harnessManifest = {
  system_prompt: DIGEST_A,
  tool_descriptions: DIGEST_A,
  tool_implementations: DIGEST_A,
  middleware: DIGEST_A,
  skills: DIGEST_A,
  subagents: DIGEST_A,
  memory: DIGEST_A,
}

type OtlpAttribute = {
  readonly key: string
  readonly value: { readonly stringValue: string } | { readonly intValue: string }
}

const stringAttribute = (key: string, value: string): OtlpAttribute => ({
  key,
  value: { stringValue: value },
})

export const resourceAttributes: readonly OtlpAttribute[] = [
  stringAttribute("eval.case_id", "case-001"),
  stringAttribute("eval.run_id", "run-001"),
  stringAttribute("eval.agent.version", DIGEST_A),
  stringAttribute("eval.agent.manifest", JSON.stringify(harnessManifest)),
  stringAttribute("eval.config_hash", DIGEST_B),
  stringAttribute("eval.split", "held_out"),
  stringAttribute("eval.variant_id", "candidate"),
]

export function createTrace(attributes: readonly OtlpAttribute[] = resourceAttributes) {
  return {
    schema: "goppi.eval_trace.v1",
    resourceSpans: [
      {
        resource: { attributes },
        scopeSpans: [
          {
            spans: [
              {
                spanId: "span-001",
                startTimeUnixNano: "1000000",
                endTimeUnixNano: "2000000",
                attributes: [
                  stringAttribute("openinference.span.kind", "TOOL"),
                  stringAttribute("eval.step.id", "step-001"),
                ],
              },
            ],
          },
        ],
      },
    ],
  }
}

export function createPatchManifest() {
  return {
    schema: "goppi.patch_manifest.v1",
    patch_id: "patch-001",
    created_at: "2026-08-26T09:00:00Z",
    parent: { harness_version: DIGEST_A, manifest: harnessManifest },
    candidate: {
      harness_version: DIGEST_B,
      manifest: { ...harnessManifest, skills: DIGEST_B },
    },
    attribution: { mode: "single_component", component: "skills" },
    evidence_refs: [{ kind: "trace", digest: DIGEST_C }],
    root_cause: {
      component: "skills",
      hypothesis: "The existing skill omits a required verification step.",
      evidence_refs: [DIGEST_C],
    },
    changes: [
      {
        component: "skills",
        path: "harness/skills/verification/SKILL.md",
        operation: "modify",
        before_digest: DIGEST_A,
        after_digest: DIGEST_B,
      },
    ],
    prediction: {
      benefit: "The failing verification task should complete.",
      regressions: [{ risk: "Extra verification may increase latency.", case_ids: ["case-002"] }],
    },
    constraints: {
      write_scope: "harness_only",
      rollout_budget: { max_runs: 20, max_cost_usd: 50 },
    },
    content_digest: DIGEST_C,
  }
}

export function createPatchManifestV2Payload() {
  const manifest = createPatchManifest()
  const { content_digest: _contentDigest, schema: _schema, ...payload } = manifest
  return { ...payload, schema: "goppi.patch_manifest.v2" }
}

export function createEvidenceBundle() {
  return {
    schema: "goppi.evidence.v1",
    evidence_id: "evidence-001",
    created_at: "2026-08-26T09:10:00Z",
    patch_id: "patch-001",
    baseline: { run_id: "run-baseline", trace_digest: DIGEST_A },
    candidate: { run_id: "run-candidate", trace_digest: DIGEST_B },
    basis: "held_out",
    candidate_count: 1,
    observations: { tasks: 40, runs_per_task: 2, paired: 40, missing: 0 },
    signals: [
      {
        kind: "interval",
        method: "tango_score_ci",
        estimand: "paired_pass_rate_difference",
        estimate: 0.03,
        interval: { level: 0.95, low: -0.01, high: 0.07 },
      },
      {
        kind: "sequential",
        method: "hedged_capital",
        e_value: 5,
        null_id: "candidate_not_better",
        stop_reason: "complete",
        observations_used: 40,
        cost_used: 12.5,
      },
      {
        kind: "reliability",
        method: "aacheck",
        verdict: "pass",
        score: 0.92,
      },
    ],
    hard_failures: [],
    limitations: [],
    content_digest: DIGEST_C,
  }
}

export function createDecision() {
  return {
    schema: "goppi.decision.v1",
    decision_id: "decision-001",
    created_at: "2026-08-26T09:20:00Z",
    patch_id: "patch-001",
    from_state: "screened",
    state: "confirmed",
    stage: "held_out",
    evidence: {
      digests: [DIGEST_C],
      measurement_read: "pass",
      hard_failures: [],
    },
    reasons: ["Held-out evidence clears the non-regression boundary."],
    human_review: "required",
    merge_authorized: false,
    content_digest: DIGEST_B,
  }
}
