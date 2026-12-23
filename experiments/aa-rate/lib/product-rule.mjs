/**
 * Gives the pairs of one bundle to the measurement code of goppi and returns what that code
 * gave. This file holds no interval and no pass rule: `measureStableBinary` of the checkout
 * calculates the interval and reads `target_improvement`.
 */
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"

import { register } from "tsx/esm/api"

const REPOSITORY = new URL("../../../", import.meta.url)

let product

function load() {
  product ??= (async () => {
    register({ tsconfig: fileURLToPath(new URL("tsconfig.json", REPOSITORY)) })
    const [provider, policy] = await Promise.all([
      import(new URL("src/measurement/provider.ts", REPOSITORY).href),
      import(new URL("src/measurement/policy.ts", REPOSITORY).href),
    ])
    return {
      measureStableBinary: provider.measureStableBinary,
      declaration: policy.STABLE_PAIRED_BINARY_POLICY_DECLARATION,
    }
  })()
  return product
}

function digest(text) {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`
}

// goppi refuses two variants with one configuration digest. The two arms of a bundle have the
// same configuration, so each role gets the digest of its role name.
const ROLE_DIGEST = {
  baseline: digest("goppi.aa_rate role baseline"),
  candidate: digest("goppi.aa_rate role candidate"),
}

// The reliability claim reads these values, and only with A/A replays. This study gives none.
const UNUSED_RELIABILITY_POLICY = { alpha: 0.05, minimum_splits: 20, minimum_agreement: 0.8 }

/**
 * Makes the function that judges one direction of one bundle with the frozen `judgement`
 * values. `pairs` holds one entry for each task: `{ task_id, baseline, candidate }`, where
 * `baseline` and `candidate` are true for a passed session.
 */
export async function productRule(judgement) {
  const { measureStableBinary, declaration } = await load()
  const policy = {
    ...declaration,
    expected_repeats: 1,
    fixed_horizon: {
      alpha: Number(judgement.alpha),
      minimum_meaningful_improvement: Number(judgement.minimum_meaningful_improvement),
      non_inferiority_margin: Number(judgement.non_inferiority_margin),
      minimum_pairs: judgement.minimum_pairs,
    },
    completeness: { maximum_case_drop_rate: 0 },
    aa: UNUSED_RELIABILITY_POLICY,
  }
  return (pairs) => {
    const observations = pairs.flatMap((pair) =>
      ["baseline", "candidate"].map((variant) => ({
        case_id: pair.task_id,
        repeat_index: 0,
        variant,
        config_digest: ROLE_DIGEST[variant],
        condition_digest: digest(pair.task_id),
        outcome: { kind: "binary", value: pair[variant] },
      })),
    )
    const result = measureStableBinary({
      stage: "held_in",
      expected_case_ids: pairs.map((pair) => pair.task_id),
      hard_failures: [],
      candidate_predeclared: true,
      request: {
        input: {
          schema: "goppi.measurement_input.v1",
          profile: "stable",
          expected_repeats: 1,
          variants: {
            baseline: { config_digest: ROLE_DIGEST.baseline },
            candidate: { config_digest: ROLE_DIGEST.candidate },
          },
          observations,
        },
        policy,
      },
    })
    const claim = result.measurement.claims.find((item) => item.claim_id === "target_improvement")
    return {
      read: claim.read,
      evidence: claim.evidence,
      transitions: result.missingness_sensitivity.counts.complete_case,
    }
  }
}
