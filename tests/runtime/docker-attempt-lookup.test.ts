import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { runWorldProbeCli } from "../../src/cli/world-probe.js"
import { ProjectError, storageFailureMayClear } from "../../src/project/errors.js"
import {
  createDockerAttemptStore,
  dockerAttemptLookupChanged,
  hasDockerAttemptState,
  openDockerAttemptReader,
} from "../../src/runtime/docker-store.js"
import { type FolderMove, moveFolderDuring } from "./move-folder-fixture.js"

const ATTEMPT = "moved-attempt"
let base: string
let root: string
let attempt: string
let move: FolderMove | undefined

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "goppi-docker-lookup-move-")))
  root = join(base, "project")
  attempt = join(root, ".goppi/docker-attempts", ATTEMPT)
  await mkdir(root, { mode: 0o700 })
  const store = await createDockerAttemptStore(root)
  await store.reserve({
    attempt_id: ATTEMPT,
    request_digest: `sha256:${"a".repeat(64)}`,
    image_repo_digest: `node@sha256:${"b".repeat(64)}`,
    image_id: `sha256:${"c".repeat(64)}`,
    platform: "linux",
    architecture: "amd64",
    container_name: "goppi-moved-attempt",
    project_scope_id: store.projectScopeId,
  })
})

afterEach(async () => {
  move?.restore()
  move = undefined
  await rm(base, { recursive: true, force: true })
})

/** Every lookup that can say "no such attempt", as whether it found the attempt. */
const LOOKUPS: Readonly<Record<string, (id: string) => Promise<boolean>>> = {
  hasDockerAttemptState: (id) => hasDockerAttemptState(root, id),
  inspect: async (id) => (await (await openDockerAttemptReader(root)).inspect(id)) !== null,
  inspectEvidence: async (id) =>
    (await (await openDockerAttemptReader(root)).inspectEvidence(id)).kind === "present",
  // The stored attempt is a v1 journal, which these two readers refuse once they have found it.
  inspectTaskWorldPiLive: async (id) =>
    found(async () => (await openDockerAttemptReader(root)).inspectTaskWorldPiLive(id)),
  inspectPiLiveEvidence: async (id) =>
    found(async () => {
      const read = await (await openDockerAttemptReader(root)).inspectPiLiveEvidence(id)
      return read.kind === "absent" ? null : read
    }),
  readReservationEnvelope: async (id) =>
    (await (await createDockerAttemptStore(root)).readReservationEnvelope(id)) !== null,
}

function lookUp(name: string, id: string): Promise<boolean> {
  const lookup = LOOKUPS[name]
  if (lookup === undefined) throw new Error(`no lookup ${name}`)
  return lookup(id)
}

/** The file operation that decides "no such attempt", and how many follow before the answer. */
const DECIDING_STEP = (name: string) => ({
  when: ({ path, stack }: Readonly<{ path: unknown; stack: () => string }>) =>
    path === attempt && (name === "hasDockerAttemptState" || stack().includes("readOptionalText")),
  span: name === "hasDockerAttemptState" ? 1 : 3,
})

async function found(read: () => Promise<unknown>): Promise<boolean> {
  try {
    return (await read()) !== null
  } catch (cause) {
    if (cause instanceof TypeError && cause.message === "DOCKER_RESERVATION_PROFILE_MISMATCH")
      return true
    throw cause
  }
}

