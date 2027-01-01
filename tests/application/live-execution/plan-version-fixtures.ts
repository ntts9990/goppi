import { tmpdir } from "node:os"
import { join } from "node:path"
import { gateRecord } from "../../../src/application/live-execution/plan-policy.js"
import { writeImmutableProjectJson } from "../../../src/project/immutable-artifacts.js"

import { createFixture } from "../cycle-fixtures.js"

const DIGEST = `sha256:${"a".repeat(64)}`
const IMAGE = `node@${DIGEST}`

/** The digests an authoring file's two references resolve to in these fixtures. */
export const RESOLVED_REFERENCES = { approvedDraftDigest: DIGEST, proposalDigest: DIGEST } as const

/** Case IDs of each stage, in run order, for versions that seal an arm schedule. */
export const STAGE_CASES = {
  same_batch: ["explore-a", "explore-b", "explore-c", "explore-d"],
  held_in: ["explore-a", "explore-b", "explore-c", "explore-d"],
  held_out: ["confirm-a", "confirm-b", "confirm-c"],
} as const

function policies() {
  const fixture = createFixture(join(tmpdir(), "goppi-plan-version-fixture"))
  const { content_digest: _digest, ...gate } = fixture.ports.context.gatePolicy
  return { measurementPolicy: fixture.ports.context.measurementPolicy, gate }
}

function declaredPolicy(
  measurementPolicy: ReturnType<typeof policies>["measurementPolicy"],
  repeats: number,
) {
  return {
    ...measurementPolicy,
    schema: "goppi.measurement_policy.v2",
    expected_repeats: repeats,
    primary_metric: {
      kind: "paired_binary_task_success_rate",
      success_source: "independent_verifier",
      analysis_unit: "case",
      contrast: "candidate_minus_baseline",
    },
    fixed_horizon: {
      alpha: 0.05,
      non_inferiority_margin: 0.1,
      minimum_pairs: 12,
      minimum_meaningful_improvement: 0.05,
    },
  }
}

/**
 * One fixed Docker authoring file per authoring version. Versions 1 to 4 seal a plan without an
 * arm schedule; version 5 seals one. Version 2 exists only for two or more repeats.
 */
export function dockerAuthoringOfVersion(
  version: 1 | 2 | 3 | 4 | 5,
  repeats = version === 2 ? 2 : 1,
) {
  const { measurementPolicy, gate } = policies()
  const base = {
    schema: `goppi.local_docker_cycle_plan_authoring.v${version}`,
    plan_id: "plan-version-fixture",
    approved_draft: "approved-cases",
    proposal: "candidate-edit",
    runner: {
      profile: "deterministic_node_conformance",
      image_repo_digest: IMAGE,
      executable: "/usr/local/bin/node",
      network: "none",
      credential_environment_names: [],
    },
    verifier: {
      image_repo_digest: IMAGE,
      executable: "/usr/local/bin/node",
      argv: ["-e", "process.exit(0)"],
      protocol: "json_stdio_v2",
      network: "none",
    },
    resources: {
      workload_timeout_ms: 10_000,
      docker_cli_timeout_ms: 5_000,
      output_bytes: 65_536,
      memory_bytes: 134_217_728,
      cpu_count: 1,
      pids: 64,
      tmpfs_bytes: 16_777_216,
      work_tmpfs_bytes: 16_777_216,
    },
    repeats,
    gate_policy: gate,
  }
  if (version <= 2)
    return {
      ...base,
      measurement_policy: {
        ...measurementPolicy,
        expected_repeats: repeats,
        fixed_horizon: { alpha: 0.05, non_inferiority_margin: 0.1, minimum_pairs: 12 },
      },
    }
  return {
    ...base,
    measurement_policy: declaredPolicy(measurementPolicy, repeats),
    ...(version === 4 ? { holdout_exposure: { mode: "local_receipt_v1" } } : {}),
  }
}

/** One fixed native authoring file per authoring version. Version 2 seals an arm schedule. */
export function nativeAuthoringOfVersion(version: 1 | 2, repeats = 1) {
  const { measurementPolicy, gate } = policies()
  return {
    schema: `goppi.local_native_cycle_plan_authoring.v${version}`,
    backend: "native",
    plan_id: "plan-version-fixture",
    approved_draft: "draft",
    proposal: "proposal",
    runner: {
      profile: "deterministic_node_conformance",
      executable: { path: "/usr/local/bin/node", content_digest: DIGEST },
      profile_identity_digest: DIGEST,
      ordinary_environment_names: [],
      credential_environment_names: [],
    },
    verifier: {
      executable: { path: "/usr/local/bin/node", content_digest: DIGEST },
      profile_identity_digest: DIGEST,
      argv: ["-e", "process.exit(0)"],
      protocol: "json_stdio_v2",
    },
    resources: {
      workload_timeout_ms: 10000,
      termination_grace_ms: 100,
      stdout_bytes: 65536,
      stderr_bytes: 65536,
    },
    repeats,
    measurement_policy: { ...measurementPolicy, expected_repeats: repeats },
    gate_policy: gate,
  }
}

/** Synthetic reservations need the same separate lock statement as a real v2 plan. */
export async function recordFixtureGate(
  root: string,
  backend: "native" | "docker",
  digest: string,
) {
  await writeImmutableProjectJson(
    root,
    `.goppi/${backend}-plans/${digest.slice(7)}.gate.json`,
    gateRecord({ content_digest: digest }),
  )
}
