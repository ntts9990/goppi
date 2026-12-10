import { describe, expect, it } from "vitest"

import {
  createTaskWorldHostAuthorizationRecords,
  judgeTaskWorldHostAuthorization,
  sealTaskWorldHostAuthorization,
  type TaskWorldHostAuthorizationSlot,
  type TaskWorldHostAuthorizationSubject,
  type TaskWorldHostBinding,
  taskWorldHostAuthorizationKeys,
  taskWorldHostBindingMac,
  taskWorldHostBindingMacMatches,
  verifyTaskWorldHostAuthorization,
} from "../../src/contracts/task-world-host-authorization.js"

const KEY = new Uint8Array(32).fill(7)
const OTHER_KEY = new Uint8Array(32).fill(8)
const BINDING: TaskWorldHostBinding = {
  operator_uid: 501,
  host_identity: "host-a",
  docker_context_name: "desktop-linux",
  docker_engine_id: "engine-a",
}
const SUBJECT: TaskWorldHostAuthorizationSubject = {
  authorization_id: `grant-${"a".repeat(32)}`,
  grant_digest: `sha256:${"1".repeat(64)}`,
  policy_digest: `sha256:${"2".repeat(64)}`,
  attempt_id: `pi-${"3".repeat(32)}`,
}
const AT = new Date("2026-11-18T00:00:00.000Z")

const present = (value: unknown, created = false): TaskWorldHostAuthorizationSlot => ({
  state: "present",
  value,
  created,
})
const ABSENT: TaskWorldHostAuthorizationSlot = { state: "absent" }
const judge = (
  slots: readonly [TaskWorldHostAuthorizationSlot, TaskWorldHostAuthorizationSlot],
  overrides: Partial<{ key: Uint8Array; observed: TaskWorldHostBinding }> = {},
) =>
  judgeTaskWorldHostAuthorization({
    key: overrides.key ?? KEY,
    observed: overrides.observed ?? BINDING,
    subject: SUBJECT,
    slots,
  })

