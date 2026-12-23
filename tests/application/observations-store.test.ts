import { chmod, mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  BaselineObservationManifestSchema,
  calculateBaselineObservationId,
  calculateBaselineObservationManifestDigest,
  calculateObservationArtifactDigest,
} from "../../src/application/observations/contracts.js"
import {
  OBSERVATION_TRACE_MAX_BYTES,
  readBaselineObservation,
  readBaselineObservationEvidence,
  readPendingBaselineAnswer,
  type SaveBaselineObservationInput,
  saveBaselineObservation,
  savePendingBaselineAnswer,
} from "../../src/application/observations/store.js"

const DIGEST_A = `sha256:${"a".repeat(64)}`
const DIGEST_B = `sha256:${"b".repeat(64)}`
const DIGEST_C = `sha256:${"c".repeat(64)}`
const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("private baseline observation storage", () => {
  it.each([
    ["verdict_only" as const, false, false],
    ["audit_private" as const, true, false],
    ["full_trace_private" as const, true, true],
  ])("round-trips %s with immutable private publication", async (profile, hasAnswer, hasTrace) => {
    const root = await temporaryRoot(profile)
    const input = observationInput(profile)
    const first = await saveBaselineObservation(root, input)
    const manifestPath = pathForManifest(root, first.observation_id)
    const initial = await stat(manifestPath)

    const replay = await saveBaselineObservation(root, input)
    const replayed = await stat(manifestPath)
    expect(replay).toEqual(first)
    expect({ dev: replayed.dev, ino: replayed.ino }).toEqual({ dev: initial.dev, ino: initial.ino })

    const stored = await readBaselineObservation(root, first.observation_id)
    expect(stored?.manifest).toEqual(first)
    expect(stored?.artifacts.answer).toEqual(hasAnswer ? input.answer : undefined)
    expect(stored?.artifacts.receipt).toEqual(input.receipt)
    expect(stored?.artifacts.verifier_result).toEqual(input.verifier_result)
    expect(stored?.artifacts.stdout).toBe(hasTrace ? "model output" : undefined)
    expect(stored?.artifacts.stderr).toBe(hasTrace ? "diagnostic" : undefined)
    expect(initial.mode & 0o777).toBe(0o600)
    expect((await stat(join(root, ".goppi", "observations", "private"))).mode & 0o777).toBe(0o700)

    const manifestText = await readFile(manifestPath, "utf8")
    expect(manifestText).not.toContain(profile === "verdict_only" ? '"answer":"Paris"' : "never")
    const answerPath = pathForObject(root, first.artifacts.answer.content_digest)
    if (profile === "verdict_only") {
      await expect(stat(answerPath)).rejects.toMatchObject({ code: "ENOENT" })
    } else {
      await expect(stat(answerPath)).resolves.toMatchObject({ mode: expect.any(Number) })
    }
  })

  it("binds provenance into identity and rejects a conflicting replay without replacing completion", async () => {
    const root = await temporaryRoot("conflict")
    const input = observationInput("audit_private")
    const manifest = await saveBaselineObservation(root, input)
    const manifestPath = pathForManifest(root, manifest.observation_id)
    const original = await readFile(manifestPath, "utf8")

    await expect(
      saveBaselineObservation(root, { ...input, answer: { answer: "Lyon" } }),
    ).rejects.toMatchObject({ code: "IMMUTABLE_CONFLICT" })
    expect(await readFile(manifestPath, "utf8")).toBe(original)
    await expect(
      stat(pathForObject(root, calculateObservationArtifactDigest("answer", { answer: "Lyon" }))),
    ).rejects.toMatchObject({ code: "ENOENT" })
    expect(
      calculateBaselineObservationId({ ...input.identity, verifier_digest: DIGEST_A }),
    ).not.toBe(manifest.observation_id)
  })

  it("treats an object-only prefix as incomplete, reads without repairing, and completes on retry", async () => {
    const root = await temporaryRoot("partial")
    const input = observationInput("audit_private")
    const observationId = calculateBaselineObservationId(input.identity)
    const partialDirectory = join(root, ".goppi", "observations", "private", "objects", "sha256")
    await mkdir(partialDirectory, { recursive: true, mode: 0o700 })
    const partial = join(partialDirectory, `${"f".repeat(64)}.json`)
    await writeFile(partial, "{}\n", { mode: 0o600 })
    await chmod(partialDirectory, 0o700)

    await expect(readBaselineObservation(root, observationId)).resolves.toBeUndefined()
    await expect(stat(partial)).resolves.toBeDefined()
    const completed = await saveBaselineObservation(root, input)
    await expect(readBaselineObservation(root, completed.observation_id)).resolves.toMatchObject({
      manifest: completed,
    })
  })

  it("fails closed when a referenced private object is corrupted or missing", async () => {
    const corruptRoot = await temporaryRoot("corrupt")
    const corrupt = await saveBaselineObservation(corruptRoot, observationInput("audit_private"))
    const answerPath = pathForObject(corruptRoot, corrupt.artifacts.answer.content_digest)
    await writeFile(
      answerPath,
      `${JSON.stringify({
        schema: "goppi.observation_private_object.v1",
        kind: "answer",
        content_digest: corrupt.artifacts.answer.content_digest,
        value: { answer: "tampered" },
      })}\n`,
    )
    await expect(
      readBaselineObservation(corruptRoot, corrupt.observation_id),
    ).rejects.toMatchObject({
      code: "OBSERVATION_ARTIFACT_INVALID",
    })

    const missingRoot = await temporaryRoot("missing")
    const missing = await saveBaselineObservation(missingRoot, observationInput("audit_private"))
    await unlink(pathForObject(missingRoot, missing.artifacts.receipt.content_digest))
    await expect(
      readBaselineObservation(missingRoot, missing.observation_id),
    ).rejects.toMatchObject({
      code: "OBSERVATION_ARTIFACT_MISSING",
    })
  })

  it("reads selected scoring evidence without loading retained answer or stream objects", async () => {
    const root = await temporaryRoot("evidence-only")
    const input = observationInput("full_trace_private")
    const manifest = await saveBaselineObservation(root, input)
    const privateArtifacts = [
      manifest.artifacts.answer,
      manifest.artifacts.stdout,
      manifest.artifacts.stderr,
    ]
    if (privateArtifacts.some((reference) => reference === undefined))
      throw new Error("full trace fixture is incomplete")
    await Promise.all(
      privateArtifacts.map((reference) =>
        unlink(pathForObject(root, reference?.content_digest ?? "missing")),
      ),
    )

    await expect(
      readBaselineObservationEvidence(root, manifest.observation_id),
    ).resolves.toMatchObject({
      manifest,
      artifacts: { receipt: input.receipt, verifier_result: input.verifier_result },
    })
    await expect(readBaselineObservation(root, manifest.observation_id)).rejects.toMatchObject({
      code: "OBSERVATION_ARTIFACT_MISSING",
    })
  })

  it("requires traces only for full retention and bounds both private streams", async () => {
    const root = await temporaryRoot("bounds")
    await expect(
      saveBaselineObservation(root, {
        ...observationInput("audit_private"),
        raw_streams: { stdout: "unexpected", stderr: "" },
      }),
    ).rejects.toMatchObject({ code: "OBSERVATION_INPUT_INVALID" })
    await expect(
      saveBaselineObservation(root, {
        ...observationInput("full_trace_private"),
        raw_streams: { stdout: "x".repeat(OBSERVATION_TRACE_MAX_BYTES + 1), stderr: "" },
      }),
    ).rejects.toMatchObject({ code: "OBSERVATION_ARTIFACT_TOO_LARGE" })
  })

  it("keeps the longest answer that Goppi scores, also when JSON writes each byte with six", async () => {
    const root = await temporaryRoot("longest-answer")
    const input = { ...observationInput("audit_private"), answer: "\u0001".repeat(1_048_576) }
    const { observation_id: id } = await saveBaselineObservation(root, input)
    const stored = await readBaselineObservation(root, id)
    expect(stored?.artifacts.answer === input.answer).toBe(true)
  })

  it("rejects a non-trace manifest that smuggles only one stream reference", () => {
    const input = observationInput("verdict_only")
    const observationId = calculateBaselineObservationId(input.identity)
    const payload = {
      schema: "goppi.baseline_observation_manifest.v1" as const,
      observation_id: observationId,
      arm: "baseline" as const,
      identity: input.identity,
      retention_profile: "verdict_only" as const,
      artifacts: {
        answer: {
          kind: "answer" as const,
          content_digest: DIGEST_A,
          availability: "digest_only" as const,
        },
        receipt: {
          kind: "receipt" as const,
          content_digest: DIGEST_B,
          availability: "private_object" as const,
        },
        verifier_result: {
          kind: "verifier_result" as const,
          content_digest: DIGEST_C,
          availability: "private_object" as const,
        },
        stdout: {
          kind: "stdout" as const,
          content_digest: DIGEST_A,
          availability: "private_object" as const,
        },
      },
    }
    expect(
      BaselineObservationManifestSchema.safeParse({
        ...payload,
        content_digest: calculateBaselineObservationManifestDigest(payload),
      }).success,
    ).toBe(false)
  })

  it("does not create project state when reading an unknown observation", async () => {
    const root = await temporaryRoot("read-only")
    await expect(readBaselineObservation(root, DIGEST_A)).resolves.toBeUndefined()
    await expect(stat(join(root, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("checkpoints an audit answer before verification and reuses its immutable object on completion", async () => {
    const root = await temporaryRoot("pending-audit")
    const input = observationInput("audit_private")
    const checkpoint = await savePendingBaselineAnswer(root, {
      identity: input.identity,
      retention_profile: "audit_private",
      answer: input.answer,
      runner_receipt: { attempt_id: input.identity.attempt_id },
    })
    const answerPath = pathForObject(root, checkpoint.answer.content_digest)
    const before = await stat(answerPath)

    expect(checkpoint).toMatchObject({
      verifier_status: "not_recorded",
      completion_status: "not_published",
    })
    await expect(readBaselineObservation(root, checkpoint.observation_id)).resolves.toBeUndefined()
    await expect(readPendingBaselineAnswer(root, checkpoint.observation_id)).resolves.toMatchObject(
      {
        checkpoint,
        answer: input.answer,
        runner_receipt: { attempt_id: input.identity.attempt_id },
      },
    )

    const completed = await saveBaselineObservation(root, input)
    const after = await stat(answerPath)
    expect(completed.artifacts.answer.content_digest).toBe(checkpoint.answer.content_digest)
    expect({ dev: after.dev, ino: after.ino }).toEqual({ dev: before.dev, ino: before.ino })
  })

  it("keeps a verdict-only pending answer digest without persisting its value", async () => {
    const root = await temporaryRoot("pending-verdict")
    const input = observationInput("verdict_only")
    const checkpoint = await savePendingBaselineAnswer(root, {
      identity: input.identity,
      retention_profile: "verdict_only",
      answer: input.answer,
      runner_receipt: { attempt_id: input.identity.attempt_id },
    })

    expect(checkpoint.answer.availability).toBe("digest_only")
    await expect(stat(pathForObject(root, checkpoint.answer.content_digest))).rejects.toMatchObject(
      { code: "ENOENT" },
    )
    await expect(readPendingBaselineAnswer(root, checkpoint.observation_id)).resolves.toMatchObject(
      {
        checkpoint,
        runner_receipt: { attempt_id: input.identity.attempt_id },
      },
    )
    expect(
      (await readPendingBaselineAnswer(root, checkpoint.observation_id))?.answer,
    ).toBeUndefined()
  })

  it("refuses completion with an answer that differs from its pending checkpoint", async () => {
    const root = await temporaryRoot("pending-conflict")
    const input = observationInput("audit_private")
    const checkpoint = await savePendingBaselineAnswer(root, {
      identity: input.identity,
      retention_profile: "audit_private",
      answer: input.answer,
      runner_receipt: { attempt_id: input.identity.attempt_id },
    })

    await expect(
      saveBaselineObservation(root, { ...input, answer: { answer: "Lyon" } }),
    ).rejects.toMatchObject({ code: "OBSERVATION_INPUT_INVALID" })
    await expect(readBaselineObservation(root, checkpoint.observation_id)).resolves.toBeUndefined()
  })
})

function observationInput(
  retentionProfile: SaveBaselineObservationInput["retention_profile"],
): SaveBaselineObservationInput {
  return {
    identity: {
      case_id: "capital-city",
      repeat_index: 0,
      attempt_id: "baseline-capital-city-0",
      evalset_digest: DIGEST_A,
      input_digest: DIGEST_B,
      verifier_digest: DIGEST_C,
    },
    retention_profile: retentionProfile,
    answer: { answer: "Paris" },
    receipt: { attempt_id: "baseline-capital-city-0", authenticated_elsewhere: false },
    verifier_result: { passed: true, reason: "exact_match" },
    ...(retentionProfile === "full_trace_private"
      ? { raw_streams: { stdout: "model output", stderr: "diagnostic" } }
      : {}),
  }
}

async function temporaryRoot(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `goppi-observations-${label}-`))
  roots.add(root)
  return root
}

function pathForManifest(root: string, observationId: string): string {
  return join(
    root,
    ".goppi",
    "observations",
    "private",
    "baseline",
    `${observationId.slice(7)}.json`,
  )
}

function pathForObject(root: string, digest: string): string {
  return join(
    root,
    ".goppi",
    "observations",
    "private",
    "objects",
    "sha256",
    `${digest.slice(7)}.json`,
  )
}
