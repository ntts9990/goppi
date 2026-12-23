import { randomBytes } from "node:crypto"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import {
  CANDIDATE_JSON_SCORER_ID,
  parseCanonicalCandidateJsonExpectedBody,
  serializePrivateCandidateJsonExpectedBodyV2,
} from "../../src/evalset/candidate-call-contracts.js"
import {
  type LocalEvalsetAuthoringSpec,
  LocalEvalsetAuthoringSpecSchema,
  type PreparedLocalEvalsetAuthoringSpec,
} from "../../src/evalset/local-authoring.js"
import {
  EvalsetVerifierPreparationError,
  prepareLocalEvalsetAuthoringSpec,
} from "../../src/evalset/verifier-preparation.js"
import { createCompareVerifierProgram } from "../../src/verifier/compare-verifier-scripts.js"

// A pass-through spy, so a test can see which draws became nonces.
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>()
  return { ...actual, randomBytes: vi.fn(actual.randomBytes) }
})

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("evalset verifier preparation", () => {
  it("reuses commitments across redrafts and metadata-only edits", async () => {
    const root = await createRoot()
    const source = createSpec()

    const first = await prepareLocalEvalsetAuthoringSpec(root, source)
    const redraft = await prepareLocalEvalsetAuthoringSpec(root, source)
    const metadataEdit = await prepareLocalEvalsetAuthoringSpec(root, {
      ...source,
      evalset_id: "private-commitment-redraft",
      created_at: "2026-11-09T01:00:00Z",
    })

    expect(redraft).toEqual(first)
    expect(metadataEdit.evalset_id).not.toBe(first.evalset_id)
    expect(nonces(metadataEdit)).toEqual(nonces(first))
    expect(await recordNames(root)).toHaveLength(source.cases.length)
  })

  it("uses a different nonce for a different exact verifier payload", async () => {
    const root = await createRoot()
    const source = createSpec()
    const first = await prepareLocalEvalsetAuthoringSpec(root, source)
    const changed = LocalEvalsetAuthoringSpecSchema.parse({
      ...source,
      cases: source.cases.map((evalCase, index) =>
        index === 0
          ? {
              ...evalCase,
              verifier_body: createCompareVerifierProgram({
                kind: "json",
                expected: '{"value":99}',
              }).body,
            }
          : evalCase,
      ),
    })

    const second = await prepareLocalEvalsetAuthoringSpec(root, changed)

    expect(nonces(second)[0]).not.toBe(nonces(first)[0])
    expect(nonces(second)[1]).toBe(nonces(first)[1])
  })

  it("refuses a caller-selected v2 nonce without a matching private winner", async () => {
    const root = await createRoot()
    const source = createSpec()
    const injected = LocalEvalsetAuthoringSpecSchema.parse({
      ...source,
      cases: source.cases.map((evalCase) => ({
        ...evalCase,
        verifier_body: serializePrivateCandidateJsonExpectedBodyV2(
          evalCase.verifier_body,
          "a".repeat(64),
        ),
      })),
    })

    await expect(prepareLocalEvalsetAuthoringSpec(root, injected)).rejects.toMatchObject({
      code: "EVALSET_VERIFIER_COMMITMENT_INVALID",
    })
    await expect(readdir(join(root, commitmentDirectory))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses NFC-colliding expected keys before authoring writes", async () => {
    const root = await createRoot()
    const source = createSpec()
    const colliding = LocalEvalsetAuthoringSpecSchema.parse({
      ...source,
      cases: source.cases.map((evalCase, index) =>
        index === 0
          ? {
              ...evalCase,
              verifier_body: canonicalJson({
                schema: "goppi.compare_expected.v1",
                kind: "json",
                expected_file: "expected.json",
                expected: '{"caf\u00e9":1,"cafe\u0301":2}',
              }),
            }
          : evalCase,
      ),
    })

    await expect(prepareLocalEvalsetAuthoringSpec(root, colliding)).rejects.toMatchObject({
      code: "EVALSET_VERIFIER_PREPARATION_INPUT_INVALID",
    })
    await expect(readdir(join(root, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("returns a non-isolated spec without creating authoring storage", async () => {
    const root = await createRoot()
    const source = createNonIsolatedSpec()

    await expect(prepareLocalEvalsetAuthoringSpec(root, source)).resolves.toBe(source)
    await expect(readdir(join(root, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses oversized private records before publication", async () => {
    const recordRoot = await createRoot()
    const recordSource = createSpec()
    const oversizedExpected = JSON.stringify("a".repeat(1_048_574))
    const oversizedRecord = LocalEvalsetAuthoringSpecSchema.parse({
      ...recordSource,
      cases: recordSource.cases.map((evalCase) => ({
        ...evalCase,
        verifier_body: canonicalJson({
          schema: "goppi.compare_expected.v1",
          kind: "json",
          expected_file: "expected.json",
          expected: oversizedExpected,
        }),
      })),
    })

    await expect(
      prepareLocalEvalsetAuthoringSpec(recordRoot, oversizedRecord),
    ).rejects.toMatchObject({
      code: "EVALSET_VERIFIER_COMMITMENT_INVALID",
    })
    await expect(readdir(join(recordRoot, commitmentDirectory))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("converges concurrent creators on the persisted winners", async () => {
    const root = await createRoot()
    const source = createSpec()

    const prepared = await Promise.all(
      Array.from({ length: 12 }, () => prepareLocalEvalsetAuthoringSpec(root, source)),
    )

    expect(new Set(prepared.map((value) => canonicalJson(value)))).toHaveLength(1)
    expect(await recordNames(root)).toHaveLength(source.cases.length)
    expect(await callRecordNames(root)).toHaveLength(source.cases.length)
  })

  it("refuses a corrupt immutable commitment without exposing its lookup path", async () => {
    const root = await createRoot()
    const source = createSpec()
    await prepareLocalEvalsetAuthoringSpec(root, source)
    const names = await recordNames(root)
    const leaf = requiredAt(names, 0)
    const path = join(root, commitmentDirectory, leaf)
    const record = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown> & {
      verifier_body_v2?: unknown
    }
    record.verifier_body_v2 = "corrupt"
    await writeFile(path, JSON.stringify(record), { encoding: "utf8", mode: 0o600 })

    const failure = await prepareLocalEvalsetAuthoringSpec(root, source).catch(
      (cause: unknown) => cause,
    )

    expect(failure).toBeInstanceOf(EvalsetVerifierPreparationError)
    expect(failure).toMatchObject({ code: "EVALSET_VERIFIER_COMMITMENT_INVALID" })
    expect((failure as Error).message).toBe("EVALSET_VERIFIER_COMMITMENT_INVALID")
    expect((failure as Error).message).not.toContain(leaf)
    expect(JSON.stringify(failure)).not.toContain(leaf)
    expect(failure).not.toHaveProperty("cause")
  })

  it("returns a complete nonce-bound spec without persisting a duplicate private copy", async () => {
    const root = await createRoot()
    const prepared = await prepareLocalEvalsetAuthoringSpec(root, createSpec())
    await expect(readdir(join(root, ".goppi/authoring/prepared-evalsets"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    for (const evalCase of prepared.cases) {
      expect(parseCanonicalCandidateJsonExpectedBody(evalCase.verifier_body)).toMatchObject({
        schema: "goppi.compare_expected.v2",
        commitment_nonce: expect.stringMatching(/^[a-f0-9]{64}$/u),
      })
    }
  })

  it("draws one call nonce per case material and keeps it across redrafts and labels", async () => {
    const root = await createRoot()
    const source = createSpec()

    const first = await prepareLocalEvalsetAuthoringSpec(root, source)
    const relabeled = await prepareLocalEvalsetAuthoringSpec(root, {
      ...source,
      evalset_id: "private-commitment-relabeled",
      created_at: "2026-11-09T01:00:00Z",
      cases: source.cases.map((evalCase) => ({
        ...evalCase,
        case_id: `renamed-${evalCase.case_id}`,
        family: "renamed-private-commitment",
      })),
    })

    for (const [index, evalCase] of first.cases.entries()) {
      expect(evalCase.candidate_call).toEqual({
        ...requiredAt(source.cases, index).candidate_call,
        commitment_nonce: expect.stringMatching(/^[a-f0-9]{64}$/u),
      })
    }
    expect(callNonces(relabeled)).toEqual(callNonces(first))
    expect(await callRecordNames(root)).toHaveLength(source.cases.length)
  })

  it("gives cases that share a call but not their material their own call nonces", async () => {
    const root = await createRoot()
    const source = createSpec()
    const shared = LocalEvalsetAuthoringSpecSchema.parse({
      ...source,
      cases: source.cases.map((evalCase) => ({
        ...evalCase,
        candidate_call: requiredAt(source.cases, 0).candidate_call,
      })),
    })

    const first = await prepareLocalEvalsetAuthoringSpec(root, shared)
    const edited = await prepareLocalEvalsetAuthoringSpec(
      root,
      LocalEvalsetAuthoringSpecSchema.parse({
        ...shared,
        cases: shared.cases.map((evalCase, index) =>
          index === 0
            ? { ...evalCase, instruction: "Return another synthetic value" }
            : {
                ...evalCase,
                verifier_body: createCompareVerifierProgram({ kind: "json", expected: "99" }).body,
              },
        ),
      }),
    )

    expect(new Set(callNonces(first)).size).toBe(shared.cases.length)
    expect(callNonces(edited)[0]).not.toBe(callNonces(first)[0])
    expect(callNonces(edited)[1]).not.toBe(callNonces(first)[1])
    expect(await prepareLocalEvalsetAuthoringSpec(root, shared)).toEqual(first)
  })

  it("draws each new call nonce as 32 bytes from node:crypto randomBytes", async () => {
    const draws = vi.mocked(randomBytes)
    draws.mockClear()

    const prepared = await prepareLocalEvalsetAuthoringSpec(await createRoot(), createSpec())

    const drawn = draws.mock.calls.flatMap(([size], index) => {
      const value = draws.mock.results[index]?.value
      return size === 32 && Buffer.isBuffer(value) ? [value.toString("hex")] : []
    })
    for (const evalCase of prepared.cases)
      expect(drawn).toContain(evalCase.candidate_call?.commitment_nonce)
  })

  it("fails closed on a call-bearing spec whose cases are not all fixed-scorer calls", async () => {
    const root = await createRoot()
    const source = createSpec()
    // The authoring schema refuses this mix; the preparation must not pass a case through either.
    const mixed: LocalEvalsetAuthoringSpec = {
      ...source,
      cases: [requiredAt(createNonIsolatedSpec().cases, 0), requiredAt(source.cases, 1)],
    }

    await expect(prepareLocalEvalsetAuthoringSpec(root, mixed)).rejects.toMatchObject({
      code: "EVALSET_VERIFIER_PREPARATION_INPUT_INVALID",
    })
    await expect(readdir(join(root, ".goppi"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses a stored call that is not the authored call", async () => {
    const root = await createRoot()
    const source = createSpec()

    await prepareLocalEvalsetAuthoringSpec(root, source)
    const leaf = requiredAt(await callRecordNames(root), 0)
    const path = join(root, callCommitmentDirectory, leaf)
    const record = JSON.parse(await readFile(path, "utf8")) as {
      candidate_call: { module_path: string }
    }
    record.candidate_call.module_path = "src/substituted.js"
    await writeFile(path, JSON.stringify(record), { encoding: "utf8", mode: 0o600 })

    const failure = await prepareLocalEvalsetAuthoringSpec(root, source).catch(
      (cause: unknown) => cause,
    )

    expect(failure).toBeInstanceOf(EvalsetVerifierPreparationError)
    expect(failure).toMatchObject({ code: "EVALSET_VERIFIER_COMMITMENT_INVALID" })
    expect(JSON.stringify(failure)).not.toContain(leaf)
    expect(failure).not.toHaveProperty("cause")
  })
})

const commitmentDirectory = ".goppi/authoring/private/compare-json-commitments"
const callCommitmentDirectory = ".goppi/authoring/private/candidate-call-commitments"

async function createRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-verifier-preparation-"))
  roots.push(root)
  return root
}

async function recordNames(root: string): Promise<string[]> {
  return readdir(join(root, commitmentDirectory))
}

async function callRecordNames(root: string): Promise<string[]> {
  return readdir(join(root, callCommitmentDirectory))
}

function callNonces(spec: PreparedLocalEvalsetAuthoringSpec): (string | undefined)[] {
  return spec.cases.map((evalCase) => evalCase.candidate_call?.commitment_nonce)
}

function nonces(spec: PreparedLocalEvalsetAuthoringSpec): string[] {
  return spec.cases.map((evalCase) => {
    const body = parseCanonicalCandidateJsonExpectedBody(evalCase.verifier_body)
    if (body.schema !== "goppi.compare_expected.v2") throw new Error("fixture was not prepared")
    return body.commitment_nonce
  })
}

function createSpec(): LocalEvalsetAuthoringSpec {
  return LocalEvalsetAuthoringSpecSchema.parse({
    schema: "goppi.evalset_authoring_spec.v1",
    evalset_id: "private-commitment",
    created_at: "2026-11-09T00:00:00Z",
    classification: "synthetic_fixture",
    split_policy: {
      schema: "goppi.split_policy.v1",
      algorithm: "sha256_threshold_v1",
      salt: "private-commitment",
      confirm_fraction: 0.5,
    },
    cases: [1, 2].map((value) => ({
      case_id: `commitment-${value}`,
      family: "synthetic-private-commitment",
      instruction: `Return synthetic value ${value}`,
      verifier: { verifier_id: CANDIDATE_JSON_SCORER_ID, outcome: "binary" },
      budget: { max_steps: 1, max_tokens: 64, max_cost_usd: 0, timeout_ms: 1_000 },
      source: { kind: "synthetic", reference: `synthetic/commitment-${value}` },
      verifier_body: createCompareVerifierProgram({
        kind: "json",
        expected: JSON.stringify({ value }),
      }).body,
      candidate_call: {
        schema: "goppi.candidate_json_call.v1",
        module_path: `src/commitment-${value}.js`,
        export_name: "answer",
        arguments: [],
      },
    })),
  })
}

function createNonIsolatedSpec(): LocalEvalsetAuthoringSpec {
  const source = createSpec()
  return LocalEvalsetAuthoringSpecSchema.parse({
    ...source,
    cases: source.cases.map(({ candidate_call: _candidateCall, ...evalCase }) => ({
      ...evalCase,
      verifier: { verifier_id: "local-conformance-verifier-v1", outcome: "binary" },
      verifier_body: `synthetic-verifier:${evalCase.case_id}`,
    })),
  })
}

function requiredAt<T>(values: readonly T[], index: number): T {
  const value = values[index]
  if (value === undefined) throw new Error(`missing fixture value at ${index}`)
  return value
}
