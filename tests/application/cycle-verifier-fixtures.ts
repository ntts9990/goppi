import { calculateVerifierEvidenceDigest } from "../../src/binding/verifier-evidence-digest.js"
import type { createVerifierBundle } from "../evidence/fixtures.js"

export function runBundle(bundle: ReturnType<typeof createVerifierBundle>, runId: string) {
  const payload = {
    ...bundle,
    outcomes: bundle.outcomes.map((outcome) => ({ ...outcome, run_id: runId })),
  }
  const { content_digest: _digest, ...unsealed } = payload
  return { ...unsealed, content_digest: calculateVerifierEvidenceDigest(unsealed) }
}

export function variantBundle(bundle: ReturnType<typeof createVerifierBundle>, variantId: string) {
  const payload = {
    ...bundle,
    outcomes: bundle.outcomes.map((outcome) => ({ ...outcome, variant_id: variantId })),
  }
  const { content_digest: _digest, ...unsealed } = payload
  return { ...unsealed, content_digest: calculateVerifierEvidenceDigest(unsealed) }
}

export function binaryBundle(bundle: ReturnType<typeof createVerifierBundle>, value: boolean) {
  const payload = {
    ...bundle,
    outcomes: bundle.outcomes.map((outcome) => ({
      ...outcome,
      outcome: { kind: "binary" as const, value },
    })),
  }
  const { content_digest: _digest, ...unsealed } = payload
  return { ...unsealed, content_digest: calculateVerifierEvidenceDigest(unsealed) }
}

export function configBundle(bundle: ReturnType<typeof createVerifierBundle>, configHash: string) {
  const payload = {
    ...bundle,
    outcomes: bundle.outcomes.map((outcome) => ({ ...outcome, config_hash: configHash })),
  }
  const { content_digest: _digest, ...unsealed } = payload
  return { ...unsealed, content_digest: calculateVerifierEvidenceDigest(unsealed) }
}
