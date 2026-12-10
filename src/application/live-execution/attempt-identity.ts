import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"

/** Calculates stored identity; execution admission, including native candidate-output policy, stays with stage. */
export function calculateLocalAttemptId(
  request: Readonly<{ run_id: string; stage: string }>,
  variant: "baseline" | "candidate",
  caseId: string,
  operation: "runner" | "candidate_output" | "verifier",
  repeat?: Readonly<{ runId: string }>,
  backend?: "native" | "docker",
): string {
  if (repeat !== undefined) {
    return calculateLengthPrefixedSha256([
      backend === "native"
        ? "goppi:local-native-attempt-id:v2"
        : "goppi:local-docker-attempt-id:v2",
      repeat.runId,
      variant,
      caseId,
      operation,
    ]).slice("sha256:".length)
  }
  return calculateLengthPrefixedSha256([
    backend === "native" ? "goppi:local-native-attempt-id:v1" : "goppi:local-docker-attempt-id:v1",
    request.run_id,
    request.stage,
    variant,
    caseId,
    operation,
  ]).slice("sha256:".length)
}
