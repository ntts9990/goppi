import { createHash } from "node:crypto"
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import type { z } from "zod"
import { verifyPairedRunExchange } from "../../src/application/paired-run-handoff.js"
import { readPairedRunExchange } from "../../src/application/paired-run-verify.js"
import {
  PairedTrajectoryDocumentSchema,
  PairedTrajectoryManifestSchema,
  prepareTrajectoryExchange,
  TRAJECTORY_FILES,
  trajectoryManifestDigest,
  validateTrajectoryExchange,
} from "../../src/application/paired-trajectory-exchange.js"
import {
  calculatePairedTrajectoryRosterDigest,
  PairedTrajectoryResolvedUnitSchema,
  PairedTrajectoryRowKeySchema,
} from "../../src/binding/paired-trajectory.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"

type Mutable<T> = T extends readonly (infer Item)[]
  ? Mutable<Item>[]
  : T extends object
    ? { -readonly [Key in keyof T]: Mutable<T[Key]> }
    : T

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

// These frozen synthetic portable bytes establish closure checks, never authentic execution.
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "goppi-trajectory-handoff-"))
  roots.push(root)
  const output = join(root, "handoff")
  await mkdir(output, { mode: 0o700 })
  const pairedRoot = join(output, "paired")
  const trajectoryRoot = join(output, "trajectory")
  await mkdir(pairedRoot, { mode: 0o700 })
  await mkdir(trajectoryRoot, { mode: 0o700 })
  for (const name of ["rows.jsonl", "execution.json", "schema.json", "manifest.json"]) {
    const raw = await readFile(
      new URL(`../fixtures/paired-exchange/full-stage-v1/${name}.raw`, import.meta.url),
    )
    await writeFile(join(pairedRoot, name), raw, { mode: 0o600 })
  }
  const paired = await readPairedRunExchange({ inputRoot: pairedRoot })
  if (paired.format !== "v1") throw new Error("expected the frozen v1 fixture")
  const groups = new Map<string, (typeof paired.rows)[number][]>()
  for (const row of paired.rows) {
    const key = JSON.stringify([row.stage, row.arm, row.repeat_index])
    groups.set(key, [...(groups.get(key) ?? []), row])
  }
  const units = [...groups.values()].map((rows) => {
    const row = rows[0]
    if (row === undefined) throw new Error("fixture row missing")
    const stage = paired.execution.stages.find((value) => value.stage === row.stage)
    if (stage === undefined) throw new Error("fixture stage missing")
    return PairedTrajectoryResolvedUnitSchema.parse({
      schema: "goppi.paired_trajectory_resolved_unit.v1",
      unit: {
        cycle_run_id: row.cycle_run_id,
        stage_run_id: row.stage_run_id,
        stage: row.stage,
        stage_input_digest: stage.stage_input_digest,
        repeat_index: row.repeat_index,
        repeat_run_id: row.repeat_run_id,
        arm: row.arm,
      },
      context: null,
      capture_profile: null,
      bundle_digest: row.evidence_digest,
      source_availability: "not_retained",
      unavailable_reason: "capture_policy_unrecorded",
      capture_completeness: "incomplete",
      roster_count: rows.length,
      roster_digest: calculatePairedTrajectoryRosterDigest(rows.map((value) => value.case_id)),
      cases: rows.map((value) => ({
        row_key: PairedTrajectoryRowKeySchema.unwrap().strip().parse(value),
        evidence_digest: value.evidence_digest,
        trace_digest: value.trace_digest,
        verifier: value.verifier,
        verifier_observation: null,
        spans: [],
      })),
    })
  })
  const trajectory = prepareTrajectoryExchange(paired, units)
  for (const name of TRAJECTORY_FILES)
    await writeFile(join(trajectoryRoot, name), trajectory.bytes[name], { mode: 0o600 })
  return { root, output, pairedRoot, trajectoryRoot, paired, trajectory, units }
}

