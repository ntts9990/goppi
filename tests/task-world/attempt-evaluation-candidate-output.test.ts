import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, afterEach, describe, expect, it, vi } from "vitest"
import {
  readTaskWorldTaskPrivateResult,
  readTaskWorldTaskResult,
} from "../../src/application/task-world/task-result.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import type { TaskWorldTaskResult } from "../../src/contracts/task-world-task-result.js"
import { openDockerAttemptReader } from "../../src/runtime/docker-store.js"
import { sealTaskWorldPiCandidateOutput } from "../../src/runtime/task-world-pi-candidate-output.js"
import { capturedOutput } from "../runtime/captured-output.js"
import { attemptConfig, PENDING, ranAttempt } from "./attempt-evaluation-fixture.js"
import {
  cleanupExecutionFixtures,
  cli,
  disposeExecutionSnapshot,
  killedOwnerAttempt,
  mcpGetTask,
  mcpSubject,
  readyPolicy,
  snapshotPolicy,
} from "./execution-run-fixture.js"

// The provider credentials this build's one profile's gateway holds, none, unless a test stands
// in a later profile whose gateway holds a provider key.
const profile = vi.hoisted(() => ({ gatewayCredentials: null as readonly string[] | null }))
vi.mock("../../src/runtime/docker-contracts.js", async (importOriginal) => {
  const contracts = await importOriginal<typeof import("../../src/runtime/docker-contracts.js")>()
  return {
    ...contracts,
    taskWorldPiGatewayCredentialNames: (name: string) =>
      profile.gatewayCredentials ?? contracts.taskWorldPiGatewayCredentialNames(name),
  }
})

// The v5 request needs a nonzero candidate UID and GID; the fake flow needs POSIX ownership.
const describeFlow =
  process.platform === "win32" || process.getuid?.() === 0 || process.getgid?.() === 0
    ? describe.skip
    : describe

afterEach(async () => {
  profile.gatewayCredentials = null
  await cleanupExecutionFixtures()
})
afterAll(disposeExecutionSnapshot)

// One of five fake Docker attempt evaluation files, with attempt-evaluation,
// attempt-evaluation-refusals, attempt-evaluation-unreadable and
// attempt-evaluation-acceptance-runs, kept apart so Vitest's shards can run them at once
// (docs/LOCAL_CI.md).