describe("task-world host authorization contract", () => {
  it("derives the grant and policy-attempt keys apart and in one lexicographic order", () => {
    const keys = taskWorldHostAuthorizationKeys(SUBJECT)
    expect(keys.map(({ key_kind }) => key_kind).sort()).toEqual([
      "authorization_id",
      "policy_attempt",
    ])
    expect(keys[0].key_digest < keys[1].key_digest).toBe(true)
    // Another grant for the same policy attempt shares only the policy-attempt key.
    const other = taskWorldHostAuthorizationKeys({
      ...SUBJECT,
      authorization_id: `grant-${"b".repeat(32)}`,
      grant_digest: `sha256:${"4".repeat(64)}`,
    })
    const shared = keys.filter((key) => other.some((o) => o.key_digest === key.key_digest))
    expect(shared.map(({ key_kind }) => key_kind)).toEqual(["policy_attempt"])
  })

  it("binds the MAC to the host key, operator UID, host, daemon and subject", () => {
    const mac = taskWorldHostBindingMac(KEY, BINDING, SUBJECT)
    expect(mac).toMatch(/^hmac-sha256:[a-f0-9]{64}$/u)
    expect(taskWorldHostBindingMacMatches(KEY, BINDING, SUBJECT, mac)).toBe(true)
    for (const changed of [
      { ...BINDING, operator_uid: 502 },
      { ...BINDING, host_identity: "host-b" },
      { ...BINDING, docker_context_name: "default" },
      { ...BINDING, docker_engine_id: "engine-b" },
    ])
      expect(taskWorldHostBindingMacMatches(KEY, changed, SUBJECT, mac)).toBe(false)
    expect(
      taskWorldHostBindingMacMatches(
        KEY,
        BINDING,
        { ...SUBJECT, policy_digest: `sha256:${"9".repeat(64)}` },
        mac,
      ),
    ).toBe(false)
    expect(taskWorldHostBindingMacMatches(OTHER_KEY, BINDING, SUBJECT, mac)).toBe(false)
    expect(taskWorldHostBindingMacMatches(KEY, BINDING, SUBJECT, "hmac-sha256:00")).toBe(false)
    expect(() => taskWorldHostBindingMac(new Uint8Array(16), BINDING, SUBJECT)).toThrow(
      "TASK_WORLD_HOST_KEY_INVALID",
    )
  })

  it("seals two cross-referenced records that hold no key material", () => {
    const [first, second] = createTaskWorldHostAuthorizationRecords(KEY, BINDING, SUBJECT, AT)
    expect(first.cross_key_digest).toBe(second.key_digest)
    expect(second.cross_key_digest).toBe(first.key_digest)
    expect(JSON.stringify([first, second])).not.toContain(Buffer.from(KEY).toString("hex"))
    expect(() =>
      verifyTaskWorldHostAuthorization({ ...first, docker_engine_id: "engine-b" }),
    ).toThrow("TASK_WORLD_HOST_AUTHORIZATION_DIGEST_INVALID")
    const { content_digest: _digest, ...payload } = first
    expect(() =>
      sealTaskWorldHostAuthorization({ ...payload, cross_key_digest: first.key_digest }),
    ).toThrow("TASK_WORLD_HOST_AUTHORIZATION_KEY_INVALID")
  })

  it("acquires only when this caller created both records", () => {
    const [first, second] = createTaskWorldHostAuthorizationRecords(KEY, BINDING, SUBJECT, AT)
    const digests = [first.content_digest, second.content_digest]
    expect(judge([ABSENT, ABSENT])).toEqual({ state: "not_consumed" })
    expect(judge([present(first, true), present(second, true)])).toEqual({
      state: "acquired",
      record_digests: digests,
    })
    expect(judge([present(first, true), present(second, false)])).toEqual({
      state: "already_consumed",
    })
  })

  it("refuses every partial, damaged, foreign or mismatched state as unknown", () => {
    const [first, second] = createTaskWorldHostAuthorizationRecords(KEY, BINDING, SUBJECT, AT)
    const unknown = (cause: string) => ({ state: "authorization_state_unknown", cause })
    expect(judge([present(first, true), ABSENT])).toEqual(unknown("record_partial"))
    expect(judge([ABSENT, present(second)])).toEqual(unknown("record_partial"))
    expect(judge([{ state: "unreadable" }, present(second)])).toEqual(unknown("record_invalid"))
    expect(judge([present(first), { state: "residue", location: "records/ab/cd" }])).toEqual({
      ...unknown("publication_residue"),
      location: "records/ab/cd",
    })
    // A publication still in flight beside a record is not judged, and never as residue.
    expect(judge([{ state: "unsettled", location: "records/ab/cd" }, present(second)])).toEqual({
      ...unknown("publication_unsettled"),
      location: "records/ab/cd",
    })
    expect(judge([present({ schema: "other" }), ABSENT])).toEqual(unknown("record_invalid"))
    // A valid record planted at the other key's path.
    expect(judge([present(second), present(first)])).toEqual(unknown("record_invalid"))
    // Records made under another host key: copied from another account or host.
    const copied = createTaskWorldHostAuthorizationRecords(OTHER_KEY, BINDING, SUBJECT, AT)
    expect(judge([present(copied[0]), present(copied[1])])).toEqual(unknown("record_invalid"))
    // The same subject observed under another UID, host or daemon.
    for (const observed of [
      { ...BINDING, operator_uid: 0 },
      { ...BINDING, host_identity: "renamed" },
      { ...BINDING, docker_engine_id: "engine-b" },
    ])
      expect(judge([present(first), present(second)], { observed })).toEqual(
        unknown("host_binding_mismatch"),
      )
    // Another grant holding this policy attempt's key.
    const foreign = createTaskWorldHostAuthorizationRecords(
      KEY,
      BINDING,
      {
        ...SUBJECT,
        authorization_id: `grant-${"b".repeat(32)}`,
        grant_digest: `sha256:${"4".repeat(64)}`,
      },
      AT,
    )
    const policyKey = taskWorldHostAuthorizationKeys(SUBJECT).findIndex(
      ({ key_kind }) => key_kind === "policy_attempt",
    )
    const foreignPolicyRecord = foreign.find(({ key_kind }) => key_kind === "policy_attempt")
    const slots: [TaskWorldHostAuthorizationSlot, TaskWorldHostAuthorizationSlot] = [ABSENT, ABSENT]
    slots[policyKey] = present(foreignPolicyRecord)
    expect(judge(slots)).toEqual(unknown("record_conflict"))
    // Halves from two different acquisitions of the same grant.
    const later = createTaskWorldHostAuthorizationRecords(
      KEY,
      BINDING,
      SUBJECT,
      new Date("2026-11-18T00:00:01.000Z"),
    )
    expect(judge([present(first), present(later[1])])).toEqual(unknown("record_conflict"))
  })
})
