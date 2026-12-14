import { afterEach, describe, expect, it } from "vitest"

import { openDockerAttemptReader } from "../../src/runtime/docker-store.js"
import {
  cleanupPiFlowFixtures,
  confirm,
  podFixture,
  startsOf,
} from "./task-world-pi-flow-fixture.js"

// The v5 contract requires a host owner of at least 1 and POSIX ownership checks.
const describeFlow =
  process.platform === "win32" || process.getuid?.() === 0 || process.getgid?.() === 0
    ? describe.skip
    : describe

afterEach(async () => {
  await cleanupPiFlowFixtures()
})

const ROOTLESS = ["name=seccomp,profile=builtin", "name=rootless", "name=cgroupns"]
const userOf = (argv: readonly string[]) => argv[argv.indexOf("--user") + 1]

describeFlow("v5 Pi pod on a rootless daemon (fake Docker CLI, no daemon)", () => {
  it("runs the candidate as container 0:0 and records that user in its mount check", async () => {
    const pod = await podFixture(
      {
        collector: "ok",
        candidateStdout: '{"type":"agent_settled"}\n',
        candidateWrite: { path: "src/state.js", content: "export const state = 'fixed'\n" },
        daemonSecurityOptions: ROOTLESS,
      },
      { userNamespace: "rootless" },
    )
    const result = await pod.executor().executeTaskWorldPi(pod.request, confirm)
    expect(result).toMatchObject({ kind: "observed", cleanup: "removed" })
    const creates = (await pod.fake.calls()).filter((call) => call.argv[0] === "create")
    const candidate = creates.find((call) => call.argv.includes("dev.goppi.role=candidate"))
    expect(candidate).toBeDefined()
    expect(userOf(candidate?.argv ?? [])).toBe("0:0")
    // The gateway and collector stay container root, as on a rootful daemon.
    for (const call of creates.filter((entry) => entry !== candidate))
      expect(userOf(call.argv)).toBe("0:0")
    expect(startsOf(await pod.fake.calls()).map((start) => start.kind)).toEqual([
      "gateway",
      "candidate",
      "collector",
    ])
    const journal = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    expect(journal?.mountCheck).toMatchObject({ user: "0:0" })
  }, 30_000)

  it("refuses container root on a rootful daemon before any container or journal", async () => {
    const pod = await podFixture({ collector: "ok" }, { userNamespace: "rootless" })
    const result = await pod.executor().executeTaskWorldPi(pod.request, confirm)
    expect(result).toMatchObject({ kind: "unavailable", code: "MOUNT_POLICY_MISMATCH" })
    const calls = await pod.fake.calls()
    expect(calls.some((call) => call.argv[0] === "create" || call.argv[0] === "volume")).toBe(false)
    expect(await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)).toBeNull()
  }, 30_000)

  it("keeps a rootful request's candidate on the host user's own IDs", async () => {
    const pod = await podFixture({
      collector: "ok",
      candidateStdout: '{"type":"agent_settled"}\n',
      candidateWrite: { path: "src/state.js", content: "export const state = 'fixed'\n" },
    })
    expect("user_namespace" in pod.request).toBe(false)
    const result = await pod.executor().executeTaskWorldPi(pod.request, confirm)
    expect(result).toMatchObject({ kind: "observed" })
    const candidate = (await pod.fake.calls()).find(
      (call) => call.argv[0] === "create" && call.argv.includes("dev.goppi.role=candidate"),
    )
    expect(userOf(candidate?.argv ?? [])).toBe(`${process.getuid?.()}:${process.getgid?.()}`)
  }, 30_000)
})
