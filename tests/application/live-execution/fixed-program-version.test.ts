import { describe, expect, it } from "vitest"

import { conformanceRunnerArgv } from "../../../src/application/live-execution/arm-requests.js"
import {
  assertFixedProgramEvidenceReplayable,
  assertFixedProgramResumable,
  FIXED_PROGRAM_VERSION,
  fixedProgramResumable,
  fixedProgramVersionToRecord,
  LocalRunFixedProgramChangedError,
  recordedFixedProgramVersion,
  runUsesFixedPrograms,
} from "../../../src/application/live-execution/fixed-program-version.js"
import {
  CANDIDATE_CODE_START_MARKER,
  conformanceRunnerPreflightsRunner,
} from "../../../src/application/live-execution/fixed-programs.js"
import { createLocalRunInventoryPresenceMarker } from "../../../src/application/live-execution/inventory-presence.js"
import { hasCandidateCodeFailureClaimInRepeatedEvidence } from "../../../src/application/live-execution/repeat-replay.js"

const DIGEST = `sha256:${"a".repeat(64)}`
const KEY = new Uint8Array(32).fill(3)
const reservation = (backend: "native" | "docker") =>
  ({
    schema: "goppi.local_run_reservation.v3",
    run_id: DIGEST,
    content_digest: `sha256:${"b".repeat(64)}`,
    backend,
  }) as const
/** A marker as goppi wrote it before it recorded fixed program versions. */
function legacyMarker(backend: "native" | "docker") {
  const { fixed_program_version: _version, ...rest } = createLocalRunInventoryPresenceMarker(
    reservation(backend),
    KEY,
    null,
  ) as { fixed_program_version: number | null } & Record<string, unknown>
  return { ...rest, schema: "goppi.local_run_inventory_presence.v1" } as never
}

describe("fixed program version", () => {
  it.each([
    ["a native conformance run", "native", "deterministic_node_conformance", [], true],
    ["a Docker conformance run", "docker", "deterministic_node_conformance", [], true],
    [
      "a Docker Pi run with one candidate call",
      "docker",
      "pi_1_5_0",
      [{}, { candidate_call_digest: DIGEST }],
      true,
    ],
    ["a Docker Pi run without candidate calls", "docker", "pi_1_5_0", [{}], false],
    ["a native Pi run", "native", "pi_1_5_0", [{ candidate_call_digest: DIGEST }], false],
  ] as const)("knows whether %s starts a fixed program", (_name, backend, profile, cases, uses) => {
    expect(runUsesFixedPrograms({ backend, runnerProfile: profile, cases })).toBe(uses)
  })

  it("records the current version for a run that starts a fixed program, and null otherwise", () => {
    const pi = { backend: "docker", runnerProfile: "pi_1_5_0" } as const
    expect(fixedProgramVersionToRecord({ ...pi, cases: [{ candidate_call_digest: DIGEST }] })).toBe(
      FIXED_PROGRAM_VERSION,
    )
    expect(fixedProgramVersionToRecord({ ...pi, cases: [{}] })).toBeNull()
    expect(
      fixedProgramVersionToRecord({ backend: "native", runnerProfile: "pi_1_5_0", cases: [] }),
    ).toBeNull()
  })

  it("starts the native conformance runner by the harness runner's absolute path", () => {
    // The path is in the argv, so a request rebuilt from another project location differs too.
    const native = {
      backend: "native",
      projectRoot: "/fixed/project",
      harness: { reference: { source_leaf_relative: ".goppi/workspaces/a/candidate" } },
    } as const
    const runner = JSON.stringify(
      "file:///fixed/project/.goppi/workspaces/a/candidate/tools/task-runner.mjs",
    )
    expect(conformanceRunnerArgv(native, 1)).toEqual([
      "--input-type=module",
      "-e",
      `import fs from "node:fs";import {runTask} from ${runner};const instruction=fs.readFileSync(0,"utf8");process.stdout.write(String(await runTask(instruction)));`,
    ])
    expect(conformanceRunnerArgv(native, 2)).toEqual([
      "--input-type=module",
      "-e",
      `import fs from "node:fs";const instruction=fs.readFileSync(0,"utf8");fs.writeSync(2, ${JSON.stringify(CANDIDATE_CODE_START_MARKER)});const {runTask}=await import(${runner});process.stdout.write(String(await runTask(instruction)));`,
    ])
    expect(conformanceRunnerArgv(native)).toEqual([
      "--input-type=module",
      "-e",
      `import fs from "node:fs";const instruction=fs.readFileSync(0,"utf8");fs.readFileSync(new URL(${runner}, "file:///"),"utf8");fs.writeSync(2, ${JSON.stringify(CANDIDATE_CODE_START_MARKER)});const {runTask}=await import(${runner});process.stdout.write(String(await runTask(instruction)));`,
    ])
    expect(conformanceRunnerPreflightsRunner(conformanceRunnerArgv(native))).toBe(true)
    expect(conformanceRunnerPreflightsRunner(conformanceRunnerArgv(native, 2))).toBe(false)
  })

  it("finds historical candidate-failure claims in non-primary repeats", () => {
    const failed = {
      outcomes: [
        {
          outcome: {
            kind: "unknown",
            reason: "agent_answer",
            detail: "candidate_code_failed",
          },
        },
      ],
    }
    const repeats = [
      { baseline: { outcomes: [] }, candidate: { outcomes: [] } },
      { baseline: { outcomes: [] }, candidate: failed },
    ] as never
    const repeatedClaim = hasCandidateCodeFailureClaimInRepeatedEvidence(repeats)

    expect(repeatedClaim).toBe(true)
    expect(() => assertFixedProgramEvidenceReplayable(2, repeatedClaim)).toThrow(
      expect.objectContaining({ code: "LOCAL_RUN_FIXED_PROGRAM_EVIDENCE_UNVERIFIED" }),
    )
  })

  it("reads the version a current marker recorded", () => {
    for (const version of [1, 2, 3, null]) {
      const marker = createLocalRunInventoryPresenceMarker(reservation("docker"), KEY, version)
      expect(recordedFixedProgramVersion(marker, { backend: "docker" })).toBe(version)
    }
  })

  it("treats a marker from before versions as version 1 unless the run is native Pi", () => {
    expect(recordedFixedProgramVersion(legacyMarker("docker"), { backend: "docker" })).toBe(1)
    expect(recordedFixedProgramVersion(legacyMarker("native"), { backend: "native" })).toBe(1)
    expect(
      recordedFixedProgramVersion(legacyMarker("native"), {
        backend: "native",
        trajectory_admission: {} as never,
      }),
    ).toBeNull()
  })

  it("resumes only a run that starts no fixed program or started the current one", () => {
    expect(fixedProgramResumable(null)).toBe(true)
    expect(fixedProgramResumable(FIXED_PROGRAM_VERSION)).toBe(true)
    expect(fixedProgramResumable(2)).toBe(false)
    expect(fixedProgramResumable(FIXED_PROGRAM_VERSION, FIXED_PROGRAM_VERSION + 1)).toBe(false)
    expect(() => assertFixedProgramResumable(1, 2)).toThrow(LocalRunFixedProgramChangedError)
    expect(() => assertFixedProgramResumable(1, 2)).toThrow(
      expect.objectContaining({ code: "LOCAL_RUN_FIXED_PROGRAM_CHANGED" }),
    )
    expect(() => assertFixedProgramResumable(null, 2)).not.toThrow()
  })
})
