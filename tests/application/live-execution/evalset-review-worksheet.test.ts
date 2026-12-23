import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { sealApplicationCommandResult } from "../../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../../src/application/command-presentation.js"
import {
  createLocalCommandPort,
  type LocalDockerCommandPortOptions,
} from "../../../src/application/live-execution/command.js"
import {
  authorLocalEvalset,
  prepareLocalEvalsetApprovalWorksheet,
} from "../../../src/evalset/local-authoring.js"

const roots = new Set<string>()

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("automatic evalset approval worksheet", () => {
  it("creates one private 200-case pending worksheet with derived IDs and a digest-bound command", async () => {
    const fixture = await fixtureWithCases(200)

    const drafted = await fixture.execute(
      request(fixture.root, "evalset", ["draft", "--spec", fixture.specPath]),
    )

    expect(drafted).toMatchObject({
      status: "success",
      data: {
        action: "evalset_draft",
        approval_spec_status: "created",
      },
    })
    const data = outputData(drafted)
    const draftDigest = expectString(data.draft_digest)
    const approvalPath = expectString(data.approval_spec_path)
    expect(approvalPath).toBe(
      `.goppi/authoring/evalset-approval-${draftDigest.slice("sha256:".length)}.json`,
    )
    expect(data.next_command).toBe(
      `goppi evalset approve --draft ${draftDigest} --spec ${approvalPath}`,
    )
    const worksheetBytes = await readFile(join(fixture.root, approvalPath), "utf8")
    const worksheet = JSON.parse(worksheetBytes)
    expect(worksheet).toEqual({
      schema: "goppi.evalset_approval_spec.v1",
      decision: "pending",
      reviewer_id: "TODO",
      decided_at: "TODO",
      leakage_checklist: {
        no_solution_diffs: false,
        no_hidden_verifier_in_authoring: false,
        split_fixed_before_candidate_results: false,
        private_confirm_separated: false,
      },
      case_ids: fixture.caseIds,
    })
    expect(worksheetBytes).not.toContain(fixture.instructionCanary)
    expect(worksheetBytes).not.toContain(fixture.verifierCanary)
    expect(JSON.stringify(data)).not.toContain(fixture.instructionCanary)
    expect(JSON.stringify(data)).not.toContain(fixture.verifierCanary)
    expect((await stat(join(fixture.root, approvalPath))).mode & 0o077).toBe(0)

    const human = renderApplicationCommand(
      sealApplicationCommandResult({
        ...drafted,
        schema: "goppi.command_result.v1",
        command: "evalset",
        human_review: "required",
        merge_authorized: false,
        revert_authorized: false,
      }),
    )
    expect(human).toContain(`Approval worksheet: ${approvalPath} (created)`)
    expect(human).toContain(
      "Review and complete the worksheet before running Next; creation or preservation is not approval.",
    )
    expect(human).toContain(`Next: ${data.next_command}`)
  })

  it("refuses the untouched worksheet without authority effects, then approves an explicit synthetic review without rebuilding IDs", async () => {
    const resolveCredential = vi.fn(async () => ({
      EXAMPLE_PROVIDER_API_KEY: "PRIVATE_CREDENTIAL_CANARY",
    }))
    const fixture = await fixtureWithCases(24, { resolveCredential })
    const drafted = await fixture.execute(
      request(fixture.root, "evalset", ["draft", "--spec", fixture.specPath]),
    )
    const data = outputData(drafted)
    const approvalPath = expectString(data.approval_spec_path)
    const approveArgs = [
      "approve",
      "--draft",
      expectString(data.draft_digest),
      "--spec",
      approvalPath,
    ]

    const untouched = await fixture.execute(request(fixture.root, "evalset", approveArgs))

    expect(untouched).toMatchObject({
      status: "refused",
      code: "COMMAND_INPUT_INVALID",
      data: { failure_code: "LOCAL_COMMAND_INPUT_INVALID" },
    })
    expect(JSON.stringify(untouched)).toContain("change pending to approved")
    await expect(stat(join(fixture.root, ".goppi/evalset/approved"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    expect(resolveCredential).not.toHaveBeenCalled()

    const pending = JSON.parse(await readFile(join(fixture.root, approvalPath), "utf8"))
    const originalIds = [...pending.case_ids]
    await writeFile(
      join(fixture.root, approvalPath),
      JSON.stringify({
        ...pending,
        decision: "approved",
        reviewer_id: "synthetic-installed-reviewer",
        decided_at: "2026-10-18T00:00:00Z",
        leakage_checklist: Object.fromEntries(
          Object.keys(pending.leakage_checklist).map((key) => [key, true]),
        ),
      }),
    )
    const approved = await fixture.execute(request(fixture.root, "evalset", approveArgs))
    expect(approved).toMatchObject({
      status: "success",
      data: { action: "evalset_approve", case_ids: originalIds, decision: "approved" },
    })
    const approvedData = outputData(approved)
    expect(approvedData.next_command).toBe(
      `goppi config baseline-plan draft --plan-id <baseline-plan-id> --approved-draft ${approvedData.draft_digest} --provider openai_compatible --endpoint <https-url> --model <model> --credential-env <ENV_NAME> --token-prices input=<usd>,output=<usd>,cache_read=<usd>,cache_write=<usd> --verifier <project-relative-private.cjs> --max-fresh-runner-attempts <1..400> --max-reported-cost-usd <positive-decimal>`,
    )
    expect(approvedData.next_command).not.toContain("propose import")
    expect(resolveCredential).not.toHaveBeenCalled()
  })

  it("preserves edited and malformed worksheet bytes on replay", async () => {
    const fixture = await fixtureWithCases(24)
    const first = await fixture.execute(
      request(fixture.root, "evalset", ["draft", "--spec", fixture.specPath]),
    )
    const path = expectString(outputData(first).approval_spec_path)
    const absolute = join(fixture.root, path)

    for (const bytes of ["operator edit\n", "{malformed operator edit\n"]) {
      await writeFile(absolute, bytes)
      const replay = await fixture.execute(
        request(fixture.root, "evalset", ["draft", "--spec", fixture.specPath]),
      )
      expect(replay).toMatchObject({
        status: "success",
        data: { approval_spec_path: path, approval_spec_status: "existing_preserved" },
      })
      expect(await readFile(absolute, "utf8")).toBe(bytes)
      const human = renderApplicationCommand(
        sealApplicationCommandResult({
          ...replay,
          schema: "goppi.command_result.v1",
          command: "evalset",
          human_review: "required",
          merge_authorized: false,
          revert_authorized: false,
        }),
      )
      expect(human).toContain(`Approval worksheet: ${path} (existing_preserved)`)
      expect(human).toContain("creation or preservation is not approval")
      expect(human).not.toContain("pending")
      expect(human).not.toContain("valid")
    }
  })

  it("keeps an earlier digest-bound worksheet and command valid after the same alias is redrafted", async () => {
    const fixture = await fixtureWithCases(24)
    const first = await fixture.execute(
      request(fixture.root, "evalset", ["draft", "--spec", fixture.specPath]),
    )
    const firstData = outputData(first)
    const firstPath = expectString(firstData.approval_spec_path)
    const firstBytes = await readFile(join(fixture.root, firstPath), "utf8")
    const changed = JSON.parse(await readFile(join(fixture.root, fixture.specPath), "utf8"))
    changed.cases[0].verifier_body += ":changed-private-verifier"
    await writeFile(join(fixture.root, fixture.specPath), JSON.stringify(changed))

    const second = await fixture.execute(
      request(fixture.root, "evalset", ["draft", "--spec", fixture.specPath]),
    )
    const secondData = outputData(second)

    expect(secondData.alias).toBe(firstData.alias)
    expect(secondData.draft_digest).not.toBe(firstData.draft_digest)
    expect(secondData.approval_spec_path).not.toBe(firstPath)
    expect(await readFile(join(fixture.root, firstPath), "utf8")).toBe(firstBytes)
    expect(firstData.next_command).toBe(
      `goppi evalset approve --draft ${firstData.draft_digest} --spec ${firstPath}`,
    )

    const completed = completedWorksheet(JSON.parse(firstBytes))
    await writeFile(join(fixture.root, firstPath), JSON.stringify(completed))
    const approved = await fixture.execute(
      request(fixture.root, "evalset", [
        "approve",
        "--draft",
        expectString(firstData.draft_digest),
        "--spec",
        firstPath,
      ]),
    )
    expect(approved).toMatchObject({
      status: "success",
      data: { draft_digest: firstData.draft_digest },
    })
  })

  it("publishes one worksheet under concurrent identical preparation", async () => {
    const fixture = await fixtureWithCases(24)
    const authored = await authorLocalEvalset(
      fixture.root,
      JSON.parse(await readFile(join(fixture.root, fixture.specPath), "utf8")),
      { hasEarlierDraft: async () => false },
    )

    const outcomes = await Promise.all([
      prepareLocalEvalsetApprovalWorksheet(fixture.root, authored),
      prepareLocalEvalsetApprovalWorksheet(fixture.root, authored),
    ])

    expect(outcomes.map((outcome) => outcome.approval_spec_status).sort()).toEqual([
      "created",
      "existing_preserved",
    ])
    expect(new Set(outcomes.map((outcome) => outcome.approval_spec_path)).size).toBe(1)
  })

  it.each(["symlink", "directory", "non-private-file"] as const)(
    "refuses an existing unsafe %s worksheet without repair",
    async (kind) => {
      const fixture = await fixtureWithCases(24)
      const primed = await fixture.execute(
        request(fixture.root, "evalset", ["draft", "--spec", fixture.specPath]),
      )
      const path = expectString(outputData(primed).approval_spec_path)
      const absolute = join(fixture.root, path)
      await rm(absolute)
      if (kind === "symlink") await symlink(join(fixture.root, fixture.specPath), absolute)
      else if (kind === "directory") await mkdir(absolute)
      else {
        await writeFile(absolute, "unsafe")
        await chmod(absolute, 0o644)
      }

      const refused = await fixture.execute(
        request(fixture.root, "evalset", ["draft", "--spec", fixture.specPath]),
      )

      expect(refused).toMatchObject({ status: "refused", code: "COMMAND_FAILED" })
      const state = await lstat(absolute)
      expect(
        kind === "symlink"
          ? state.isSymbolicLink()
          : kind === "directory"
            ? state.isDirectory()
            : state.mode & 0o777,
      ).toBe(kind === "symlink" || kind === "directory" ? true : 0o644)
    },
  )

  it("retains the draft/reference prefix when worksheet publication fails and finishes on retry", async () => {
    const fixture = await fixtureWithCases(24)
    const previewRoot = await mkdtemp(join(tmpdir(), "goppi-review-digest-preview-"))
    roots.add(previewRoot)
    const authored = await authorLocalEvalset(
      previewRoot,
      JSON.parse(await readFile(join(fixture.root, fixture.specPath), "utf8")),
      { hasEarlierDraft: async () => false },
    )
    const draftDigest = authored.draft.content_digest
    const approvalPath = `.goppi/authoring/evalset-approval-${draftDigest.slice("sha256:".length)}.json`
    const target = join(fixture.root, approvalPath)
    await mkdir(join(fixture.root, ".goppi/authoring"), { recursive: true, mode: 0o700 })
    await mkdir(target, { mode: 0o700 })

    const blocked = await fixture.execute(
      request(fixture.root, "evalset", ["draft", "--spec", fixture.specPath]),
    )
    expect(blocked).toMatchObject({ status: "refused", code: "COMMAND_FAILED" })
    await expect(
      readFile(
        join(fixture.root, ".goppi/evalset/draft", `${draftDigest.slice("sha256:".length)}.json`),
        "utf8",
      ),
    ).resolves.toContain(draftDigest)
    await expect(
      readFile(
        join(fixture.root, ".goppi/local-references/draft/synthetic-local-better-v1.json"),
        "utf8",
      ),
    ).resolves.toContain(draftDigest)

    await rm(target, { recursive: true })
    const retried = await fixture.execute(
      request(fixture.root, "evalset", ["draft", "--spec", fixture.specPath]),
    )
    expect(retried).toMatchObject({
      status: "success",
      data: {
        approval_spec_path: approvalPath,
        approval_spec_status: "created",
        draft_digest: draftDigest,
      },
    })
  })
})

async function fixtureWithCases(
  count: number,
  options: LocalDockerCommandPortOptions = {},
): Promise<{
  root: string
  execute: ReturnType<typeof createLocalCommandPort>
  specPath: string
  caseIds: readonly string[]
  instructionCanary: string
  verifierCanary: string
}> {
  const root = await mkdtemp(join(tmpdir(), "goppi-review-worksheet-"))
  roots.add(root)
  const execute = createLocalCommandPort(options)
  const initialized = await execute(request(root, "init", ["example", "--scenario", "better"]))
  const paths = (initialized.data as { paths: { evalset_authoring: string } }).paths
  const specPath = paths.evalset_authoring
  const spec = JSON.parse(await readFile(join(root, specPath), "utf8"))
  const seed = spec.cases[0]
  const instructionCanary = "PRIVATE_WORKSHEET_INSTRUCTION_CANARY"
  const verifierCanary = "PRIVATE_WORKSHEET_VERIFIER_CANARY"
  spec.cases = Array.from({ length: count }, (_, index) => ({
    ...seed,
    case_id: `worksheet-case-${String(index).padStart(3, "0")}`,
    family: `worksheet-family-${index % 5}`,
    instruction: `${instructionCanary}-${index}`,
    verifier_body: `${verifierCanary}-${index}`,
    source: { ...seed.source, reference: `synthetic:worksheet:${index}` },
  }))
  await writeFile(join(root, specPath), JSON.stringify(spec))
  return {
    root,
    execute,
    specPath,
    caseIds: spec.cases.map((entry: { case_id: string }) => entry.case_id),
    instructionCanary,
    verifierCanary,
  }
}

function completedWorksheet(pending: Record<string, unknown>) {
  const checklist = Reflect.get(pending, "leakage_checklist") as Record<string, unknown>
  return {
    ...pending,
    decision: "approved",
    reviewer_id: "synthetic-reviewer",
    decided_at: "2026-10-18T00:00:00Z",
    leakage_checklist: Object.fromEntries(Object.keys(checklist).map((key) => [key, true])),
  }
}

type OutputData = Readonly<{
  alias?: unknown
  draft_digest?: unknown
  approval_spec_path?: unknown
  approval_spec_status?: unknown
  next_command?: unknown
  [key: string]: unknown
}>

function outputData(outcome: { readonly data: unknown }): OutputData {
  if (typeof outcome.data !== "object" || outcome.data === null) throw new Error("output missing")
  return outcome.data as OutputData
}

function expectString(value: unknown): string {
  expect(typeof value).toBe("string")
  return value as string
}

function request(root: string, command: "init" | "evalset", args: readonly string[]) {
  return {
    schema: "goppi.command_request.v1" as const,
    command,
    args,
    format: "json" as const,
    host: { kind: "cli" as const, trusted: true, has_ui: false },
    system: { cwd: root, env: {}, node_version: "24.20.0", platform: process.platform },
  }
}
