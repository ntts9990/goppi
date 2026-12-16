import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, it, vi } from "vitest"
import { createLocalCommandPort } from "../../../src/application/live-execution/command.js"
import { assignSplit } from "../../../src/evalset/split.js"

const roots: string[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
  roots.length = 0
})

it("uses an explicit OpenAI-compatible endpoint and keeps its key out of generation records", async () => {
  const { root, spec } = await fixture()
  const key = "test-generation-key-123456"
  const calls: { url: string; options: RequestInit }[] = []
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    calls.push({ url, options })
    return Response.json({
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: { role: "assistant", content: JSON.stringify(generationProposal(spec)) },
        },
      ],
    })
  })
  const run = createLocalCommandPort({
    resolveCredential: async () => ({ MODEL_SERVICE_KEY: key }),
  })
  const result = await run(request(root, compatibleArgs()))
  expect(result).toMatchObject({
    status: "success",
    data: { state: "proposal_ready_for_human_review", model_calls: 1, approved: false },
  })
  expect(calls).toHaveLength(1)
  expect(calls[0]?.url).toBe("https://models.example.com/v1/chat/completions")
  expect(calls[0]?.options.redirect).toBe("error")
  expect(calls[0]?.options.headers).toMatchObject({ Authorization: `Bearer ${key}` })
  expect(JSON.parse(String(calls[0]?.options.body))).toMatchObject({
    model: "user-choice-1",
    max_completion_tokens: 4096,
    messages: [{ role: "user" }],
  })
  const generationPath = (result.data as { generation_path: string }).generation_path
  expect(await readFile(join(root, generationPath), "utf8")).not.toContain(key)
  const generation = result.data as { generation_digest: string; spec_path: string }
  const drafted = await run(
    request(root, [
      "draft",
      "--spec",
      generation.spec_path,
      "--generation",
      generation.generation_digest,
    ]),
  )
  expect(drafted.status).toBe("success")
  const output = `${root}-compatible-exchange`
  roots.push(output)
  const exported = await run(
    request(root, [
      "export-authoring",
      "--draft",
      (drafted.data as { draft_digest: string }).draft_digest,
      "--output",
      output,
    ]),
  )
  expect(exported.status).toBe("success")
  expect(JSON.parse(await readFile(join(output, "generation.json"), "utf8"))).toMatchObject({
    schema: "goppi.evalset_generation_export.v1",
    tool: "openai_compatible",
  })
})

it("refuses provider authentication and malformed responses without a fallback call", async () => {
  const { root } = await fixture()
  const fetchMock = vi.fn(async () => new Response("private provider error", { status: 401 }))
  vi.stubGlobal("fetch", fetchMock)
  const run = createLocalCommandPort({
    resolveCredential: async () => ({ MODEL_SERVICE_KEY: "test-generation-key-123456" }),
  })
  const auth = await run(request(root, compatibleArgs()))
  expect(auth).toMatchObject({
    status: "refused",
    data: { failure_code: "GENERATION_PROVIDER_AUTH_FAILED" },
  })
  expect(JSON.stringify(auth)).not.toContain("private provider error")
  fetchMock.mockResolvedValueOnce(new Response("private provider error", { status: 500 }))
  const providerError = await run(request(root, compatibleArgs()))
  expect(providerError).toMatchObject({
    status: "refused",
    data: { failure_code: "GENERATION_PROVIDER_FAILED" },
  })
  expect(JSON.stringify(providerError)).not.toContain("private provider error")
  fetchMock.mockResolvedValueOnce(
    Response.json({
      choices: [
        { index: 0, finish_reason: "length", message: { role: "assistant", content: "{}" } },
      ],
    }),
  )
  const malformed = await run(request(root, compatibleArgs()))
  expect(malformed).toMatchObject({
    status: "refused",
    data: { failure_code: "GENERATION_PROVIDER_RESPONSE_INVALID" },
  })
  fetchMock.mockResolvedValueOnce(
    Response.json({
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: { role: "assistant", content: "test-generation-key-123456" },
        },
      ],
    }),
  )
  const echoedKey = await run(request(root, compatibleArgs()))
  expect(echoedKey).toMatchObject({
    status: "refused",
    data: { failure_code: "GENERATION_PROVIDER_RESPONSE_INVALID" },
  })
  expect(JSON.stringify(echoedKey)).not.toContain("test-generation-key-123456")
  expect(fetchMock).toHaveBeenCalledTimes(4)
  await expect(stat(join(root, ".goppi/authoring"))).rejects.toMatchObject({ code: "ENOENT" })
})