describe("a Docker attempt whose folder moves away and back during the lookup", () => {
  const folders = [
    ["the attempt", `.goppi/docker-attempts/${ATTEMPT}`],
    ["the attempt namespace", ".goppi/docker-attempts"],
    ["the private folder", ".goppi"],
    ["the project", "."],
  ] as const
  it.each(
    Object.keys(LOOKUPS).flatMap((name) => folders.map(([what, path]) => ({ name, what, path }))),
  )("$name asks for a new lookup when $what was away for a moment", async ({ name, path }) => {
    expect(await lookUp(name, ATTEMPT)).toBe(true)
    // Away from the step that decides "no such record" until just after it.
    move = moveFolderDuring({ folder: join(root, path), ...DECIDING_STEP(name) })
    const outcome = await lookUp(name, ATTEMPT).catch((cause: unknown) => cause)
    expect([move.moved(), move.inPlace()]).toEqual([true, true])
    move.restore()
    expect(outcome).toMatchObject({ code: "LOOKUP_PATH_CHANGED" })
    expect([storageFailureMayClear(outcome), dockerAttemptLookupChanged(outcome)]).toEqual([
      true,
      true,
    ])
    expect(await lookUp(name, ATTEMPT)).toBe(true)
  })

  it.each(Object.keys(LOOKUPS))("%s still says none for an attempt that is gone", async (name) => {
    expect(await lookUp(name, "never-made")).toBe(false)
    move = moveFolderDuring({
      folder: attempt,
      when: ({ path }) => path === attempt,
      span: Number.POSITIVE_INFINITY,
    })
    expect(await lookUp(name, ATTEMPT)).toBe(false)
    expect([move.moved(), move.inPlace()]).toEqual([true, false])
  })

  it("tells a folder that moved from a project path that is wrong", async () => {
    move = moveFolderDuring({
      folder: join(root, ".goppi"),
      when: DECIDING_STEP("inspect").when,
      span: Number.POSITIVE_INFINITY,
    })
    // The namespace was observed, then lost: no record is reported absent.
    const lost = await lookUp("inspect", ATTEMPT).catch((cause: unknown) => cause)
    move.restore()
    const wrong = await hasDockerAttemptState(join(base, "no-project"), ATTEMPT).catch(
      (cause: unknown) => cause,
    )
    expect(wrong).toBeInstanceOf(ProjectError)
    expect([lost, wrong].map(dockerAttemptLookupChanged)).toEqual([true, false])
  })

  it("tells the user to run the same command again, not to start a new attempt", async () => {
    const show = async (action: "show-attempt" | "show-observation" | "show-check", flag = "") => {
      const text: string[] = []
      move = moveFolderDuring({
        folder: attempt,
        span: 4,
        when: ({ path, stack }) =>
          path === attempt &&
          stack().includes(
            action === "show-observation"
              ? "readTaskWorldObservation"
              : "inspectTaskWorldDockerFixtureAttempt",
          ),
      })
      const code = await runWorldProbeCli(
        action,
        ["--project", root, "--attempt", ATTEMPT, ...(flag === "" ? [] : [flag])],
        { cwd: base, stdout: (part) => text.push(part), stderr: (part) => text.push(part) },
      )
      expect([code, move.moved(), move.inPlace()]).toEqual([3, true, true])
      move.restore()
      return text.join("")
    }
    const human = `The folder of Docker attempt ${ATTEMPT} changed while Goppi was looking for it. Run the same command again.\n`
    expect(await show("show-attempt", "--human")).toBe(human)
    expect(await show("show-check", "--human")).toBe(human)
    // Its content does not matter: the read must not answer that there is no observation.
    await writeFile(join(attempt, "60-task-world-observation.json"), "{}", { mode: 0o600 })
    expect(await show("show-observation", "--human")).toBe(human)
    await rm(join(attempt, "60-task-world-observation.json"))
    const { error } = JSON.parse(await show("show-attempt"))
    expect(error).toEqual({
      code: "world_attempt_changed",
      attempt_id: ATTEMPT,
      remediation:
        "A folder changed while Goppi was looking for this attempt. Run the same command again.",
    })
    expect(JSON.parse(await show("show-check", "--json-envelope"))).toMatchObject({
      status: "unavailable",
      error: { code: "WORLD_CHECK_INCOMPLETE", retryable: "after_wait" },
      next_actions: [{ action: "get_world_check" }, { action: "preserve_evidence" }],
    })
  })
})
