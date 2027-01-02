import { chmod, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

const factory = vi.hoisted(() => ({ create: vi.fn() }))
const ownerOpenFault = vi.hoisted(() => ({ target: "", armed: false }))
const ownerResolverFault = vi.hoisted(() => ({ target: "", armed: false }))
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    lstat: (async (...args: Parameters<typeof actual.lstat>) => {
      const result = await actual.lstat(...args)
      if (ownerResolverFault.armed && String(args[0]) === ownerResolverFault.target) {
        ownerResolverFault.armed = false
        await actual.rm(ownerResolverFault.target, { recursive: true })
      }
      return result
    }) as typeof actual.lstat,
    opendir: async (...args: Parameters<typeof actual.opendir>) => {
      if (!ownerOpenFault.armed || String(args[0]) !== ownerOpenFault.target)
        return actual.opendir(...args)
      ownerOpenFault.armed = false
      await actual.rm(ownerOpenFault.target, { recursive: true, force: true })
      const cause = new Error("owner directory disappeared") as NodeJS.ErrnoException
      cause.code = "ENOENT"
      throw cause
    },
  }
})
vi.mock("../../../src/runtime/docker-executor.js", () => ({
  createLocalDockerExecutor: factory.create,
}))

import * as armRequests from "../../../src/application/live-execution/arm-requests.js"
import { storeLocalReference } from "../../../src/application/live-execution/references.js"
import * as ownerStore from "../../../src/application/local-aa/owner-store.js"
import {
  finalizeLocalAaPairCommit,
  runLocalAaPair,
} from "../../../src/application/local-aa/service.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { writeImmutableProjectText } from "../../../src/project/immutable-artifacts.js"
import {
  AA_PRIVATE_CANARY,
  createAaFakeExecutor,
  createAaServiceFixture,
} from "./service-fixtures.js"

