import { describe, expect, it } from "vitest"
import type { LocalRunResult } from "../../../src/application/live-execution/run-store.js"
import { renderStageProcessDurations } from "../../../src/application/live-execution/run-view.js"
import { sealDockerProcessReceipt } from "../../../src/runtime/docker-contracts.js"
import { sealNativeProcessReceipt } from "../../../src/runtime/native-contracts.js"

const DIGEST = `sha256:${"a".repeat(64)}`

function receipt(
  attemptId: string,
  started: string,
  finished: string | null,
  duration: number | null,
) {
  return sealDockerProcessReceipt({
    schema: "goppi.docker_process_receipt.v1",
    evidence_class: "trusted_local_operator_observation",
    attempt_id: attemptId,
    request_digest: DIGEST,
    image_repo_digest: `node@${DIGEST}`,
    image_id: DIGEST,
    platform: "linux",
    architecture: "amd64",
    container_id: null,
    termination_reason: "completed",
    exit_code: 0,
    oom_killed: false,
    output_available: true,
    stdout_digest: DIGEST,
    stderr_digest: DIGEST,
    observed_started_at: started,
    observed_finished_at: finished,
    duration_ms: duration,
    ...(finished === null
      ? { duration_unavailable_reason: "docker_finish_time_missing" as const }
      : {}),
  })
}

function nativeReceipt(
  attemptId: string,
  duration: number | null,
  started: string | null = "2026-01-01T00:00:00.000Z",
  recovered = false,
) {
  const outputAvailable = started !== null
  return sealNativeProcessReceipt({
    schema: "goppi.native_process_receipt.v1",
    backend: "native",
    evidence_class: "trusted_local_operator_observation",
    attempt_id: attemptId,
    request_digest: DIGEST,
    executable_digest: DIGEST,
    executable_source: "private_content_snapshot",
    profile_identity_digest: DIGEST,
    snapshot_digest: DIGEST,
    platform: "darwin",
    architecture: "arm64",
    process_instance_id: outputAvailable ? "11111111-1111-4111-8111-111111111111" : null,
    observed_pid: outputAvailable ? 42 : null,
    observed_pgid: outputAvailable ? 42 : null,
    observed_start_token: null,
    termination_reason: outputAvailable
      ? "completed"
      : recovered
        ? "outcome_unknown_after_start"
        : "start_failed",
    exit_code: outputAvailable ? 0 : null,
    exit_signal: null,
    output_available: outputAvailable,
    stdout: { bytes: 0, digest: outputAvailable ? DIGEST : null, truncated: false },
    stderr: { bytes: 0, digest: outputAvailable ? DIGEST : null, truncated: false },
    observed_started_at: started,
    observed_finished_at: "2026-01-01T01:00:00.000Z",
    duration_ms: duration,
  })
}

function result(
  receipts: readonly (ReturnType<typeof receipt> | ReturnType<typeof nativeReceipt>)[],
  backend: "docker" | "native" = "docker",
) {
  return {
    backend,
    cycle: { stage_artifacts: [{ stage: "same_batch" }] },
    observations: receipts.map((item) => ({ stage: "same_batch", receipt: item })),
  } as unknown as Pick<LocalRunResult, "backend" | "cycle" | "observations">
}

describe("stage process duration report", () => {
  it("sums observed process durations without treating a gap before grading as execution", () => {
    const rendered = renderStageProcessDurations(
      result([
        receipt("runner", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:01.000Z", 1000),
        receipt("verifier", "2026-01-01T01:00:00.000Z", "2026-01-01T01:00:02.000Z", 2000),
      ]),
    )
    expect(rendered).toContain("| same_batch | 2 | 3000 ms |")
    expect(rendered).toContain("Docker-reported container state startedAt and finishedAt")
    expect(rendered).toContain("Older receipts may contain a local-clock fallback")
    expect(rendered).toContain("cannot distinguish those sources")
    expect(rendered).not.toContain("runNativeProcess")
    expect(rendered).toContain("A stage wall time is not measured")
  })

  it("labels native caller-entry-to-finish receipts separately from child start and stage time", () => {
    const rendered = renderStageProcessDurations(
      result([nativeReceipt("runner", 1000), nativeReceipt("retry", 2000)], "native"),
    )
    expect(rendered).toContain("Native attempt receipt duration by stage")
    expect(rendered).toContain("| same_batch | 2 | 3000 ms |")
    expect(rendered).toContain("caller entry into runNativeProcess to its finish callback")
    expect(rendered).toContain(
      "supervisor startup, workload execution, supervisor cleanup and exit",
    )
    expect(rendered).toContain("not the difference between child spawn and caller exit timestamps")
    expect(rendered).toContain("recorded retries and excludes gaps")
    expect(rendered).toContain("differs from canonical executeStage call time in microseconds")
  })

  it("keeps before-start native duration distinct from work time and withholds a null recovery", () => {
    const beforeStart = renderStageProcessDurations(
      result([nativeReceipt("start-failed", 7, null)], "native"),
    )
    expect(beforeStart).toContain("| same_batch | 1 | 7 ms |")
    expect(beforeStart).toContain("fails before workload start")
    expect(beforeStart).toContain("early stop or fallback can finish before cleanup is complete")
    expect(
      renderStageProcessDurations(result([nativeReceipt("recovered", null, null, true)], "native")),
    ).toContain("| same_batch | 1 | not measured |")
  })

  it("withholds a partial or absent process duration", () => {
    expect(renderStageProcessDurations(result([]))).toBe("")
    expect(
      renderStageProcessDurations(
        result([receipt("runner", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:01.000Z", null)]),
      ),
    ).toContain("| same_batch | 1 | not measured |")
  })

  it("shows the Docker finish-time reason when a receipt has no reported end", () => {
    const rendered = renderStageProcessDurations(
      result([receipt("runner", "2026-01-01T00:00:00.000Z", null, null)]),
    )
    expect(rendered).toContain("| same_batch | 1 | not measured (Docker finish time missing) |")
  })

  it("keeps an observed zero Docker duration measured while naming the source limit", () => {
    const rendered = renderStageProcessDurations(
      result([receipt("zero", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", 0)]),
    )
    expect(rendered).toContain("| same_batch | 1 | 0 ms |")
    expect(rendered).toContain("cannot distinguish those sources")
  })
})
