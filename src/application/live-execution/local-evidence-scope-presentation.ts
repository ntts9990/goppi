import type { LocalEvidenceScope } from "./local-evidence-scope-contract.js"

/** One description for direct CLI views, stored-run views, and report Markdown. */
export function localEvidenceScopeLines(scope: LocalEvidenceScope): readonly string[] {
  return [
    `Local result authentication: ${scope.result_authentication} (local integrity check only).`,
    ...scope.stages.map((stage) => {
      const coverage =
        stage.coverage.status === "measured"
          ? `${stage.coverage.checked}/${stage.coverage.planned} case-arm-repeat units checked`
          : "case-arm-repeat coverage not measured"
      const method =
        stage.source_binding === "checked"
          ? "isolated JSON source binding checked"
          : `source binding ${stage.source_binding}`
      const separation =
        stage.scorer_attempt_separation === "distinct_docker_attempts_observed"
          ? "; distinct Docker attempt IDs observed"
          : ""
      const reasons =
        stage.reason_codes.length === 0 ? "" : `; reasons: ${stage.reason_codes.join(", ")}`
      return `${stage.stage}: ${method}; ${coverage}${separation}${reasons}.`
    }),
    "Producer origin, verifier correctness, operator and statistical independence are not established; Docker container identity separation was not compared.",
  ]
}