it("does not contact a provider without the selected credential", async () => {
  const { root } = await fixture()
  const fetchMock = vi.fn()
  vi.stubGlobal("fetch", fetchMock)
  const run = createLocalCommandPort({ resolveCredential: async () => ({}) })
  const result = await run(request(root, compatibleArgs()))
  expect(result).toMatchObject({
    status: "refused",
    data: { failure_code: "PROVIDER_CREDENTIAL_MISSING" },
  })
  expect(fetchMock).not.toHaveBeenCalled()
})

it("checks generated metadata with the shared credential scanner before storage", async () => {
  const { root, spec } = await fixture()
  const run = compatibleRun(spec)
  const output = await run(
    request(
      root,
      compatibleArgs().map((item) =>
        item === "user-choice-1" ? "test-generation-key-123456" : item,
      ),
    ),
  )
  expect(output).toMatchObject({
    status: "refused",
    data: { failure_code: "GENERATION_PROVIDER_RESPONSE_INVALID" },
  })
  expect(JSON.stringify(output)).not.toContain("test-generation-key-123456")
  await expect(stat(join(root, ".goppi/authoring"))).rejects.toMatchObject({ code: "ENOENT" })
})

function compatibleArgs(): string[] {
  return [
    "generate",
    "--context",
    "task.txt",
    "--provider",
    "openai_compatible",
    "--endpoint",
    "https://models.example.com/v1",
    "--model",
    "user-choice-1",
    "--credential-env",
    "MODEL_SERVICE_KEY",
    "--max-output-tokens",
    "4096",
  ]
}

function generationProposal(
  spec: { cases: { case_id: string }[] },
  options: { unresolved?: string[]; firstExpectedResult?: string } = {},
) {
  return {
    schema: "goppi.evalset_generation_proposal.v1",
    task_goal: "Improve task completion",
    primary_outcome: "Correct final answer",
    protected_regressions: ["No accidental disclosure"],
    expected_results: spec.cases.map((item, index) => ({
      case_id: item.case_id,
      expected_result:
        index === 0 ? (options.firstExpectedResult ?? "Correct output") : "Correct output",
    })),
    verifier_draft: "// verifier proposal; inspect before use\n",
    unresolved: options.unresolved ?? [],
    authoring_spec: spec,
  }
}

function compatibleRun(
  spec: { cases: { case_id: string }[] },
  options: { unresolved?: string[]; firstExpectedResult?: string } = {},
) {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: {
            role: "assistant",
            content: JSON.stringify(generationProposal(spec, options)),
          },
        },
      ],
    }),
  )
  return createLocalCommandPort({
    resolveCredential: async () => ({ MODEL_SERVICE_KEY: "test-generation-key-123456" }),
  })
}

