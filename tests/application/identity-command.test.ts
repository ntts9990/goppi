import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import type { ApplicationCommandRequest } from "../../src/application/command-contracts.js"
import { executeIdentityCommand } from "../../src/application/identity-command.js"
import { initializeProject } from "../../src/application/init.js"
import { createIdentityBearingObservationArchive } from "../../src/application/observations/identity-archive.js"
import { saveBaselineObservation } from "../../src/application/observations/store.js"
import { executeApplicationCommand } from "../../src/application/orchestration/command-service.js"
import {
  enrollProjectDataIdentity,
  readProjectDataIdentity,
} from "../../src/project/project-identity-store.js"
import {
  activateWorkspaceAuthority,
  readWorkspaceAuthority,
} from "../../src/project/workspace-authority-store.js"

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
async function root() {
  const path = await mkdtemp(join(tmpdir(), "goppi-identity-command-"))
  roots.push(path)
  return path
}
function request(cwd: string, action: string, trusted = true): ApplicationCommandRequest {
  return {
    schema: "goppi.command_request.v1",
    command: "config",
    args: ["identity", action],
    format: "json",
    host: { kind: "pi_extension", trusted, has_ui: true },
    system: { cwd, env: {}, node_version: process.versions.node, platform: process.platform },
  }
}

it("adopts only an explicitly selected archive into a fresh destination before init", async () => {
  const source = await root()
  const archiveRoot = await root()
  const destination = await root()
  const { identity } = await enrollProjectDataIdentity(source)
  const sourceAuthority = await activateWorkspaceAuthority(source)
  const digest = `sha256:${"a".repeat(64)}`
  const observation = await saveBaselineObservation(source, {
    identity: {
      case_id: "fixture",
      repeat_index: 0,
      attempt_id: "fixture-adopt",
      evalset_digest: digest,
      input_digest: digest,
      verifier_digest: digest,
    },
    retention_profile: "audit_private",
    answer: "fixture-answer",
    receipt: { synthetic: true },
    verifier_result: { passed: true },
  })
  const archive = await createIdentityBearingObservationArchive(source, archiveRoot, [
    observation.observation_id,
  ])
  const command = {
    ...request(destination, "adopt"),
    args: [
      "identity",
      "adopt",
      "--archive-root",
      archiveRoot,
      "--archive",
      archive.identity_archive_id,
    ],
  }
  expect(
    await executeApplicationCommand({ ...command, host: { ...command.host, trusted: false } }),
  ).toMatchObject({ code: "PROJECT_UNTRUSTED" })
  expect(await readdir(destination)).toEqual([])
  const adopted = await executeApplicationCommand(command)
  expect(adopted).toMatchObject({
    status: "success",
    data: {
      data_id: identity.data_id,
      imported_execution_authority: false,
      imported_grants_or_aliases: false,
      destination_reauthentication: "not_performed",
    },
  })
  expect(
    await executeApplicationCommand({
      ...command,
      args: [
        "identity",
        "adopt",
        "--archive",
        archive.identity_archive_id,
        "--archive-root",
        archiveRoot,
      ],
    }),
  ).toEqual(adopted)
  expect((await readWorkspaceAuthority(destination))?.record.authority_id).not.toBe(
    sourceAuthority.authority.record.authority_id,
  )
  await mkdir(join(destination, "harness"))
  await initializeProject(destination, "harness")
  expect(await readProjectDataIdentity(destination)).toEqual(identity)
  const initialized = await root()
  await mkdir(join(initialized, "harness"))
  await initializeProject(initialized, "harness")
  expect(
    await executeApplicationCommand({
      ...command,
      system: { ...command.system, cwd: initialized },
    }),
  ).toMatchObject({
    status: "refused",
    data: { identity_code: "PROJECT_ADOPTION_DESTINATION_NOT_FRESH" },
  })
})

