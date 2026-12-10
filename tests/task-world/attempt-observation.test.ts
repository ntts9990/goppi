import { describe, expect, it } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import {
  sealTaskWorldAttemptObservation,
  verifyTaskWorldAttemptObservation,
} from "../../src/contracts/task-world-attempt-observation.js"
import {
  verifyTaskWorldDeltaAgainstBaseFiles,
  verifyTaskWorldDeltaReceipt,
} from "../../src/contracts/task-world-delta.js"

const sha = (character: string) => `sha256:${character.repeat(64)}`
const oid = (character: string) => character.repeat(40)

function digest(domain: string, payload: unknown): string {
  return calculateLengthPrefixedSha256([domain, canonicalJson(payload)])
}

function fixture() {
  const deltaPayload = {
    schema: "goppi.task_world_delta.v1" as const,
    workspace_path: "/tmp/world-attempt/workspace",
    base_commit: oid("1"),
    base_tree_oid: oid("2"),
    agent_draft_digest: sha("3"),
    exposure_digest: sha("4"),
    base_file_count: 1,
    observed_file_count: 2,
    observed_byte_count: 10,
    changes: [
      {
        path: "README.md",
        operation: "modify" as const,
        before: { mode: "100644" as const, sha256: sha("5"), size_bytes: 4 },
        after: { mode: "100644" as const, sha256: sha("6"), size_bytes: 5 },
      },
      {
        path: "new.txt",
        operation: "add" as const,
        after: { mode: "100644" as const, sha256: sha("b"), size_bytes: 5 },
      },
    ],
    status: "unattributed_workspace_delta" as const,
    observation: "read_only_workspace_scan" as const,
    workspace_origin: "not_established" as const,
    workspace_quiescence: "not_attested" as const,
    producer_identity: "not_established" as const,
    agent_execution: "not_observed" as const,
    test_execution: "not_observed" as const,
    reference_isolation: "not_established" as const,
  }
  const delta = {
    ...deltaPayload,
    content_digest: digest("goppi:task-world-delta:v1", deltaPayload),
  }
  const resultPayload = {
    schema: "goppi.task_world_docker_fixture_result.v1" as const,
    evidence_class: "local_model_free_execution_wiring" as const,
    attempt_id: "attempt-one",
    request_digest: sha("7"),
    materialize_receipt_digest: sha("8"),
    exposure_digest: delta.exposure_digest,
    process_receipt_digest: sha("9"),
    mount_check_digest: sha("a"),
    delta,
    workspace_source: "goppi_materialized_this_call" as const,
    workspace_quiescence: "container_cleanup_recorded_only" as const,
    producer_exclusivity: "not_established" as const,
    agent_execution: "not_observed" as const,
    test_execution: "not_observed" as const,
    acceptance: "not_available" as const,
    result_persistence: "not_sealed" as const,
  }
  const fixture_result = {
    ...resultPayload,
    content_digest: digest("goppi:task-world-docker-fixture-result:v1", resultPayload),
  }
  return {
    schema: "goppi.task_world_attempt_observation.v1",
    attempt_id: fixture_result.attempt_id,
    request_digest: fixture_result.request_digest,
    fixture_result,
    workspace_identity_before: { dev: "12", ino: "34", uid: 501, gid: 20, mode: 16877 },
    workspace_identity_after: { dev: "12", ino: "34", uid: 501, gid: 20, mode: 16877 },
    source_observation: "materialized_in_this_process_call",
    persistence: "immutable_local_artifact",
    producer_authenticity: "not_established",
  }
}

describe("persisted model-free task-world observation", () => {
  it("replays the same bound delta and honestly limits its evidence", () => {
    const observation = sealTaskWorldAttemptObservation(fixture())
    expect(verifyTaskWorldAttemptObservation(observation)).toEqual(observation)
    expect(verifyTaskWorldDeltaReceipt(observation.fixture_result.delta)).toEqual(
      observation.fixture_result.delta,
    )
    expect(
      verifyTaskWorldDeltaAgainstBaseFiles(observation.fixture_result.delta, [
        { path: "README.md", mode: "100644", sha256: sha("5"), size_bytes: 4 },
      ]),
    ).toEqual(observation.fixture_result.delta)
    expect(observation).toMatchObject({
      persistence: "immutable_local_artifact",
      producer_authenticity: "not_established",
      fixture_result: {
        agent_execution: "not_observed",
        test_execution: "not_observed",
        acceptance: "not_available",
      },
    })
  })

  it("rejects changed bytes, cross-attempt identity and a changed workspace inode", () => {
    const observation = sealTaskWorldAttemptObservation(fixture())
    expect(() =>
      verifyTaskWorldAttemptObservation({ ...observation, request_digest: sha("0") }),
    ).toThrow()
    expect(() =>
      sealTaskWorldAttemptObservation({ ...fixture(), attempt_id: "another-attempt" }),
    ).toThrow()
    expect(() =>
      sealTaskWorldAttemptObservation({
        ...fixture(),
        workspace_identity_after: { ...fixture().workspace_identity_after, ino: "35" },
      }),
    ).toThrow()
  })

  it("rejects an internally inconsistent delta even when its digest is recomputed", () => {
    const observation = sealTaskWorldAttemptObservation(fixture())
    const { content_digest: _digest, ...payload } = observation.fixture_result.delta
    const invalid = {
      ...payload,
      changes: [{ path: "README.md", operation: "add", before: payload.changes[0]?.before }],
    }
    expect(() =>
      verifyTaskWorldDeltaReceipt({
        ...invalid,
        content_digest: digest("goppi:task-world-delta:v1", invalid),
      }),
    ).toThrow()
  })

  it("rejects resealed baseline and count contradictions against the Docker inventory", () => {
    const delta = sealTaskWorldAttemptObservation(fixture()).fixture_result.delta
    const base = [{ path: "README.md", mode: "100644" as const, sha256: sha("5"), size_bytes: 4 }]
    const { content_digest: _digest, ...payload } = delta
    const changedBefore = {
      ...payload,
      changes: [
        { ...payload.changes[0], before: { mode: "100644", sha256: sha("0"), size_bytes: 4 } },
        payload.changes[1],
      ],
    }
    const resealedBefore = {
      ...changedBefore,
      content_digest: digest("goppi:task-world-delta:v1", changedBefore),
    }
    expect(verifyTaskWorldDeltaReceipt(resealedBefore)).toEqual(resealedBefore)
    expect(() => verifyTaskWorldDeltaAgainstBaseFiles(resealedBefore, base)).toThrow()

    const changedTotal = { ...payload, observed_byte_count: 11 }
    const resealedTotal = {
      ...changedTotal,
      content_digest: digest("goppi:task-world-delta:v1", changedTotal),
    }
    expect(verifyTaskWorldDeltaReceipt(resealedTotal)).toEqual(resealedTotal)
    expect(() => verifyTaskWorldDeltaAgainstBaseFiles(resealedTotal, base)).toThrow()
  })
})