it("generates a private model proposal, requires review, and exports only public approved evidence", async () => {
  const { root, spec } = await fixture()
  const run = compatibleRun(spec)
  const generated = await run(request(root, compatibleArgs()))
  expect(generated).toMatchObject({
    status: "success",
    data: {
      state: "proposal_ready_for_human_review",
      model_calls: 1,
      approved: false,
      draft_created: false,
    },
  })
  const generation = generated.data as {
    spec_path: string
    verifier_path: string
    generation_digest: string
  }
  expect(await readFile(join(root, generation["spec_path"]), "utf8")).toContain(
    "PRIVATE_VERIFIER_CANARY",
  )
  expect(await readFile(join(root, generation["verifier_path"]), "utf8")).toContain(
    "verifier proposal",
  )
  await expect(readFile(join(root, ".goppi/evalset/approved"))).rejects.toBeDefined()

  const edited = JSON.parse(await readFile(join(root, generation["spec_path"]), "utf8"))
  edited.cases[0].instruction = "changed after generation"
  await writeFile(join(root, generation["spec_path"]), JSON.stringify(edited))
  const mismatch = await run(
    request(root, [
      "draft",
      "--spec",
      generation["spec_path"],
      "--generation",
      generation["generation_digest"],
    ]),
  )
  expect(mismatch.status).toBe("refused")
  await writeFile(join(root, generation["spec_path"]), `${JSON.stringify(spec)}\n`)

  const drafted = await run(
    request(root, [
      "draft",
      "--spec",
      generation["spec_path"],
      "--generation",
      generation["generation_digest"],
    ]),
  )
  expect(drafted).toMatchObject({ status: "success", data: { action: "evalset_draft" } })
  const draft = drafted.data as { draft_digest: string; approval_spec_path: string }
  const pendingOutput = `${root}-pending-exchange`
  roots.push(pendingOutput)
  const pending = await run(
    request(root, [
      "export-authoring",
      "--draft",
      draft["draft_digest"],
      "--output",
      pendingOutput,
    ]),
  )
  expect(pending).toMatchObject({
    status: "success",
    data: { state: "draft_pending_review", approval_receipt_digest: null },
  })
  const pendingVerified = await run(
    request(root, ["verify-authoring-exchange", "--input", pendingOutput]),
  )
  expect(pendingVerified).toMatchObject({
    status: "success",
    data: { state: "draft_pending_review", profile_criteria_sealed: false },
  })
  const pendingFiles = await Promise.all(
    ["draft-binding.json", "authoring-view.json", "generation.json", "manifest.json"].map((name) =>
      readFile(join(pendingOutput, name), "utf8"),
    ),
  )
  expect(pendingFiles.join(" ")).not.toContain("PRIVATE_VERIFIER_CANARY")
  expect(pendingFiles.join(" ")).not.toContain("PRIVATE_CONFIRM_CANARY")
  expect(pendingFiles.join(" ")).not.toContain(spec.split_policy.salt)

  const unapproved = await run(
    request(root, [
      "approve",
      "--draft",
      draft["draft_digest"],
      "--spec",
      draft["approval_spec_path"],
    ]),
  )
  expect(unapproved.status).toBe("refused")
  const worksheet = JSON.parse(await readFile(join(root, draft["approval_spec_path"]), "utf8"))
  worksheet.decision = "approved"
  worksheet.reviewer_id = "independent-reviewer"
  worksheet.decided_at = "2026-12-14T00:00:00.000Z"
  worksheet.leakage_checklist = Object.fromEntries(
    Object.keys(worksheet.leakage_checklist).map((key) => [key, true]),
  )
  await writeFile(join(root, draft["approval_spec_path"]), JSON.stringify(worksheet))
  const approved = await run(
    request(root, [
      "approve",
      "--draft",
      draft["draft_digest"],
      "--spec",
      draft["approval_spec_path"],
    ]),
  )
  expect(approved.status).toBe("success")
  const output = `${root}-approved-exchange`
  roots.push(output)
  const exported = await run(
    request(root, ["export-authoring", "--draft", draft["draft_digest"], "--output", output]),
  )
  expect(exported).toMatchObject({
    status: "success",
    data: { state: "evalset_approved", profile_criteria_sealed: false },
  })
  const verified = await run(request(root, ["verify-authoring-exchange", "--input", output]))
  expect(verified).toMatchObject({
    status: "success",
    data: { state: "evalset_approved", authenticity: "content_digest_only" },
  })
  const manifest = await readFile(join(output, "manifest.json"), "utf8")
  expect(manifest).not.toContain("PRIVATE_VERIFIER_CANARY")
  expect(manifest).not.toContain("PRIVATE_CONFIRM_CANARY")
  const approvalPath = join(output, "evalset-approval.json")
  await writeFile(
    approvalPath,
    `${(await readFile(approvalPath, "utf8")).replace("independent-reviewer", "different-reviewer")} `,
  )
  expect((await run(request(root, ["verify-authoring-exchange", "--input", output]))).status).toBe(
    "refused",
  )
})

it("surfaces unresolved model output without a draft or approval", async () => {
  const { root, spec } = await fixture()
  const run = compatibleRun(spec, { unresolved: ["criterion unknown"] })
  const output = await run(request(root, compatibleArgs()))
  expect(output).toMatchObject({
    status: "setup_incomplete",
    exit_code: 2,
    data: {
      state: "incomplete",
      unresolved: ["criterion unknown"],
      draft_created: false,
      approved: false,
      next_command: null,
    },
  })
})

it("refuses a missing linked generation record but allows an absent optional link", async () => {
  const { root, spec } = await fixture()
  const run = compatibleRun(spec)
  const generated = await run(request(root, compatibleArgs()))
  expect(generated.status).toBe("success")
  const generation = generated.data as {
    generation_digest: string
    generation_path: string
    spec_path: string
  }
  const drafted = await run(
    request(root, [
      "draft",
      "--spec",
      generation.spec_path,
      "--generation",
      generation.generation_digest,
    ]),
  )
  expect(drafted.status).toBe("success")
  const draftDigest = (drafted.data as { draft_digest: string }).draft_digest
  await rm(join(root, generation.generation_path))

  const missingOutput = `${root}-missing-generation-exchange`
  roots.push(missingOutput)
  const missing = await run(
    request(root, ["export-authoring", "--draft", draftDigest, "--output", missingOutput]),
  )
  expect(missing).toMatchObject({
    status: "refused",
    data: { failure_code: "AUTHORING_EXCHANGE_GENERATION_RECORD_MISSING" },
  })
  await expect(stat(missingOutput)).rejects.toMatchObject({ code: "ENOENT" })

  await rm(join(root, `.goppi/evalset/generation-links/${draftDigest.slice(7)}.json`))
  const noLinkOutput = `${root}-no-generation-link-exchange`
  roots.push(noLinkOutput)
  const noLink = await run(
    request(root, ["export-authoring", "--draft", draftDigest, "--output", noLinkOutput]),
  )
  expect(noLink).toMatchObject({
    status: "success",
    data: { state: "draft_pending_review", generation_digest: null },
  })
})