const roots: string[] = []
afterEach(async () => {
  ownerOpenFault.target = ""
  ownerOpenFault.armed = false
  ownerResolverFault.target = ""
  ownerResolverFault.armed = false
  vi.restoreAllMocks()
  factory.create.mockReset()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function setup() {
  const fixture = await createAaServiceFixture()
  roots.push(fixture.root)
  const fake = createAaFakeExecutor()
  factory.create.mockReturnValue(fake.executor)
  return { ...fixture, fake }
}

describe("standalone A/A pair lifecycle", () => {
  it("requires both statements for a new or interrupted Docker A/A pair", async () => {
    const { root, plan } = await setup()
    const input = { projectRoot: root, plan, alias: "gate" }
    const denied = { code: "VERSION_ONLY_FOR_THE_GATE" }
    await expect(runLocalAaPair(input)).rejects.toMatchObject(denied)
    const first = await runLocalAaPair({ ...input, forSelfImprovementGate: true })
    await rm(join(root, first.artifacts.completion))
    await rm(join(root, first.artifacts.result))
    factory.create.mockClear()
    await expect(runLocalAaPair(input)).rejects.toMatchObject(denied)
    await rm(join(root, ".goppi/aa-pairs/gate/plan.gate.json"))
    await expect(runLocalAaPair({ ...input, forSelfImprovementGate: true })).rejects.toMatchObject(
      denied,
    )
    expect(factory.create).not.toHaveBeenCalled()
  })
  it.each(["opendir", "lstat"] as const)(
    "refuses a lost owner journal before dispatch or result publication (%s)",
    async (point) => {
      const { root, plan } = await setup()
      const first = await runLocalAaPair({
        forSelfImprovementGate: true,
        projectRoot: root,
        plan,
        alias: "owner-loss",
      })
      await rm(join(root, first.artifacts.result))
      await rm(join(root, first.artifacts.completion))
      await rm(join(root, ".goppi/aa-pairs/owner-loss/observations"), { recursive: true })
      await rm(join(root, ".goppi/aa-pairs/owner-loss/outcomes"), { recursive: true })
      factory.create.mockClear()
      const owners = join(await realpath(root), ".goppi/aa-pairs/owner-loss/owners")
      if (point === "opendir") {
        ownerOpenFault.target = owners
        ownerOpenFault.armed = true
      } else {
        ownerResolverFault.target = owners
        ownerResolverFault.armed = true
      }

      await expect(
        runLocalAaPair({
          forSelfImprovementGate: true,
          projectRoot: root,
          plan,
          alias: "owner-loss",
        }),
      ).rejects.toThrow("LOCAL_AA_HISTORY_INVALID")
      expect(point === "opendir" ? ownerOpenFault.armed : ownerResolverFault.armed).toBe(false)
      expect(factory.create).not.toHaveBeenCalled()
      await expect(stat(owners)).rejects.toMatchObject({ code: "ENOENT" })
      await expect(stat(join(root, first.artifacts.result))).rejects.toMatchObject({
        code: "ENOENT",
      })
      await expect(stat(join(root, first.artifacts.completion))).rejects.toMatchObject({
        code: "ENOENT",
      })
    },
  )

  it("rejects overlong approved case IDs before any A/A or integrity write", async () => {
    const { root, plan } = await createAaServiceFixture({ longCaseId: true })
    roots.push(root)
    const before = await snapshotFiles(root, ".goppi")
    await expect(
      runLocalAaPair({ forSelfImprovementGate: true, projectRoot: root, plan, alias: "long" }),
    ).rejects.toThrow("LOCAL_AA_INPUT_INVALID")
    expect(await snapshotFiles(root, ".goppi")).toEqual(before)
    expect(factory.create).not.toHaveBeenCalled()
  })

  it("refuses even authenticated new history injected between validation and ownership", async () => {
    const { root, plan } = await setup()
    const completed = await runLocalAaPair({
      forSelfImprovementGate: true,
      projectRoot: root,
      plan,
      alias: "between",
    })
    const result = JSON.parse(await readFile(join(root, completed.artifacts.result), "utf8"))
    const observationPath = `.goppi/aa-pairs/between/observations/${result.process_observation_references[0].attempt_id}.json`
    const observation = await readFile(join(root, observationPath), "utf8")
    await rm(join(root, completed.artifacts.result))
    await rm(join(root, completed.artifacts.completion))
    await rm(join(root, ".goppi/aa-pairs/between/observations"), { recursive: true })
    await rm(join(root, ".goppi/aa-pairs/between/outcomes"), { recursive: true })
    const original = ownerStore.acquireLocalAaOwner
    vi.spyOn(ownerStore, "acquireLocalAaOwner").mockImplementation(async (input) => {
      const lease = await original(input)
      await writeImmutableProjectText(root, observationPath, observation)
      return lease
    })
    factory.create.mockClear()
    await expect(
      runLocalAaPair({ forSelfImprovementGate: true, projectRoot: root, plan, alias: "between" }),
    ).rejects.toThrow("LOCAL_AA_HISTORY_INVALID")
    expect(factory.create).not.toHaveBeenCalled()
    await expect(stat(join(root, completed.artifacts.result))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("rejects scalar cases before creating keys, enrollment or an executor", async () => {
    const { root, plan } = await createAaServiceFixture({ scalar: true })
    roots.push(root)
    await expect(
      runLocalAaPair({ forSelfImprovementGate: true, projectRoot: root, plan, alias: "scalar" }),
    ).rejects.toThrow("LOCAL_AA_INPUT_INVALID")
    expect(factory.create).not.toHaveBeenCalled()
    await expect(stat(join(root, ".goppi/local-integrity"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    await expect(stat(join(root, ".goppi/aa-pairs"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("uses the original authoring identity without re-resolving a deleted alias", async () => {
    const { root, plan } = await setup()
    await storeLocalReference(root, "draft", "approved", plan.approved_draft)
    const authored = { ...plan, approved_draft: "approved" }
    const first = await runLocalAaPair({
      forSelfImprovementGate: true,
      projectRoot: root,
      plan: authored,
      alias: "reference",
    })
    await rm(join(root, ".goppi/local-references/draft/approved.json"))
    factory.create.mockClear()
    expect(
      await runLocalAaPair({
        forSelfImprovementGate: true,
        projectRoot: root,
        plan: authored,
        alias: "reference",
      }),
    ).toEqual(first)
    await expect(
      runLocalAaPair({ forSelfImprovementGate: true, projectRoot: root, plan, alias: "reference" }),
    ).rejects.toThrow("LOCAL_AA_IDENTITY_CONFLICT")
    expect(factory.create).not.toHaveBeenCalled()
  })

  it("runs identical harness bindings, persists private-safe evidence, and replays frozen state", async () => {
    const { root, plan, fake } = await setup()
    const first = await runLocalAaPair({
      forSelfImprovementGate: true,
      projectRoot: root,
      plan,
      alias: "one",
    })
    expect(first).toMatchObject({
      status: "complete",
      planned_pairs: 2,
      complete_pairs: 2,
      missing_pairs: 0,
      paired_counts: { fail_fail: 0, fail_pass: 0, pass_fail: 0, pass_pass: 2 },
      target_improvement: { read: "fail" },
      execution_assurance: {
        same_harness_bytes: true,
        process_separation: "observed",
        statistical_independence: "not_established",
        empirical_aa_calibration: false,
        confirmation_authorized: false,
        merge_authorized: false,
        revert_authorized: false,
      },
    })
    expect(fake.requests).toHaveLength(8)
    const runners = fake.requests.filter(
      (request) => request.schema === "goppi.docker_process_request.v2",
    )
    expect(
      new Set(
        runners.map((request) =>
          request.schema === "goppi.docker_process_request.v2"
            ? canonicalJson(request.harness_snapshot)
            : "",
        ),
      ),
    ).toHaveProperty("size", 1)
    expect(new Set(fake.requests.map((request) => request.attempt_id)).size).toBe(8)
    const priorFiles = await snapshotFiles(root, ".goppi/aa-pairs/one")
    expect([...priorFiles.values()].join("")).not.toContain(AA_PRIVATE_CANARY)
    await rm(join(root, ".goppi/config.json"))
    await rm(join(root, ".goppi/evalset/approved"), { recursive: true })
    await rm(join(root, ".goppi/evalset/private"), { recursive: true })
    await writeFile(join(root, "harness/tools/task-runner.mjs"), "changed working harness\n")
    factory.create.mockClear()
    const replay = await runLocalAaPair({
      forSelfImprovementGate: true,
      projectRoot: root,
      plan,
      alias: "one",
      dockerExecutable: "/not-installed",
    })
    expect(canonicalJson(replay)).toBe(canonicalJson(first))
    expect(factory.create).not.toHaveBeenCalled()
    expect(await snapshotFiles(root, ".goppi/aa-pairs/one")).toEqual(priorFiles)
  })

  it("rejects changed authoring and damaged committed references without execution", async () => {
    const { root, plan } = await setup()
    await runLocalAaPair({ forSelfImprovementGate: true, projectRoot: root, plan, alias: "two" })
    factory.create.mockClear()
    await expect(
      runLocalAaPair({
        forSelfImprovementGate: true,
        projectRoot: root,
        plan: { ...plan, plan_id: "changed" },
        alias: "two",
      }),
    ).rejects.toThrow("LOCAL_AA_IDENTITY_CONFLICT")
    const observations = join(root, ".goppi/aa-pairs/two/observations")
    const name = (await readdir(observations))[0]
    if (!name) throw new Error("expected observation")
    await rm(join(observations, name))
    await expect(
      runLocalAaPair({ forSelfImprovementGate: true, projectRoot: root, plan, alias: "two" }),
    ).rejects.toThrow()
    expect(factory.create).not.toHaveBeenCalled()
  })

  it("refuses a damaged frozen snapshot rather than using current harness bytes", async () => {
    const { root, plan } = await setup()
    const result = await runLocalAaPair({
      forSelfImprovementGate: true,
      projectRoot: root,
      plan,
      alias: "snapshot",
    })
    const enrollment = JSON.parse(await readFile(join(root, result.artifacts.enrollment), "utf8"))
    const target = join(
      root,
      enrollment.harness.snapshot_bind.source_leaf_relative,
      "tools/task-runner.mjs",
    )
    await chmod(target, 0o644)
    await writeFile(target, "export function runTask(){return 'tampered'}\n")
    await chmod(target, 0o444)
    factory.create.mockClear()
    await expect(
      runLocalAaPair({ forSelfImprovementGate: true, projectRoot: root, plan, alias: "snapshot" }),
    ).rejects.toThrow()
    expect(factory.create).not.toHaveBeenCalled()
  })

  it("refuses a deleted committed result and supports only explicit valid partial finalization", async () => {
    const { root, plan } = await setup()
    const first = await runLocalAaPair({
      forSelfImprovementGate: true,
      projectRoot: root,
      plan,
      alias: "three",
    })
    const resultPath = join(root, first.artifacts.result)
    const bytes = await readFile(resultPath)
    await rm(resultPath)
    factory.create.mockClear()
    await expect(
      runLocalAaPair({ forSelfImprovementGate: true, projectRoot: root, plan, alias: "three" }),
    ).rejects.toThrow("LOCAL_AA_COMMITTED_RESULT_INVALID")
    await writeFile(resultPath, bytes, { mode: 0o600 })
    await rm(join(root, first.artifacts.completion))
    await expect(
      runLocalAaPair({ forSelfImprovementGate: true, projectRoot: root, plan, alias: "three" }),
    ).rejects.toThrow("LOCAL_AA_FINALIZATION_INCOMPLETE")
    expect(await finalizeLocalAaPairCommit({ projectRoot: root, alias: "three" })).toEqual(first)
    expect(factory.create).not.toHaveBeenCalled()
  })

  it("keeps the planned denominator when the budget stops one arm", async () => {
    const { root, plan, fake } = await setup()
    const result = await runLocalAaPair({
      forSelfImprovementGate: true,
      projectRoot: root,
      alias: "budget",
      plan: { ...plan, rollout_budget: { max_runner_attempts: 1, max_cost_usd: 0 } },
    })
    expect(result).toMatchObject({
      status: "partial",
      terminal_reason: "budget",
      planned_pairs: 2,
      complete_pairs: 0,
      missing_pairs: 2,
      target_improvement: { read: "not_measured" },
      execution_assurance: { process_separation: "not_fully_observed" },
    })
    expect(fake.requests).toHaveLength(1)
  })

  it("preserves a runner prefix after cancellation and executes only the unstarted suffix", async () => {
    const { root, plan } = await setup()
    const abort = new AbortController()
    let seen = 0
    const fake = createAaFakeExecutor({
      beforeExecute: (request) => {
        if (request.operation === "conformance" && ++seen === 2) {
          abort.abort()
          throw new Error("fixture crash")
        }
      },
    })
    factory.create.mockReturnValue(fake.executor)
    await expect(
      runLocalAaPair({
        forSelfImprovementGate: true,
        projectRoot: root,
        plan,
        alias: "prefix",
        signal: abort.signal,
      }),
    ).rejects.toThrow()
    expect(fake.requests).toHaveLength(1)
    const firstAttempt = fake.requests[0]?.attempt_id
    const resumed = await runLocalAaPair({
      forSelfImprovementGate: true,
      projectRoot: root,
      plan,
      alias: "prefix",
    })
    expect(resumed).toMatchObject({
      status: "partial",
      complete_pairs: 1,
      missing_pairs: 1,
      target_improvement: { read: "not_measured" },
    })
    expect(fake.requests.filter((request) => request.attempt_id === firstAttempt)).toHaveLength(1)
    expect(fake.requests.filter((request) => request.operation === "conformance")).toHaveLength(4)
    expect(fake.requests.filter((request) => request.operation === "verifier")).toHaveLength(3)
  })

  it("refuses to resume a pair whose runner program changed, before any new attempt", async () => {
    const { root, plan } = await setup()
    const abort = new AbortController()
    let seen = 0
    const fake = createAaFakeExecutor({
      beforeExecute: (request) => {
        if (request.operation === "conformance" && ++seen === 2) {
          abort.abort()
          throw new Error("fixture crash")
        }
      },
    })
    factory.create.mockReturnValue(fake.executor)
    await expect(
      runLocalAaPair({
        forSelfImprovementGate: true,
        projectRoot: root,
        plan,
        alias: "program",
        signal: abort.signal,
      }),
    ).rejects.toThrow()
    expect(fake.requests).toHaveLength(1)
    // As another goppi's fixed runner program would start the remaining cases.
    const argv = vi
      .spyOn(armRequests, "conformanceRunnerArgv")
      .mockReturnValue(["--input-type=module", "-e", "another runner program"])
    const owner = vi.spyOn(ownerStore, "acquireLocalAaOwner")
    try {
      await expect(
        runLocalAaPair({ forSelfImprovementGate: true, projectRoot: root, plan, alias: "program" }),
      ).rejects.toThrow(expect.objectContaining({ code: "LOCAL_AA_RUNNER_PROGRAM_CHANGED" }))
      // Refused before the pair's owner is taken.
      expect(owner).not.toHaveBeenCalled()
    } finally {
      argv.mockRestore()
      owner.mockRestore()
    }
    expect(fake.requests).toHaveLength(1)
    // The program that began the pair still finishes it.
    await expect(
      runLocalAaPair({ forSelfImprovementGate: true, projectRoot: root, plan, alias: "program" }),
    ).resolves.toMatchObject({ status: "partial", complete_pairs: 1 })
  })

  it("finishes a pair whose every unit ran even when the runner program changed", async () => {
    const { root, plan } = await setup()
    const abort = new AbortController()
    let verifiers = 0
    const fake = createAaFakeExecutor({
      beforeExecute: (request) => {
        // The last unit's verifier runs, then cancellation stops the pair before its result.
        if (request.operation === "verifier" && ++verifiers === 4) abort.abort()
      },
    })
    factory.create.mockReturnValue(fake.executor)
    await expect(
      runLocalAaPair({
        forSelfImprovementGate: true,
        projectRoot: root,
        plan,
        alias: "finished",
        signal: abort.signal,
      }),
    ).rejects.toThrow()
    const requests = fake.requests.length
    const argv = vi
      .spyOn(armRequests, "conformanceRunnerArgv")
      .mockReturnValue(["--input-type=module", "-e", "another runner program"])
    try {
      // No runner would start, so nothing would mix: the pair is finished from its record.
      await expect(
        runLocalAaPair({
          forSelfImprovementGate: true,
          projectRoot: root,
          plan,
          alias: "finished",
        }),
      ).resolves.toMatchObject({ planned_pairs: 2 })
    } finally {
      argv.mockRestore()
    }
    expect(fake.requests).toHaveLength(requests)
  })

  it("retains durable parsed outcomes when verifier-phase recovery skips the arm", async () => {
    const { root, plan } = await setup()
    let verifierCalls = 0
    let crash = true
    const fake = createAaFakeExecutor({
      beforeExecute: (request) => {
        if (request.operation === "verifier" && ++verifierCalls === 2 && crash)
          throw new Error("after first parsed outcome")
      },
    })
    factory.create.mockReturnValue(fake.executor)
    await expect(
      runLocalAaPair({ forSelfImprovementGate: true, projectRoot: root, plan, alias: "parsed" }),
    ).rejects.toThrow()
    const directory = join(root, ".goppi/aa-pairs/parsed/outcomes")
    const before = await snapshotFiles(root, ".goppi/aa-pairs/parsed/outcomes")
    expect(await readdir(directory)).toHaveLength(1)
    for (const content of before.values()) {
      expect(JSON.parse(content)).not.toHaveProperty("answer")
    }
    crash = false
    const result = await runLocalAaPair({
      forSelfImprovementGate: true,
      projectRoot: root,
      plan,
      alias: "parsed",
    })
    expect(result).toMatchObject({ status: "partial", complete_pairs: 1, missing_pairs: 1 })
    const after = await snapshotFiles(root, ".goppi/aa-pairs/parsed/outcomes")
    for (const [path, content] of before) expect(after.get(path)).toBe(content)
    expect(new Set(fake.requests.map((request) => request.attempt_id)).size).toBe(
      fake.requests.length,
    )
  })

  /**
   * The paired run hands a verifier's answer refusal to the store as the verifier wrote it, and
   * the projector routes it by the same rule, so the result reads the unit as the agent's
   * failure. A verifier-side failure is not stored and stays `verifier_infra`. A replay derives
   * the same projection from the stored facts.
   */
  it("scores a verifier's answer refusal against the agent from the stored refusal", async () => {
    const { root, plan } = await setup()
    const refused = new Map<string, string>()
    const fake = createAaFakeExecutor({
      verifierOutcome: (caseId, arm) => {
        if (arm !== "candidate") return undefined
        if (refused.size === 0) refused.set(caseId, "answer_path_not_allowed")
        if (refused.get(caseId) === "answer_path_not_allowed")
          return { kind: "indeterminate", reason: "answer_path_not_allowed" }
        return { kind: "indeterminate", reason: "companion_test_indeterminate" }
      },
    })
    factory.create.mockReturnValue(fake.executor)

    const summary = await runLocalAaPair({
      forSelfImprovementGate: true,
      projectRoot: root,
      plan,
      alias: "refusal",
    })

    expect(summary).toMatchObject({
      status: "partial",
      planned_pairs: 2,
      complete_pairs: 1,
      missing_pairs: 1,
      paired_counts: { fail_fail: 0, fail_pass: 0, pass_fail: 1, pass_pass: 0 },
    })
    const result = JSON.parse(
      await readFile(join(root, ".goppi/aa-pairs/refusal/result.json"), "utf8"),
    )
    const [refusedCase] = [...refused.keys()]
    const unit = result.projection.cases.find(
      (entry: { case_id: string }) => entry.case_id === refusedCase,
    )
    expect(unit.candidate.disposition).toMatchObject({
      kind: "endpoint_failure",
      reason: "agent_answer",
      detail: "answer_path_not_allowed",
    })
    expect(unit.candidate.parsed_outcome_digest).toMatch(/^sha256:/u)
    const other = result.projection.cases.find(
      (entry: { case_id: string }) => entry.case_id !== refusedCase,
    )
    expect(other.candidate.disposition).toMatchObject({ kind: "missing", reason: "verifier_infra" })
    expect(other.candidate).not.toHaveProperty("parsed_outcome_digest")
    expect(result.projection.endpoint_failures).toEqual({
      total: 1,
      baseline: 0,
      candidate: 1,
      by_reason: { agent_timeout: 0, agent_budget: 0, agent_answer: 1 },
    })
    expect(result.limitations).toContain("runner_endpoint_failure")
    // The two baseline verdicts and the one refusal are stored; the verifier-side failure is not.
    expect(await readdir(join(root, ".goppi/aa-pairs/refusal/outcomes"))).toHaveLength(3)

    const replay = await runLocalAaPair({
      forSelfImprovementGate: true,
      projectRoot: root,
      plan,
      alias: "refusal",
      dockerExecutable: "/not-installed",
    })
    expect(canonicalJson(replay)).toBe(canonicalJson(summary))
  })

  it("refuses a concurrent controller without allowing it to publish a partial result", async () => {
    const { root, plan } = await setup()
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered: () => void = () => undefined
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    let first = true
    const fake = createAaFakeExecutor({
      beforeExecute: async () => {
        if (first) {
          first = false
          entered()
          await gate
        }
      },
    })
    factory.create.mockReturnValue(fake.executor)
    const winner = runLocalAaPair({
      forSelfImprovementGate: true,
      projectRoot: root,
      plan,
      alias: "race",
    })
    await Promise.race([
      started,
      winner.then(() => {
        throw new Error("completed before fixture gate")
      }),
    ])
    try {
      await expect(
        runLocalAaPair({ forSelfImprovementGate: true, projectRoot: root, plan, alias: "race" }),
      ).rejects.toThrow("LOCAL_AA_BUSY")
      await expect(readFile(join(root, ".goppi/aa-pairs/race/result.json"))).rejects.toMatchObject({
        code: "ENOENT",
      })
    } finally {
      release()
    }
    expect((await winner).status).toBe("complete")
  })
})

async function snapshotFiles(root: string, relative: string): Promise<Map<string, string>> {
  const found = new Map<string, string>()
  const visit = async (path: string): Promise<void> => {
    for (const entry of await readdir(join(root, path), { withFileTypes: true })) {
      const name = `${path}/${entry.name}`
      if (entry.isDirectory()) await visit(name)
      else found.set(name, await readFile(join(root, name), "utf8"))
    }
  }
  await visit(relative)
  return found
}