it.each([
  ["missing", ["--archive-root", "/missing"]],
  ["odd", ["--archive-root", "/missing", "--archive"]],
  ["duplicate", ["--archive-root", "/missing", "--archive-root", `sha256:${"a".repeat(64)}`]],
  ["unknown", ["--archive-root", "/missing", "--unknown", `sha256:${"a".repeat(64)}`]],
  ["flag-looking root", ["--archive-root", "--archive", "--archive", `sha256:${"a".repeat(64)}`]],
  ["flag-looking digest", ["--archive-root", "/missing", "--archive", "--other"]],
  ["empty root", ["--archive-root", "", "--archive", `sha256:${"a".repeat(64)}`]],
  ["relative root", ["--archive-root", "relative", "--archive", `sha256:${"a".repeat(64)}`]],
  ["invalid digest", ["--archive-root", "/missing", "--archive", "invalid"]],
])("rejects %s adoption arguments before reading or creating state", async (_label, args) => {
  const cwd = await root()
  const command = { ...request(cwd, "adopt"), args: ["identity", "adopt", ...args] }
  await expect(executeIdentityCommand(command)).rejects.toMatchObject({
    code: "CLI_USAGE_INVALID",
    context: { command: "config" },
  })
  expect(await executeApplicationCommand(command)).toMatchObject({
    status: "refused",
    code: "COMMAND_INPUT_INVALID",
    exit_code: 3,
    data: { application_code: "CLI_USAGE_INVALID" },
  })
  expect(await readdir(cwd)).toEqual([])
})

it("shows an unenrolled project without writes and refuses uninitialized mutation", async () => {
  const cwd = await root()
  expect(await executeApplicationCommand(request(cwd, "show"))).toMatchObject({
    status: "success",
    data: { data_identity: null, execution_authorized: false, fresh_attempts_started: 0 },
  })
  expect(await readdir(cwd)).toEqual([])
  expect(await executeApplicationCommand(request(cwd, "enroll"))).toMatchObject({
    status: "refused",
  })
  expect(await readdir(cwd)).toEqual([])
})

it("enrolls data separately from explicit clean-workspace activation, without exposing secrets", async () => {
  const cwd = await root()
  await mkdir(join(cwd, "harness"))
  await mkdir(join(cwd, ".goppi"), { mode: 0o700 })
  await initializeProject(cwd, "harness")
  const config = await readFile(join(cwd, ".goppi/config.json"))
  expect(await executeApplicationCommand(request(cwd, "activate"))).toMatchObject({
    status: "refused",
    data: { identity_code: "WORKSPACE_AUTHORITY_DATA_IDENTITY_REQUIRED" },
  })
  expect(await executeApplicationCommand(request(cwd, "enroll"))).toMatchObject({
    status: "success",
    data: { execution_binding: { mode: "legacy_project_integrity" } },
  })
  const activated = await executeApplicationCommand(request(cwd, "activate"))
  expect(activated).toMatchObject({
    status: "success",
    data: {
      execution_binding: { mode: "workspace_authority", epoch: 1 },
      execution_authorized: false,
    },
  })
  expect(await executeApplicationCommand(request(cwd, "activate"))).toEqual(activated)
  const secret = JSON.parse(
    await readFile(join(cwd, ".goppi/identity/workspace-authority/key.json"), "utf8"),
  )
  expect(JSON.stringify(activated)).not.toContain(secret.key_hex)
  expect(await readFile(join(cwd, ".goppi/config.json"))).toEqual(config)
})

it("refuses activation with unknown execution state and rejects untrusted mutation", async () => {
  const cwd = await root()
  await mkdir(join(cwd, "harness"))
  await initializeProject(cwd, "harness")
  await mkdir(join(cwd, ".goppi/runs"), { recursive: true, mode: 0o700 })
  await writeFile(join(cwd, ".goppi/runs/orphan"), "unknown")
  expect(await executeApplicationCommand(request(cwd, "activate"))).toMatchObject({
    status: "refused",
    data: { identity_code: "WORKSPACE_AUTHORITY_DESTINATION_NOT_CLEAN" },
  })
  expect(await executeApplicationCommand(request(cwd, "activate", false))).toMatchObject({
    code: "PROJECT_UNTRUSTED",
  })
})
