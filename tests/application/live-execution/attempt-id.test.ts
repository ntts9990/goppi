import { describe, expect, it } from "vitest"

import {
  attemptIdFor,
  LocalDockerStageError,
} from "../../../src/application/live-execution/stage.js"

const request = { run_id: `sha256:${"01".repeat(32)}`, stage: "held_in" as const }
const repeat = { index: 1, runId: `sha256:${"ab".repeat(32)}` }
const caseId = "case-é"

describe("stored local attempt identity", () => {
  it("preserves native and Docker v1/v2 bytes across UTF-8 input", () => {
    const ids = {
      docker_v1_runner: attemptIdFor(request, "candidate", caseId, "runner", undefined, "docker"),
      native_v1_verifier: attemptIdFor(
        request,
        "candidate",
        caseId,
        "verifier",
        undefined,
        "native",
      ),
      docker_v2_candidate_output: attemptIdFor(
        request,
        "baseline",
        caseId,
        "candidate_output",
        repeat,
        "docker",
      ),
      native_v2_runner: attemptIdFor(request, "baseline", caseId, "runner", repeat, "native"),
    }
    expect(ids).toEqual({
      docker_v1_runner: "7f9214d227796eca66019fab573b3c4d8ef38480fa6701f5babd3f9c33da69c9",
      native_v1_verifier: "4f15c2efb1ba77fac1ad1d7528c3d9daaf3f4dee6544256286701c7973040cfd",
      docker_v2_candidate_output:
        "0bebca193ce8258b994c5df0d64c64b34b6d15ecdd25117169ac2146e930b94a",
      native_v2_runner: "a2c1f0c81e17f0b8bcc6722c24ba87ce5f49e2f44995226fe1f709c06c6cd6b3",
    })
    for (const id of Object.values(ids)) expect(id).toMatch(/^[a-f0-9]{64}$/u)
    expect(attemptIdFor(request, "candidate", caseId, "runner")).toBe(ids.docker_v1_runner)
  })

  it.each([undefined, repeat])(
    "rejects native candidate-output attempts for repeat %s",
    (repeatIdentity) => {
      let cause: unknown
      try {
        attemptIdFor(request, "candidate", caseId, "candidate_output", repeatIdentity, "native")
      } catch (error) {
        cause = error
      }
      expect(cause).toBeInstanceOf(LocalDockerStageError)
      expect(cause).toMatchObject({ code: "EXECUTION_CONFLICT", message: "EXECUTION_CONFLICT" })
    },
  )
})