describeFlow("a fixture attempt's private candidate output record (fake Docker)", () => {
  it("shows the candidate output only as its state, size and digest and a damaged 25 only as invalid", async () => {
    const marker = "tr1-private-candidate-trace"
    const attempt = await ranAttempt(await snapshotPolicy(markedAttemptConfig(marker)))
    expect(attempt.run).toMatchObject({ execution: "observed" })
    const attemptId = attempt.policy.attempt_id
    const reader = await openDockerAttemptReader(attempt.project)
    const read = await reader.readTaskWorldPiCandidateOutput(attemptId)
    if (read?.kind !== "recorded") throw new Error(`candidate output not recorded: ${read?.kind}`)
    expect(read.output.stdout.exactText()).toContain(marker)
    // Both streams count toward the result's size.
    expect(read.output.stderr.byteLength).toBeGreaterThan(0)
    const privateCli = await cli([
      "result",
      "--project",
      attempt.project,
      "--task",
      attempt.taskId,
      "--private",
    ])
    expect(privateCli).toMatchObject({ code: 0, stderr: "" })
    expect(JSON.parse(privateCli.stdout)).toMatchObject({
      result: {
        attempt_trace: {
          candidate_output: {
            state: "recorded",
            size_bytes: read.output.stdout.byteLength + read.output.stderr.byteLength,
            sha256: read.content_digest,
          },
        },
      },
      private_trace: {
        candidate_output: {
          state: "recorded",
          stdout_base64: read.output.stdout.base64(),
          stderr_base64: read.output.stderr.base64(),
          stdout_arrivals: read.stdout_arrivals,
          arrivals: read.arrivals,
          record_digest: read.content_digest,
        },
        gateway_exchange: { state: "recorded" },
      },
    })
    // Every public answer about the attempt, in the order a person would ask for them; the result
    // is split into its candidate output slot and the rest.
    const answers = async () => {
      const evaluation = canonicalJson(await attempt.evaluate())
      const shown = await cli(["show", "--project", attempt.project, "--task", attempt.taskId])
      const recovered = await cli([
        "recover",
        "--project",
        attempt.project,
        "--task",
        attempt.taskId,
        "--docker",
        attempt.fake.executable,
      ])
      const result = mcpSubject(
        (await mcpGetTask(attempt.project, attempt.taskId)).structuredContent,
      ) as TaskWorldTaskResult
      const { attempt_trace: trace, content_digest: _digest, ...rest } = result
      return {
        evaluation,
        journal: await reader
          .inspect(attemptId)
          .then(canonicalJson)
          .catch(() => "invalid"),
        shown: shown.stdout,
        recovered: recovered.stdout,
        result: canonicalJson(rest),
        gateway: trace.gateway_exchange,
        candidate: trace.candidate_output,
        text: canonicalJson(result),
      }
    }
    const before = await answers()
    // The result names the output by its size and its sealed record's digest, nothing more.
    expect(before.candidate).toEqual({
      state: "recorded",
      size_bytes: read.output.stdout.byteLength + read.output.stderr.byteLength,
      sha256: read.content_digest,
    })
    expect(before.gateway).toMatchObject({ state: "recorded", sha256: expect.any(String) })
    const forms = [marker, Buffer.from(marker).toString("base64").replace(/=+$/u, "")]
    const leaks = (answer: Awaited<ReturnType<typeof answers>>) =>
      [
        canonicalJson(attempt.run),
        answer.evaluation,
        answer.shown,
        answer.recovered,
        answer.text,
      ].flatMap((text) => forms.filter((form) => text.includes(form)))
    expect(leaks(before)).toEqual([])

    const path = join(
      attempt.project,
      ".goppi/docker-attempts",
      attemptId,
      "25-candidate-output.json",
    )
    const journal = await reader.inspect(attemptId)
    if (journal?.reservation.schema !== "goppi.docker_attempt_reservation.v5" || !journal.container)
      throw new Error("the attempt journal has no v5 candidate")
    // A record sealed whole for other bytes, valid in itself: only its receipt tells it apart.
    const forged = sealTaskWorldPiCandidateOutput(journal.reservation, {
      containerId: journal.container.container_id,
      output: capturedOutput("forged\n"),
      index: { stdout_arrivals: [[7, "1"]], arrivals: "complete" },
      credentials: [],
    })
    for (const damaged of ["{}\n", `${canonicalJson(forged)}\n`]) {
      await writeFile(path, damaged, { mode: 0o600 })
      expect(await reader.readTaskWorldPiCandidateOutput(attemptId)).toEqual({ kind: "invalid" })
      const after = await answers()
      // Profile v2's 46 cites 25, so changing 25 also invalidates the exchange chain.
      expect(after.candidate).toEqual({ state: "invalid", size_bytes: null, sha256: null })
      expect(after.gateway).toEqual({
        state: "invalid",
        size_bytes: null,
        sha256: null,
        reason_code: null,
      })
      expect(
        (await readTaskWorldTaskPrivateResult(attempt.project, attempt.taskId))?.private_trace
          .candidate_output,
      ).toEqual({ state: "invalid" })
      expect(leaks(after)).toEqual([])
    }
  }, 180_000)

  it("refuses a rewritten withheld 25, then reports it unvouched after its receipt chain is removed", async () => {
    const marker = "tr1-private-candidate-trace"
    const attempt = await ranAttempt(await snapshotPolicy(markedAttemptConfig(marker)))
    const attemptId = attempt.policy.attempt_id
    const reader = await openDockerAttemptReader(attempt.project)
    const read = await reader.readTaskWorldPiCandidateOutput(attemptId)
    const journal = await reader.inspect(attemptId)
    if (
      read.kind !== "recorded" ||
      journal?.reservation.schema !== "goppi.docker_attempt_reservation.v5" ||
      !journal.container
    )
      throw new Error(`candidate output not recorded: ${read.kind}`)
    const directory = join(attempt.project, ".goppi/docker-attempts", attemptId)
    const slot = async () =>
      (await readTaskWorldTaskResult(attempt.project, attempt.taskId))?.attempt_trace
        .candidate_output
    // The same streams, sealed as they would be had the marker been an attempt credential.
    const withheld = sealTaskWorldPiCandidateOutput(journal.reservation, {
      containerId: journal.container.container_id,
      output: read.output,
      index: { stdout_arrivals: read.stdout_arrivals, arrivals: read.arrivals },
      credentials: [marker],
    })
    await writeFile(join(directory, "25-candidate-output.json"), `${canonicalJson(withheld)}\n`, {
      mode: 0o600,
    })
    // A v2 46 still cites the original 25 digest, so the rewrite is invalid even though 25
    // independently has a valid withheld shape.
    expect(await slot()).toEqual({ state: "invalid", size_bytes: null, sha256: null })
    expect(
      (await readTaskWorldTaskPrivateResult(attempt.project, attempt.taskId))?.private_trace
        .candidate_output,
    ).toEqual({ state: "invalid" })
    // Without its terminal record and the records after it, no receipt vouches for the record yet,
    // as while its owner runs between 25 and 30.
    for (const later of [
      "30-terminal-observed.json",
      "40-receipt-persisted.json",
      "45-gateway-terminal.json",
      "46-gateway-ledger.json",
      "47-gateway-exchange.json",
      "50-container-cleaned.json",
      "51-gateway-cleaned.json",
      "52-volume-removed.json",
      "60-task-world-pi-observation.json",
      "receipt.json",
    ])
      await rm(join(directory, later))
    expect(await slot()).toEqual({ state: "not_vouched", size_bytes: null, sha256: null })
    expect(
      (await readTaskWorldTaskPrivateResult(attempt.project, attempt.taskId))?.private_trace
        .candidate_output,
    ).toEqual({ state: "not_vouched" })
  }, 180_000)

  it("reports a v2 attempt whose owner died before its 25 as not_available, not invalid", async () => {
    // Between the candidate's start and its `25` nothing is kept and no receipt vouches for output
    // (docs/MCP.md: not_available, "also while an attempt still runs before its record").
    const ready = await readyPolicy({ collector: "ok", killParentOnCandidateStart: true })
    await killedOwnerAttempt(ready)
    const result = await readTaskWorldTaskResult(ready.fixture.projectRoot, ready.fixture.taskId)
    expect(result).toMatchObject({
      view: { execution_gate: "attempt_recovery_needed" },
      attempt_trace: {
        candidate_output: { state: "not_available", size_bytes: null, sha256: null },
      },
    })
  }, 180_000)

  it("keeps a vouched receipt with no 46 invalid", async () => {
    const marker = "tr1-private-candidate-trace"
    const attempt = await ranAttempt(await snapshotPolicy(markedAttemptConfig(marker)))
    const attemptId = attempt.policy.attempt_id
    // A vouched record that no ledger cites is not bound to this attempt: the journal does not
    // verify, and neither the result nor the private trace may show its streams.
    await rm(join(attempt.project, ".goppi/docker-attempts", attemptId, "46-gateway-ledger.json"))
    expect(
      (await readTaskWorldTaskResult(attempt.project, attempt.taskId))?.attempt_trace
        .candidate_output,
    ).toEqual({ state: "invalid", size_bytes: null, sha256: null })
    expect(
      (await readTaskWorldTaskPrivateResult(attempt.project, attempt.taskId))?.private_trace
        .candidate_output,
    ).toEqual({ state: "invalid" })
  }, 180_000)

  it("keeps a corrupt 25 with no 46 invalid", async () => {
    const marker = "tr1-private-candidate-trace"
    const attempt = await ranAttempt(await snapshotPolicy(markedAttemptConfig(marker)))
    const directory = join(attempt.project, ".goppi/docker-attempts", attempt.policy.attempt_id)
    // As while its owner runs between 25 and 30, with a record that fails verification.
    for (const later of [
      "30-terminal-observed.json",
      "40-receipt-persisted.json",
      "45-gateway-terminal.json",
      "46-gateway-ledger.json",
      "47-gateway-exchange.json",
      "50-container-cleaned.json",
      "51-gateway-cleaned.json",
      "52-volume-removed.json",
      "60-task-world-pi-observation.json",
      "receipt.json",
    ])
      await rm(join(directory, later))
    await writeFile(join(directory, "25-candidate-output.json"), "{}\n", { mode: 0o600 })
    // The result's slot is the stricter answer here: it opens the record, which fails verification,
    // where the store's reader, having no receipt to check the record against, does not open it.
    expect(
      (await readTaskWorldTaskResult(attempt.project, attempt.taskId))?.attempt_trace
        .candidate_output,
    ).toEqual({ state: "invalid", size_bytes: null, sha256: null })
    expect(
      (await readTaskWorldTaskPrivateResult(attempt.project, attempt.taskId))?.private_trace
        .candidate_output,
    ).toEqual({ state: "invalid" })
  }, 180_000)

  it("does not claim an unread attempt has no output when its execution records cannot be read", async () => {
    const ready = await snapshotPolicy(attemptConfig({ "src/state.js": PENDING }))
    const project = ready.fixture.projectRoot
    const taskId = ready.fixture.taskId
    expect(
      (await readTaskWorldTaskResult(project, taskId))?.attempt_trace.candidate_output,
    ).toEqual({ state: "not_available", size_bytes: null, sha256: null })
    await writeFile(
      join(project, ".goppi/task-world-tasks", taskId, "30-execution-policy.json"),
      "{}\n",
      { mode: 0o600 },
    )
    const result = await readTaskWorldTaskResult(project, taskId)
    expect(result).toMatchObject({
      view: { execution_gate: "execution_evidence_invalid" },
      attempt: { attempt_id: null },
      attempt_trace: { candidate_output: { state: "invalid", size_bytes: null, sha256: null } },
    })
  }, 180_000)
})

/** A fixture attempt whose candidate writes a marker on stdout and a note on stderr. */
function markedAttemptConfig(marker: string) {
  return {
    ...attemptConfig({ "src/state.js": PENDING }),
    candidateStdoutHex: Buffer.from(`{"type":"agent_settled","note":"${marker}"}\n`).toString(
      "hex",
    ),
    candidateStderrHex: Buffer.from("pi: provider note\n").toString("hex"),
  }
}
