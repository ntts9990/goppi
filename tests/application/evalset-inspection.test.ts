import { createHash } from "node:crypto"
import { lstat, mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"
import { sealApplicationCommandResult } from "../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../src/application/command-presentation.js"
import { inspectApprovedEvalset } from "../../src/application/evalset-inspection.js"
import { initLocalExample } from "../../src/application/live-execution/example.js"
import * as localReferences from "../../src/application/live-execution/references.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import { EvalsetInspectionDataSchema } from "../../src/application/usability-contracts.js"
import { runCli } from "../../src/cli/run.js"
import { approveLocalEvalset, authorLocalEvalset } from "../../src/evalset/local-authoring.js"

const CHECKLIST = {
  no_solution_diffs: true,
  no_hidden_verifier_in_authoring: true,
  split_fixed_before_candidate_results: true,
  private_confirm_separated: true,
} as const

const temporaryRoots: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  )
})

async function temporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), "goppi-inspect-"))
  temporaryRoots.push(root)
  return root
}

describe("approved evalset inspection", () => {
  it("returns the same strict public projection by alias and digest without changing the tree", async () => {
    const fixture = await approvedFixture()
    const before = await treeFingerprint(fixture.root)

    const byAlias = await inspectApprovedEvalset(fixture.root, ["inspect", "--draft", "owned"])
    const byDigest = await inspectApprovedEvalset(fixture.root, [
      "inspect",
      "--draft",
      fixture.draftDigest,
    ])

    expect(byAlias).toEqual(byDigest)
    expect(byAlias.status).toBe("success")
    if (byAlias.status !== "success") throw new Error("expected successful inspection")
    expect(Object.keys(byAlias.data).sort()).toEqual([
      "action",
      "approval_receipt_digest",
      "assignment_digest",
      "draft_digest",
      "evalset_digest",
      "explore_case_ids",
      "schema",
    ])
    expect(EvalsetInspectionDataSchema.parse(byAlias.data)).toEqual(byAlias.data)
    expect(JSON.stringify(byAlias.data)).not.toContain(fixture.privateCanary)
    expect(JSON.stringify(byAlias.data)).not.toContain(fixture.reviewerCanary)
    expect(await treeFingerprint(fixture.root)).toBe(before)
  })

  it("dispatches without consulting an injected execution port", async () => {
    const fixture = await approvedFixture()
    const executeLiveCommand = vi.fn()
    const executeLocalCommand = vi.fn()
    const service = createApplicationCommandService({ executeLiveCommand, executeLocalCommand })

    const result = await service(commandRequest(fixture.root, ["inspect", "--draft", "owned"]))

    expect(executeLiveCommand).not.toHaveBeenCalled()
    expect(executeLocalCommand).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      status: "success",
      code: "COMMAND_COMPLETED",
      exit_code: 0,
      data: { schema: "goppi.evalset_inspection.v1", action: "evalset_inspect" },
    })
  })

  it("exposes the strict projection through JSON and safe human CLI output", async () => {
    const fixture = await approvedFixture()
    const before = await treeFingerprint(fixture.root)
    const json = capture()
    const human = capture()

    expect(
      await runCli(
        ["evalset", "inspect", "--draft", "owned", "--json"],
        cliContext(fixture.root, json),
      ),
    ).toBe(0)
    expect(
      await runCli(
        ["evalset", "inspect", "--draft", fixture.draftDigest, "--human"],
        cliContext(fixture.root, human),
      ),
    ).toBe(0)

    expect(JSON.parse(json.stdout).data).toMatchObject({
      schema: "goppi.evalset_inspection.v1",
      action: "evalset_inspect",
      draft_digest: fixture.draftDigest,
    })
    expect(human.stdout).toContain("Approved evaluation set")
    expect(human.stdout).toContain("Use explore:<id> for proposal regression case references.")
    expect(json.stderr).toBe("")
    expect(human.stderr).toBe("")
    const allOutput = json.stdout + json.stderr + human.stdout + human.stderr
    for (const secret of [
      fixture.reviewerCanary,
      ...fixture.materialCanaries,
      ...fixture.confirmIds,
    ]) {
      expect(allOutput).not.toContain(secret)
    }
    expect(await treeFingerprint(fixture.root)).toBe(before)
  })

  it("does not need private explore or confirm material to inspect approved assignments", async () => {
    const fixture = await approvedFixture()
    await rm(join(fixture.root, ".goppi/evalset/private"), { recursive: true })
    const result = await inspectApprovedEvalset(fixture.root, ["inspect", "--draft", "owned"])
    expect(result.status).toBe("success")
  })

  it("keeps unexpected reference-reader failures distinct from invalid artifacts", async () => {
    const root = await temporaryRoot()
    const failure = new Error("PRIVATE_UNEXPECTED_FAILURE")
    const reader = vi.spyOn(localReferences, "resolveLocalReference")
    reader.mockRejectedValueOnce(failure)
    await expect(inspectApprovedEvalset(root, ["inspect", "--draft", "owned"])).rejects.toBe(
      failure,
    )
    reader.mockRejectedValueOnce(failure)
    const service = createApplicationCommandService({ executeLiveCommand: vi.fn() })
    const result = await service(commandRequest(root, ["inspect", "--draft", "owned"]))
    expect(result).toMatchObject({ status: "refused", exit_code: 3, data: { failure: "redacted" } })
    expect(JSON.stringify(result)).not.toContain(failure.message)
    expect(JSON.stringify(result)).not.toContain("APPROVED_EVALSET_INVALID")
  })

  it.each(["approval-receipt.json", "authoring.json"])(
    "refuses corrupt %s without leaking its contents",
    async (name) => {
      const fixture = await approvedFixture()
      const path = join(fixture.root, ".goppi/evalset/approved", fixture.draftDigest.slice(7), name)
      await writeFile(path, '{"private":"CORRUPTION_CANARY"}', { mode: 0o600 })
      const outcome = await inspectApprovedEvalset(fixture.root, ["inspect", "--draft", "owned"])
      expect(outcome).toMatchObject({
        status: "refused",
        exit_code: 3,
        data: { failure_code: "APPROVED_EVALSET_INVALID" },
      })
      expect(JSON.stringify(outcome)).not.toContain("CORRUPTION_CANARY")
    },
  )

  it("quotes control characters in case IDs for human output", () => {
    const unsafe = "case\n\u001b[31mforged"
    const digest = `sha256:${"a".repeat(64)}`
    const output = renderApplicationCommand(
      sealApplicationCommandResult({
        schema: "goppi.command_result.v1",
        command: "evalset",
        status: "success",
        code: "COMMAND_COMPLETED",
        exit_code: 0,
        data: {
          schema: "goppi.evalset_inspection.v1",
          action: "evalset_inspect",
          draft_digest: digest,
          evalset_digest: digest,
          approval_receipt_digest: digest,
          assignment_digest: digest,
          explore_case_ids: [unsafe],
        },
        human_review: "required",
        merge_authorized: false,
        revert_authorized: false,
      }),
    )

    expect(output).toContain('  "case\\n\\u001b[31mforged"')
    expect(output).not.toContain(unsafe)
    expect(output).toContain("Use explore:<id> for proposal regression case references.")
    expect(output.split("\n")).toHaveLength(9)
  })

  it("fails closed for missing, unapproved, corrupt, and symlinked state", async () => {
    const missingRoot = await temporaryRoot()
    await expectFailure(missingRoot, "missing", "APPROVED_EVALSET_UNAVAILABLE")

    const unapproved = await authoredFixture()
    await expectFailure(unapproved.root, unapproved.draftDigest, "APPROVED_EVALSET_UNAVAILABLE")

    const corrupt = await approvedFixture()
    const partition = join(
      corrupt.root,
      ".goppi/evalset/approved",
      corrupt.draftDigest.slice("sha256:".length),
      "partition-receipt.json",
    )
    await writeFile(partition, "{broken\n", { mode: 0o600 })
    await expectFailure(corrupt.root, corrupt.draftDigest, "APPROVED_EVALSET_INVALID")

    const linked = await approvedFixture()
    const approvedRoot = join(
      linked.root,
      ".goppi/evalset/approved",
      linked.draftDigest.slice("sha256:".length),
    )
    const receipt = join(approvedRoot, "approval-receipt.json")
    await unlink(join(approvedRoot, "partition-receipt.json"))
    await symlink(receipt, join(approvedRoot, "partition-receipt.json"))
    await expectFailure(linked.root, linked.draftDigest, "APPROVED_EVALSET_INVALID")
  })

  it.each(["evalset.json", "approval-receipt.json", "partition-receipt.json", "authoring.json"])(
    "reports a missing approved-closure member as invalid: %s",
    async (name) => {
      const fixture = await approvedFixture()
      const closure = join(
        fixture.root,
        ".goppi/evalset/approved",
        fixture.draftDigest.slice("sha256:".length),
      )
      await rm(join(closure, name))
      const before = await treeFingerprint(fixture.root)

      await expectFailure(fixture.root, fixture.draftDigest, "APPROVED_EVALSET_INVALID")

      expect(await treeFingerprint(fixture.root)).toBe(before)
      await expect(lstat(join(closure, name))).rejects.toMatchObject({ code: "ENOENT" })
    },
  )

  it.each([
    ["path traversal", ["inspect", "--draft", "../outside"]],
    ["missing flag", ["inspect", "owned"]],
    ["unknown flag", ["inspect", "--other", "owned"]],
    ["duplicate flag", ["inspect", "--draft", "owned", "--draft", "other"]],
    ["flag as value", ["inspect", "--draft", "--human"]],
  ])("rejects %s as command syntax", async (_name, args) => {
    const service = createApplicationCommandService({ executeLiveCommand: vi.fn() })
    const result = await service(commandRequest(await temporaryRoot(), args))
    expect(result).toMatchObject({
      status: "refused",
      code: "COMMAND_INPUT_INVALID",
      exit_code: 3,
      data: { application_code: "CLI_USAGE_INVALID" },
    })
  })
})