it("keeps a quote-heavy valid generation record readable by its returned draft command", async () => {
  const { root, spec } = await fixture()
  const run = compatibleRun(spec, { firstExpectedResult: '"'.repeat(190_000) })
  const generated = await run(request(root, compatibleArgs()))
  expect(generated.status).toBe("success")
  const generation = generated.data as {
    generation_digest: string
    generation_path: string
    spec_path: string
  }
  const recordSize = (await stat(join(root, generation.generation_path))).size
  expect(recordSize).toBeGreaterThan(1024 * 1024)
  expect(recordSize).toBeLessThanOrEqual(4 * 1024 * 1024)

  const drafted = await run(
    request(root, [
      "draft",
      "--spec",
      generation.spec_path,
      "--generation",
      generation.generation_digest,
    ]),
  )
  expect(drafted.status).toBe("success")
  const draftDigest = (drafted.data as { draft_digest: string }).draft_digest
  const output = `${root}-large-generation-exchange`
  roots.push(output)
  const exported = await run(
    request(root, ["export-authoring", "--draft", draftDigest, "--output", output]),
  )
  expect(exported).toMatchObject({
    status: "success",
    data: { generation_digest: generation.generation_digest },
  })
})

it("refuses an external model tool before creating a draft", async () => {
  const { root, run } = await fixture()
  const result = await run(
    request(root, [
      "generate",
      "--context",
      "task.txt",
      "--tool",
      "/absolute/model-tool",
      "--model",
      "user-choice-1",
    ]),
  )
  expect(result).toMatchObject({
    status: "refused",
    data: { failure_code: "LOCAL_COMMAND_INPUT_INVALID" },
  })
  await expect(stat(join(root, ".goppi/evalset/draft"))).rejects.toMatchObject({ code: "ENOENT" })
})

it("refuses a provider outside OpenAI compatibility", async () => {
  const { root, run } = await fixture()
  const output = await run(
    request(
      root,
      compatibleArgs().map((item) => (item === "openai_compatible" ? "other_provider" : item)),
    ),
  )
  expect(output).toMatchObject({
    status: "refused",
    data: { failure_code: "LOCAL_COMMAND_INPUT_INVALID" },
  })
})

it("lets Goppi draw a private split salt for a generated curated evalset", async () => {
  const { root, spec } = await fixture()
  spec.classification = "curated_development"
  delete spec.split_policy.salt
  for (const item of spec.cases) {
    item.source = { kind: "manual", reference: `declared:${item.case_id}` }
  }
  const run = compatibleRun(spec)
  const generated = await run(request(root, compatibleArgs()))
  expect(generated.status).toBe("success")
  const data = generated.data as { spec_path: string; generation_digest: string }
  const drafted = await run(
    request(root, ["draft", "--spec", data.spec_path, "--generation", data.generation_digest]),
  )
  expect(drafted).toMatchObject({ status: "success", data: { split_salt_record: "created" } })
  const draftDigest = (drafted.data as { draft_digest: string }).draft_digest
  const stored = JSON.parse(
    await readFile(join(root, `.goppi/evalset/draft/${draftDigest.slice(7)}.json`), "utf8"),
  )
  expect(stored.split_salt_origin).toBe("csprng_generated")
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "goppi-generation-exchange-"))
  roots.push(root)
  const run = createLocalCommandPort({})
  const init = await run({
    ...request(root, ["example", "--scenario", "better"]),
    command: "init" as const,
  })
  const specPath = (init.data as { paths: { evalset_authoring: string } }).paths.evalset_authoring
  const spec = JSON.parse(await readFile(join(root, specPath), "utf8"))
  const explore = spec.cases.find(
    (item: { case_id: string }) => assignSplit(item.case_id, spec.split_policy) === "explore",
  )
  const confirm = spec.cases.find(
    (item: { case_id: string }) => assignSplit(item.case_id, spec.split_policy) === "confirm",
  )
  if (explore === undefined || confirm === undefined) throw new Error("fixture split incomplete")
  spec.cases = [explore, confirm]
  spec.cases[0].verifier_body = "PRIVATE_VERIFIER_CANARY"
  confirm.instruction = "PRIVATE_CONFIRM_CANARY"
  await writeFile(
    join(root, "task.txt"),
    "Assess a change to the user's task with two independent cases.",
  )
  await chmod(join(root, "task.txt"), 0o600)
  return { root, run, spec }
}

function request(root: string, args: readonly string[]) {
  return {
    schema: "goppi.command_request.v1" as const,
    command: "evalset" as const,
    args,
    format: "json" as const,
    host: { kind: "cli" as const, trusted: true, has_ui: false },
    system: { cwd: root, env: {}, node_version: "26.14.0", platform: process.platform },
  }
}