async function rewriteDocument(
  f: Awaited<ReturnType<typeof fixture>>,
  mutate: (value: Mutable<z.infer<typeof PairedTrajectoryDocumentSchema>>) => void,
) {
  const value = JSON.parse(f.trajectory.bytes["trajectory.json"].toString())
  mutate(value)
  const bytes = Buffer.from(`${canonicalJson(value)}\n`)
  await writeFile(join(f.trajectoryRoot, "trajectory.json"), bytes)
  const { content_digest: _digest, ...payload } = structuredClone(f.trajectory.manifest)
  const files = [...payload.files]
  files[0] = {
    path: "trajectory.json",
    sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    bytes: bytes.byteLength,
  }
  await writeFile(
    join(f.trajectoryRoot, "manifest.json"),
    `${canonicalJson({ ...payload, files, content_digest: trajectoryManifestDigest({ ...payload, files }) })}\n`,
  )
}

describe("one-directory paired trajectory handoff", () => {
  it("verifies the frozen real-adapter synthetic 144-row handoff without a source project", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-frozen-trajectory-"))
    roots.push(root)
    const fixtureUrl = new URL("../fixtures/paired-trajectory/native-pi-v1/", import.meta.url)
    const pinnedManifests: Readonly<Record<string, string>> = {
      "paired/manifest.json": "d437983b3ced8fa3d63dfe35183ef8e6005506b65aa7f58b1081d064476e8074",
      "trajectory/manifest.json":
        "350e037a4b56b0266e4712f1f73589c91cd228bb40bcbd77a984c1dded8a07c5",
    }
    for (const [child, names] of [
      ["paired", ["rows.jsonl", "execution.json", "schema.json", "manifest.json"]],
      ["trajectory", ["trajectory.json", "schema.json", "manifest.json"]],
    ] as const) {
      await mkdir(join(root, child), { mode: 0o700 })
      for (const name of names) {
        const path = `${child}/${name}`
        const bytes = await readFile(new URL(`${path}.raw`, fixtureUrl))
        const pinned = pinnedManifests[path]
        if (pinned !== undefined)
          expect(createHash("sha256").update(bytes).digest("hex")).toBe(pinned)
        await writeFile(join(root, path), bytes, { mode: 0o600 })
      }
    }
    const result = await verifyPairedRunExchange({ inputRoot: root })
    expect(result).toMatchObject({
      status: "valid",
      row_count: 144,
      authenticity: "content_digest_only",
      trajectory: { status: "valid", availability_counts: { retained: 144, total: 144 } },
      producer_projection_independently_verified: false,
    })
    const document = PairedTrajectoryDocumentSchema.parse(
      JSON.parse(await readFile(join(root, "trajectory/trajectory.json"), "utf8")),
    )
    expect(document.units).toHaveLength(12)
    const statuses = document.units.flatMap((unit) =>
      unit.cases.flatMap((entry) =>
        entry.spans.flatMap((span) => (span.kind === "tool" ? [span.status] : [])),
      ),
    )
    expect(statuses).toContain("error")
    expect(statuses).toContain("ok")
  })
  it("does not interpret Pi 1.5 capture semantics with the frozen historical schema bytes", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-historical-trajectory-schema-"))
    roots.push(root)
    const fixtureUrl = new URL("../fixtures/paired-trajectory/native-pi-v1/", import.meta.url)
    const pairedRoot = join(root, "paired")
    const trajectoryRoot = join(root, "trajectory")
    await mkdir(pairedRoot, { mode: 0o700 })
    await mkdir(trajectoryRoot, { mode: 0o700 })
    for (const [directory, names] of [
      [pairedRoot, ["rows.jsonl", "execution.json", "schema.json", "manifest.json"]],
      [trajectoryRoot, ["trajectory.json", "schema.json", "manifest.json"]],
    ] as const) {
      for (const name of names) {
        await writeFile(
          join(directory, name),
          await readFile(
            new URL(
              `${directory === pairedRoot ? "paired" : "trajectory"}/${name}.raw`,
              fixtureUrl,
            ),
          ),
          { mode: 0o600 },
        )
      }
    }
    const paired = await readPairedRunExchange({ inputRoot: pairedRoot })
    if (paired.format !== "v1") throw new Error("expected the frozen v1 fixture")
    const document = PairedTrajectoryDocumentSchema.parse({
      ...JSON.parse(await readFile(join(trajectoryRoot, "trajectory.json"), "utf8")),
      profile: "native_pi_1_5_lifecycle.v1",
    })
    const manifest = PairedTrajectoryManifestSchema.parse(
      JSON.parse(await readFile(join(trajectoryRoot, "manifest.json"), "utf8")),
    )
    const bytes = Object.fromEntries(
      await Promise.all(
        TRAJECTORY_FILES.map(async (name) => [name, await readFile(join(trajectoryRoot, name))]),
      ),
    ) as Record<(typeof TRAJECTORY_FILES)[number], Buffer>
    expect(() => validateTrajectoryExchange({ document, manifest, bytes }, paired)).toThrow(
      "PAIRED_TRAJECTORY_SCHEMA_UNSUPPORTED",
    )
  })
  it("labels a new Pi 1.5 handoff with the Pi 1.5 capture profile even when capture was unavailable", async () => {
    const f = await fixture()
    const paired = {
      ...f.paired,
      execution: {
        ...f.paired.execution,
        source: {
          ...f.paired.execution.source,
          runner: { ...f.paired.execution.source.runner, profile: "pi_1_5_0" as const },
        },
      },
    }
    const trajectory = prepareTrajectoryExchange(paired, f.units)
    expect(trajectory.document.profile).toBe("native_pi_1_5_lifecycle.v1")
    expect(trajectory.document.units.every((unit) => unit.capture_profile === null)).toBe(true)
  })
  it("rejects a recomputed handoff that claims a Pi 1.5 profile for Pi 1.3 source evidence", async () => {
    const f = await fixture()
    await rewriteDocument(f, (document) => {
      document.profile = "native_pi_1_5_lifecycle.v1"
    })
    await expect(verifyPairedRunExchange({ inputRoot: f.output })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_EXCHANGE_INVALID",
    })
  })
  it("moves one directory intact and recognizes an explicitly selected bare inner closure", async () => {
    const f = await fixture()
    const moved = join(f.root, "moved")
    await rename(f.output, moved)
    const result = await verifyPairedRunExchange({ inputRoot: moved })
    expect(result).toMatchObject({
      schema: "goppi.paired_run_verification_result.v2",
      layout: "paired_trajectory_handoff",
      status: "valid",
      paired_output: join(moved, "paired"),
      trajectory: {
        status: "valid",
        availability_counts: { not_retained: 10, retained: 0, total: 10 },
      },
    })
    const bare = join(f.root, "paired-only")
    await cp(join(moved, "paired"), bare, { recursive: true })
    expect(await verifyPairedRunExchange({ inputRoot: bare })).toMatchObject({
      layout: "bare_paired",
      trajectory: { status: "not_supplied", output: null },
    })
  })

  it("never promotes a self-consistent fabricated producer claim to source authentication", async () => {
    const f = await fixture()
    expect(f.trajectory.document.producer_claims.source_authentication_checked).toBe(true)
    const result = await verifyPairedRunExchange({ inputRoot: f.output })
    expect(result).toMatchObject({
      authenticity: "content_digest_only",
      local_checks: {
        source_authentication: "not_reperformed",
        retained_trace_binding: "not_reperformed",
      },
      source_local_authentication_independently_reverified: false,
      producer_projection_independently_verified: false,
      independent_provenance_established: false,
    })
  })

  it.each([
    "missing-directory",
    "missing-manifest",
    "extra-root-file",
    "symlink-child",
    "extra-child-file",
  ])("refuses incomplete or ambiguous outer topology: %s", async (damage) => {
    const f = await fixture()
    if (damage === "missing-directory") await rm(f.trajectoryRoot, { recursive: true })
    if (damage === "missing-manifest") await rm(join(f.trajectoryRoot, "manifest.json"))
    if (damage === "extra-root-file") await writeFile(join(f.output, "extra.json"), "{}")
    if (damage === "symlink-child") {
      const target = join(f.root, "linked-trajectory")
      await rename(f.trajectoryRoot, target)
      await symlink(target, f.trajectoryRoot)
    }
    if (damage === "extra-child-file") await writeFile(join(f.trajectoryRoot, "extra.json"), "{}")
    await expect(verifyPairedRunExchange({ inputRoot: f.output })).rejects.toMatchObject({
      code: "PAIRED_VERIFY_INPUT_INVALID",
    })
    expect(await verifyPairedRunExchange({ inputRoot: f.pairedRoot })).toMatchObject({
      trajectory: { status: "not_supplied" },
    })
  })

  it.each([
    "missing-row",
    "duplicate-unit",
    "wrong-repeat",
    "wrong-bundle",
    "wrong-verifier",
    "false-retention",
    "wrong-closure",
    "invented-spans",
    "wrong-count",
    "wrong-stage-input",
  ])(
    "rejects cross-link corruption after all portable hashes are recomputed: %s",
    async (change) => {
      const f = await fixture()
      await rewriteDocument(f, (document) => {
        const unit = document.units[0]
        if (unit === undefined) throw new Error("fixture unit missing")
        const row = unit.cases[0]
        if (row === undefined) throw new Error("fixture row missing")
        if (change === "missing-row") unit.cases.pop()
        if (change === "duplicate-unit") document.units.push(unit)
        if (change === "wrong-repeat") row.row_key.repeat_index += 1
        if (change === "wrong-bundle") row.evidence_digest = `sha256:${"e".repeat(64)}`
        if (change === "wrong-verifier") row.verifier.verifier_digest = `sha256:${"e".repeat(64)}`
        if (change === "false-retention") unit.source_availability = "retained"
        if (change === "wrong-closure") document.paired_manifest_digest = `sha256:${"e".repeat(64)}`
        if (change === "invented-spans") row.spans.push({ kind: "llm", span_id: "invented" })
        if (change === "wrong-count") document.availability_counts.total -= 1
        if (change === "wrong-stage-input")
          unit.unit.stage_input_digest = `sha256:${"e".repeat(64)}`
      })
      await expect(verifyPairedRunExchange({ inputRoot: f.output })).rejects.toMatchObject({
        code: "PAIRED_VERIFY_EXCHANGE_INVALID",
      })
    },
  )

  it("rechecks the paired snapshot after reading its companion", async () => {
    const f = await fixture()
    await expect(
      verifyPairedRunExchange(
        { inputRoot: f.output },
        {
          afterRead: async (name) => {
            if (name === "trajectory/manifest.json")
              await writeFile(join(f.pairedRoot, "rows.jsonl"), "changed\n")
          },
        },
      ),
    ).rejects.toMatchObject({ code: "PAIRED_VERIFY_INPUT_INVALID" })
  })

  it("counts all seven files and preserves separate privacy reporting", async () => {
    const f = await fixture()
    const total = f.paired.totalBytes + f.trajectory.totalBytes
    await expect(
      verifyPairedRunExchange({ inputRoot: f.output, maxBytes: total - 1 }),
    ).rejects.toMatchObject({ code: "PAIRED_VERIFY_LIMIT_EXCEEDED" })
    expect(await verifyPairedRunExchange({ inputRoot: f.output, maxBytes: total })).toMatchObject({
      status: "valid",
      privacy_status: "private_defaults_match",
    })
    await chmod(f.output, 0o750)
    expect(await verifyPairedRunExchange({ inputRoot: f.output })).toMatchObject({
      status: "valid",
      privacy_status: "private_defaults_differ",
    })
    expect((await lstat(join(f.trajectoryRoot, "trajectory.json"))).mode & 0o777).toBe(0o600)
  })
})