async function expectFailure(root: string, draft: string, failureCode: string) {
  const outcome = await inspectApprovedEvalset(root, ["inspect", "--draft", draft])
  expect(outcome).toMatchObject({
    status: "refused",
    code: "COMMAND_FAILED",
    exit_code: 3,
    data: { failure_code: failureCode },
  })
  expect(JSON.stringify(outcome)).not.toMatch(/broken|outside|partition-receipt/u)
}

async function approvedFixture() {
  const fixture = await authoredFixture()
  const reviewerCanary = "PRIVATE_REVIEWER_CANARY"
  const approved = await approveLocalEvalset(fixture.root, fixture.draftDigest, {
    schema: "goppi.evalset_approval_spec.v1",
    decision: "approved",
    reviewer_id: reviewerCanary,
    decided_at: "2026-10-11T00:00:00Z",
    leakage_checklist: CHECKLIST,
    case_ids: fixture.caseIds,
  })
  await localReferences.storeLocalReference(fixture.root, "draft", "owned", fixture.draftDigest)
  return { ...fixture, reviewerCanary, confirmIds: approved.partition.confirm_case_ids }
}

async function authoredFixture() {
  const root = await temporaryRoot()
  const example = await initLocalExample(root, { scenario: "better" })
  const authoringPath = join(root, example.paths.evalset_authoring)
  const spec = JSON.parse(await readFile(authoringPath, "utf8"))
  const privateCanary = "PRIVATE_INSPECTION_CANARY"
  const materialCanaries: string[] = []
  for (const [index, evalCase] of spec.cases.entries()) {
    const instructionCanary = `${privateCanary}_INSTRUCTION_${index}`
    const verifierCanary = `${privateCanary}_VERIFIER_${index}`
    materialCanaries.push(instructionCanary, verifierCanary)
    evalCase.instruction = `${evalCase.instruction}:${instructionCanary}`
    evalCase.verifier_body = `${evalCase.verifier_body}:${verifierCanary}`
  }
  const authored = await authorLocalEvalset(root, spec, { hasEarlierDraft: async () => false })
  return {
    root,
    privateCanary,
    materialCanaries,
    draftDigest: authored.draft.content_digest,
    caseIds: authored.public_case_ids,
  }
}

function commandRequest(root: string, args: readonly string[]) {
  return {
    schema: "goppi.command_request.v1" as const,
    command: "evalset" as const,
    args,
    format: "json" as const,
    host: { kind: "cli" as const, trusted: true, has_ui: false },
    system: { cwd: root, env: {}, node_version: process.versions.node, platform: process.platform },
  }
}

function capture() {
  return { stdout: "", stderr: "" }
}

function cliContext(root: string, output: ReturnType<typeof capture>) {
  return {
    cwd: root,
    env: {},
    platform: process.platform,
    nodeVersion: process.versions.node,
    stdout: (text: string) => {
      output.stdout += text
    },
    stderr: (text: string) => {
      output.stderr += text
    },
  }
}

async function treeFingerprint(root: string): Promise<string> {
  const hash = createHash("sha256")
  async function visit(directory: string): Promise<void> {
    for (const name of (await readdir(directory)).sort()) {
      const path = join(directory, name)
      const stat = await lstat(path)
      hash.update(relative(root, path))
      hash.update(String(stat.mode))
      if (stat.isDirectory()) await visit(path)
      else if (stat.isFile()) hash.update(await readFile(path))
    }
  }
  await visit(root)
  return hash.digest("hex")
}
