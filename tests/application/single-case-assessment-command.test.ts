import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, describe, expect, it, vi } from "vitest"

import { ApplicationCommandResultSchema } from "../../src/application/command-contracts.js"
import { renderApplicationCommand } from "../../src/application/command-presentation.js"
import { initializeProject } from "../../src/application/init.js"
import { refuseLiveCommand } from "../../src/application/live-command.js"
import { createLocalCommandPort } from "../../src/application/live-execution/command.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import { runCli } from "../../src/cli/run.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { enrollProjectDataIdentity } from "../../src/project/project-identity-store.js"

const roots = new Set<string>()
const ASSESSMENT_ID = "reviewed-command-one"
const CASE_SPEC_PATH = ".goppi/authoring/reviewed-command-case.json"
const ANSWER_PATH = "answers/final-message.txt"

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })))
  roots.clear()
})

describe("reviewed one-case assessment CLI", () => {
  it("documents one prepare, review, execute, and show workflow without a version selector", async () => {
    const test = await fixture()

    const help = await test.invoke(["assessment", "--help"])

    expect(help.exit).toBe(0)
    expect(help.stdout).toContain("goppi assessment author --assessment")
    expect(help.stdout).toContain("goppi assessment prepare --case-spec")
    expect(help.stdout).toContain("goppi assessment review-material --assessment")
    expect(help.stdout).toContain("--include-private --human")
    expect(help.stdout).toContain("goppi assessment review --assessment <safe-id> --declaration")
    expect(help.stdout).toContain("goppi assessment execute --assessment")
    expect(help.stdout).toContain("goppi assessment show --assessment")
    expect(help.stdout).not.toMatch(/--(?:schema-)?version/u)
    expect(help.stdout).toContain("not sandboxed")
    expect(help.stdout).toContain("local filesystem and network access")
  })

  it("renders a refused assessment in human mode without treating it as malformed output", async () => {
    const test = await fixture()
    const refused = await test.invoke([
      "assessment",
      "show",
      "--assessment",
      "missing-assessment",
      "--human",
    ])
    expect(refused.exit).toBe(3)
    expect(refused.stderr).toBe("")
    expect(refused.stdout).toContain("OFFLINE_ASSESSMENT_NOT_FOUND")
  })

  it("distinguishes valid pending and reviewed prefixes from damaged evidence in show", async () => {
    const test = await fixture()
    const prepared = await prepare(test)
    expect(prepared.exit).toBe(0)

    const pending = await test.invoke([
      "assessment",
      "show",
      "--assessment",
      ASSESSMENT_ID,
      "--json-envelope",
    ])
    expect(pending).toMatchObject({
      exit: 3,
      result: {
        status: "refused",
        data: { failure_code: "OFFLINE_ASSESSMENT_PENDING_HUMAN_REVIEW" },
      },
    })
    expect(pending.result.data.remediation).toContain("human review")

    const declaration = await writeCompletedDeclaration(test, prepared)
    expect((await review(test, declaration)).exit).toBe(0)
    const ready = await test.invoke([
      "assessment",
      "show",
      "--assessment",
      ASSESSMENT_ID,
      "--json-envelope",
    ])
    expect(ready).toMatchObject({
      exit: 3,
      result: {
        status: "refused",
        data: { failure_code: "OFFLINE_ASSESSMENT_READY_NOT_EXECUTED" },
      },
    })
    expect(ready.result.data.remediation).toContain("execute")

    const damaged = await fixture()
    expect((await prepare(damaged)).exit).toBe(0)
    await rm(join(damaged.root, `.goppi/authoring/offline-assessment-review-${ASSESSMENT_ID}.json`))
    const corrupt = await damaged.invoke([
      "assessment",
      "show",
      "--assessment",
      ASSESSMENT_ID,
      "--json-envelope",
    ])
    expect(corrupt).toMatchObject({
      exit: 3,
      result: { data: { failure_code: "OFFLINE_ASSESSMENT_ARTIFACT_INVALID" } },
    })
  })

  it("keeps damaged prepared evidence invalid before execute", async () => {
    const damaged = await fixture()
    expect((await prepare(damaged)).exit).toBe(0)
    await rm(join(damaged.root, `.goppi/authoring/offline-assessment-review-${ASSESSMENT_ID}.json`))
    const invalid = await damaged.invoke([
      "assessment",
      "execute",
      "--assessment",
      ASSESSMENT_ID,
      "--json-envelope",
    ])
    expect(invalid).toMatchObject({
      exit: 3,
      result: { data: { failure_code: "OFFLINE_ASSESSMENT_ARTIFACT_INVALID" } },
    })
    await expect(readdir(join(damaged.root, ".goppi/native-attempts"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    expect(damaged.resolveCredential).not.toHaveBeenCalled()
  })

  it("classifies a missing non-manual source reference as author input", async () => {
    const test = await fixture()
    const missingReference = await test.invoke([
      "assessment",
      "author",
      "--assessment",
      "missing-reference",
      "--instruction",
      "missing/instruction.txt",
      "--private-material",
      "missing/private.txt",
      "--verifier",
      "missing/verifier.cjs",
      "--control-pass",
      "missing/pass.txt",
      "--control-fail",
      "missing/fail.txt",
      "--answer",
      "missing/answer.txt",
      "--source-kind",
      "synthetic",
      "--json-envelope",
    ])
    expect(missingReference).toMatchObject({
      exit: 3,
      result: { status: "refused", code: "COMMAND_INPUT_INVALID" },
    })
    expect(missingReference.result.data.remediation).toContain("--source-reference")
  })

  it("authors explicit component files into a safe pending review without executing", async () => {
    const test = await fixture()
    const caseSpec = JSON.parse(await readFile(join(test.root, CASE_SPEC_PATH), "utf8")) as {
      verifier: { verifier_body: string }
      cases: Array<{
        instruction: string
        private_material: string
        controls: Array<{ assistant_output: string }>
      }>
    }
    const oneCase = caseSpec.cases[0]
    if (oneCase === undefined) throw new Error("fixture case missing")
    const componentFiles = [
      ["cases/instruction.txt", oneCase.instruction],
      ["cases/private-material.txt", oneCase.private_material],
      ["cases/verifier.cjs", caseSpec.verifier.verifier_body],
      ["cases/correct.txt", oneCase.controls[0]?.assistant_output ?? ""],
      ["cases/incorrect.txt", oneCase.controls[1]?.assistant_output ?? ""],
    ] as const
    for (const [path, content] of componentFiles) await writePrivate(join(test.root, path), content)

    const args = [
      "assessment",
      "author",
      "--assessment",
      ASSESSMENT_ID,
      "--instruction",
      "cases/instruction.txt",
      "--private-material",
      "cases/private-material.txt",
      "--verifier",
      "cases/verifier.cjs",
      "--control-pass",
      "cases/correct.txt",
      "--control-fail",
      "cases/incorrect.txt",
      "--answer",
      ANSWER_PATH,
      "--family",
      "reviewed-fixture",
      "--source-kind",
      "synthetic",
      "--source-reference",
      "fixture/case-one",
    ]
    const authored = await test.invoke([...args, "--json-envelope"])
    expect(authored).toMatchObject({
      exit: 0,
      result: {
        status: "success",
        data: {
          schema: "goppi.reviewed_answer_assessment_authoring_command.v1",
          action: "author",
          state: "pending_human_review",
          assessment_id: ASSESSMENT_ID,
          ready_for_assessment: false,
          assessment_started: false,
          verifier_process_starts: 0,
          model_or_provider_calls: 0,
          producer_claim: { id: "unknown", version: "unverified" },
          next_action: "human_private_review_out_of_band",
        },
      },
    })
    expect(authored.result.data.case_spec_path).toMatch(
      /^\.goppi\/authoring\/case-inventory-authored-[a-f0-9]{64}\.json$/u,
    )
    for (const privateValue of [
      oneCase.private_material,
      caseSpec.verifier.verifier_body,
      oneCase.controls[0]?.assistant_output,
      "private_capture_digest",
      "fixture/case-one",
      "review-material --assessment",
    ]) {
      if (privateValue !== undefined)
        expect(JSON.stringify(authored.result)).not.toContain(privateValue)
    }
    const human = await test.invoke([...args, "--human"])
    expect(human.exit).toBe(0)
    expect(human.stdout).toContain("pending human review")
    expect(human.stdout).toContain("separate local terminal")
    expect(human.stdout).not.toContain("private expected material")
    await expect(readdir(join(test.root, ".goppi/native-attempts"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    expect(test.resolveCredential).not.toHaveBeenCalled()
  })

  it("escapes terminal and bidi controls in exact private review strings", async () => {
    const test = await fixture()
    await writePrivate(join(test.root, ANSWER_PATH), "answer\u009b31m\u202espoof")
    const prepared = await prepare(test)
    expect(prepared.exit).toBe(0)

    const material = await test.invoke([
      "assessment",
      "review-material",
      "--assessment",
      ASSESSMENT_ID,
      "--include-private",
      "--human",
    ])
    expect(material.exit).toBe(0)
    expect(material.stdout).toContain("answer\\u009b31m\\u202espoof")
    expect(material.stdout).not.toContain("\u009b")
    expect(material.stdout).not.toContain("\u202e")
  })

  it("prepares, records a human declaration, executes 3 starts, replays 0, and shows 0", async () => {
    const test = await fixture()

    const prepared = await test.invoke([
      "assessment",
      "prepare",
      "--case-spec",
      CASE_SPEC_PATH,
      "--answer",
      ANSWER_PATH,
      "--assessment",
      ASSESSMENT_ID,
      "--json-envelope",
    ])
    expect(prepared).toMatchObject({
      exit: 0,
      result: {
        command: "assessment",
        status: "success",
        data: {
          action: "prepare",
          state: "pending_human_review",
          declaration_template_path: `.goppi/authoring/offline-assessment-declaration-${ASSESSMENT_ID}.json`,
          ready_for_assessment: false,
          assessment_started: false,
          verifier_process_starts: 0,
          model_or_provider_calls: 0,
          producer_claim: { id: "unknown", version: "unverified" },
        },
      },
    })
    const preparedHuman = renderApplicationCommand(
      ApplicationCommandResultSchema.parse(prepared.result),
    )
    expect(preparedHuman).toContain("State: pending human review")
    expect(preparedHuman).toContain("Review material covers:")
    expect(preparedHuman).not.toContain("This answer review declared:")
    expect(preparedHuman).toContain("Private declaration template:")
    expect(preparedHuman).toContain("Next: goppi assessment review-material")
    expect(JSON.stringify(prepared.result)).not.toContain("private_capture_digest")
    await expect(readdir(join(test.root, ".goppi/native-attempts"))).rejects.toMatchObject({
      code: "ENOENT",
    })

    const materialWithoutOptIn = await test.invoke([
      "assessment",
      "review-material",
      "--assessment",
      ASSESSMENT_ID,
      "--json-envelope",
    ])
    expect(materialWithoutOptIn).toMatchObject({
      exit: 3,
      result: { status: "refused", code: "COMMAND_INPUT_INVALID" },
    })
    const materialJson = await test.invoke([
      "assessment",
      "review-material",
      "--assessment",
      ASSESSMENT_ID,
      "--include-private",
      "--json-envelope",
    ])
    expect(materialJson).toMatchObject({
      exit: 3,
      result: { status: "refused", code: "COMMAND_INPUT_INVALID" },
    })
    const material = await test.invoke([
      "assessment",
      "review-material",
      "--assessment",
      ASSESSMENT_ID,
      "--include-private",
      "--human",
    ])
    expect(material.exit).toBe(0)
    expect(material.stdout).toContain("PRIVATE HUMAN REVIEW MATERIAL")
    expect(material.stdout).toContain(
      'Instruction (exact JSON string): "Return the reviewed answer."',
    )
    expect(material.stdout).toContain(
      'Private material (exact JSON string): "private expected material\\n"',
    )
    expect(material.stdout).toContain("reviewed-command-verifier")
    expect(material.stdout).toContain("not sandboxed")
    expect(material.stdout).toContain("local files and networks")
    expect(material.stdout).toContain(
      'Selected answer text (exact JSON string): "subject answer\\n\\u0000tail"',
    )

    const declarationPath = await writeCompletedDeclaration(test, prepared)
    const reviewed = await test.invoke([
      "assessment",
      "review",
      "--assessment",
      ASSESSMENT_ID,
      "--declaration",
      declarationPath,
      "--json-envelope",
    ])
    expect(reviewed).toMatchObject({
      exit: 0,
      result: {
        status: "success",
        data: {
          action: "review",
          state: "ready_for_assessment",
          review_authority: "operator_declaration_unverified_identity",
          reviewer_id: "reviewer-one",
          subject_answer_seen_before_decision: true,
          external_exposure: "unknown",
          verifier_process_starts: 0,
          model_or_provider_calls: 0,
        },
      },
    })
    const reviewedHuman = renderApplicationCommand(
      ApplicationCommandResultSchema.parse(reviewed.result),
    )
    expect(reviewedHuman).toContain("State: ready for assessment")
    expect(reviewedHuman).toContain("This answer review declared:")
    expect(reviewedHuman).toContain("External exposure: unknown")
    expect(reviewedHuman).toContain("Verifier authority acknowledged")
    expect(reviewedHuman).toContain("Next: goppi assessment execute")
    for (const privateValue of [
      "private_capture_digest",
      "inventory_review_digest",
      "input_binding_digest",
      "reviewed_spec_digest",
      "private expected material",
      "reviewed verifier source",
      "subject answer",
    ])
      expect(JSON.stringify(reviewed.result)).not.toContain(privateValue)
    await expect(readdir(join(test.root, ".goppi/native-attempts"))).rejects.toMatchObject({
      code: "ENOENT",
    })

    const reviewRetry = await test.invoke([
      "assessment",
      "review",
      "--assessment",
      ASSESSMENT_ID,
      "--declaration",
      declarationPath,
      "--json-envelope",
    ])
    expect(reviewRetry).toMatchObject({
      exit: 0,
      result: {
        data: {
          ...reviewed.result.data,
          case_review: { ...reviewed.result.data.case_review, reused: true },
        },
      },
    })

    const executed = await test.invoke([
      "assessment",
      "execute",
      "--assessment",
      ASSESSMENT_ID,
      "--json-envelope",
    ])
    expect(executed).toMatchObject({
      exit: 0,
      result: {
        status: "success",
        data: {
          invocation: {
            mode: "new_assessment",
            verifier_process_starts: {
              observed: 3,
              observed_not_started: 0,
              unresolved: 0,
              completeness: "complete",
            },
          },
          assessment: {
            assessment_id: ASSESSMENT_ID,
            view_state: "terminal",
            terminal_status: "complete",
            producer_execution_authenticated: false,
            goppi_model_or_provider_port_called: false,
            credential_resolver_called: false,
          },
        },
      },
    })
    expect(JSON.stringify(executed.result)).not.toContain("private_capture_digest")
    expect(JSON.stringify(executed.result)).not.toContain("private expected material")

    const replayed = await test.invoke([
      "assessment",
      "execute",
      "--assessment",
      ASSESSMENT_ID,
      "--json-envelope",
    ])
    expect(replayed).toMatchObject({
      exit: 0,
      result: {
        data: {
          invocation: {
            mode: "completed_replay",
            verifier_process_starts: { observed: 0, observed_not_started: 0, unresolved: 0 },
          },
        },
      },
    })
    const executeHuman = await test.invoke([
      "assessment",
      "execute",
      "--assessment",
      ASSESSMENT_ID,
      "--human",
    ])
    expect(executeHuman.stdout).toContain(
      "Review authority: operator_declaration_unverified_identity; reviewer_identity_authenticated: false.",
    )

    const shown = await test.invoke([
      "assessment",
      "show",
      "--assessment",
      ASSESSMENT_ID,
      "--human",
    ])
    expect(shown.exit).toBe(0)
    expect(shown.stdout).toContain("started 0 local verifier processes")
    expect(shown.stdout).toContain("Human review is required")
    expect(shown.stdout).toContain(
      "Review authority: operator_declaration_unverified_identity; reviewer_identity_authenticated: false.",
    )
    expect(shown.stdout).not.toContain("private expected material")
    expect(shown.stdout).not.toContain("reviewed verifier source")
    expect(shown.stdout).not.toContain("subject answer")
    const inventoryRoot = join(test.root, ".goppi/case-inventory/by-id/reviewed-command-inventory")
    const assessmentRoot = join(test.root, ".goppi/offline-assessments", ASSESSMENT_ID)
    const privateClosure = JSON.parse(await readFile(join(inventoryRoot, "private.json"), "utf8"))
    const inventoryReview = JSON.parse(await readFile(join(inventoryRoot, "review.json"), "utf8"))
    const privateCapture = JSON.parse(
      await readFile(join(assessmentRoot, "private-capture.json"), "utf8"),
    )
    const inputBinding = JSON.parse(
      await readFile(join(assessmentRoot, "input-binding.json"), "utf8"),
    )
    const ordinaryOutput = JSON.stringify([
      prepared.result,
      reviewed.result,
      executed.result,
      replayed.result,
      executeHuman.stdout,
      shown.stdout,
    ])
    for (const candidateComputedValue of [
      privateClosure.content_digest,
      privateClosure.verifier.source_digest,
      inventoryReview.content_digest,
      privateCapture.content_digest,
      privateCapture.raw_sha256,
      privateCapture.decoded_string_identity,
      inputBinding.content_digest,
    ])
      expect(ordinaryOutput).not.toContain(candidateComputedValue)
    expect(test.resolveCredential).not.toHaveBeenCalled()
  }, 30_000)

  it("keeps a prepared assessment pending until the explicit review declaration", async () => {
    const test = await fixture()
    await prepare(test)

    const refused = await test.invoke([
      "assessment",
      "execute",
      "--assessment",
      ASSESSMENT_ID,
      "--json-envelope",
    ])

    expect(refused).toMatchObject({
      exit: 3,
      result: {
        status: "refused",
        code: "COMMAND_FAILED",
        data: { failure_code: "OFFLINE_ASSESSMENT_PENDING_HUMAN_REVIEW" },
      },
    })
    expect(refused.result.data.remediation).toContain("human review")
    await expect(readdir(join(test.root, ".goppi/native-attempts"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    expect(test.resolveCredential).not.toHaveBeenCalled()
  })

  it("shows a reused case review and requires only this answer's new review facts", async () => {
    const test = await fixture()
    const first = await prepare(test)
    const firstDeclaration = await writeCompletedDeclaration(test, first)
    const firstReview = await review(test, firstDeclaration)
    expect(firstReview.exit).toBe(0)

    const secondId = "reviewed-command-two"
    const secondAnswer = "answers/second.txt"
    await writePrivate(join(test.root, secondAnswer), "second answer\n")
    const prepared = await test.invoke([
      "assessment",
      "prepare",
      "--case-spec",
      CASE_SPEC_PATH,
      "--answer",
      secondAnswer,
      "--assessment",
      secondId,
      "--json-envelope",
    ])
    expect(prepared.exit).toBe(0)
    const packet = await test.invoke([
      "assessment",
      "review-material",
      "--assessment",
      secondId,
      "--include-private",
      "--human",
    ])
    expect(packet.stdout).toContain("Existing case review: reviewer-one")
    expect(packet.stdout).toContain("This is the case review, not this answer's review")
    const declarationPath = await writeCompletedDeclaration(test, prepared, {
      reviewer_id: "reviewer-two",
      reviewed_at: "2026-11-03T02:00:00.000Z",
      instructions_and_private_material_reviewed: false,
      controls_reviewed: false,
      verifier_source_reviewed: false,
      source_claims_reviewed: false,
    })
    const secondReview = await test.invoke([
      "assessment",
      "review",
      "--assessment",
      secondId,
      "--declaration",
      declarationPath,
      "--json-envelope",
    ])
    expect(secondReview).toMatchObject({
      exit: 0,
      result: {
        data: {
          reviewer_id: "reviewer-two",
          case_review: { reused: true, reviewer_id: "reviewer-one" },
          review_scope: [
            "source_and_mapping",
            "resources",
            "producer_claim",
            "verifier_reference",
            "control_references",
            "trusted_local_verifier_filesystem_and_network_access",
          ],
        },
      },
    })
  })

  it.each([
    ["malformed", "{", 1, undefined, "LOCAL_COMMAND_INPUT_INVALID"],
    ["scalar", "7", 1, undefined, "LOCAL_COMMAND_INPUT_INVALID"],
    ["multiple cases", undefined, 2, undefined, "ASSESSMENT_CASE_COUNT_UNSUPPORTED"],
    ["scalar verifier", undefined, 1, "scalar", "ASSESSMENT_OUTCOME_UNSUPPORTED"],
  ] as const)(
    "refuses a %s case spec before assessment or process publication",
    async (_name, raw, caseCount, outcome, failureCode) => {
      const test = await fixture({ caseCount, ...(outcome === undefined ? {} : { outcome }) })
      if (raw !== undefined) await writePrivate(join(test.root, CASE_SPEC_PATH), raw)

      const refused = await prepare(test)

      expect(refused).toMatchObject({
        exit: 3,
        result: {
          status: "refused",
          code:
            failureCode === "LOCAL_COMMAND_INPUT_INVALID"
              ? "COMMAND_INPUT_INVALID"
              : "COMMAND_FAILED",
          data: { failure_code: failureCode },
        },
      })
      await expect(
        stat(join(test.root, ".goppi/offline-assessments", ASSESSMENT_ID)),
      ).rejects.toMatchObject({ code: "ENOENT" })
      await expect(readdir(join(test.root, ".goppi/native-attempts"))).rejects.toMatchObject({
        code: "ENOENT",
      })
      expect(test.resolveCredential).not.toHaveBeenCalled()
    },
  )

  it.each(["verifier_body", "private_material", "assistant_output", "pretty_json"] as const)(
    "refuses ambiguous %s case-spec bytes before creating local authority",
    async (field) => {
      const test = await fixture()
      const path = join(test.root, CASE_SPEC_PATH)
      const canonical = await readFile(path, "utf8")
      const altered =
        field === "pretty_json"
          ? `${JSON.stringify(JSON.parse(canonical), null, 2)}\n`
          : canonical.replace(`"${field}":`, `"${field}":"reviewed safe",` + `"${field}":`)
      await writePrivate(path, altered)

      const refused = await prepare(test)

      expect(refused).toMatchObject({
        exit: 3,
        result: { status: "refused", code: "COMMAND_INPUT_INVALID" },
      })
      await expect(stat(join(test.root, ".goppi/local-integrity/key.json"))).rejects.toMatchObject({
        code: "ENOENT",
      })
      await expect(
        stat(join(test.root, ".goppi/offline-assessments", ASSESSMENT_ID)),
      ).rejects.toMatchObject({
        code: "ENOENT",
      })
      await expect(readdir(join(test.root, ".goppi/native-attempts"))).rejects.toMatchObject({
        code: "ENOENT",
      })
    },
  )

  it("rejects pending, partial, and duplicate-key declarations before accepting explicit facts", async () => {
    const test = await fixture()
    const prepared = await prepare(test)
    const declarationPath = declarationPathFrom(prepared)

    const pending = await review(test, declarationPath)
    expect(pending).toMatchObject({
      exit: 3,
      result: { status: "refused", code: "COMMAND_INPUT_INVALID" },
    })

    await writeCompletedDeclaration(test, prepared, { controls_reviewed: false })
    const partial = await review(test, declarationPath)
    expect(partial).toMatchObject({
      exit: 3,
      result: {
        status: "refused",
        code: "COMMAND_FAILED",
        data: { failure_code: "REVIEWED_PREPARATION_CASE_REVIEW_REQUIRED" },
      },
    })

    await writeCompletedDeclaration(test, prepared, {
      trusted_local_verifier_filesystem_and_network_access_acknowledged: false,
    })
    const unacknowledgedAuthority = await review(test, declarationPath)
    expect(unacknowledgedAuthority).toMatchObject({
      exit: 3,
      result: { status: "refused", code: "COMMAND_INPUT_INVALID" },
    })
    await expect(
      stat(join(test.root, ".goppi/case-inventory/by-id/reviewed-command-inventory/review.json")),
    ).rejects.toMatchObject({ code: "ENOENT" })

    await writeCompletedDeclaration(test, prepared)
    const completeBytes = await readFile(join(test.root, declarationPath), "utf8")
    await writePrivate(
      join(test.root, declarationPath),
      completeBytes.replace('"approved":true', '"approved":false,"approved":true'),
    )
    const duplicate = await review(test, declarationPath)
    expect(duplicate).toMatchObject({
      exit: 3,
      result: { status: "refused", code: "COMMAND_INPUT_INVALID" },
    })
    await expect(
      stat(join(test.root, ".goppi/offline-assessments", ASSESSMENT_ID, "reviewed-spec.json")),
    ).rejects.toMatchObject({ code: "ENOENT" })

    await writeCompletedDeclaration(test, prepared)
    const accepted = await review(test, declarationPath)
    expect(accepted).toMatchObject({
      exit: 0,
      result: {
        data: { reviewer_id: "reviewer-one", reviewed_at: "2026-11-03T01:00:00.000Z" },
      },
    })
  })

  it("preserves spaced Hangul paths from answer selection through exchange verification", async () => {
    const test = await fixture()
    const input = "합성 자료"
    const name = "최종 답안.txt"
    const selected = join(input, name.normalize("NFD"))
    const other = join(input, name)
    await writePrivate(join(test.root, selected), "합성 답안 하나")
    // Some filesystems resolve both spellings to the same entry.
    let distinct = true
    try {
      await writeFile(join(test.root, other), "합성 답안 둘", { flag: "wx", mode: 0o600 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      distinct = false
    }

    const prepared = await prepare(test, selected)
    expect(prepared.exit).toBe(0)
    const declaration = await writeCompletedDeclaration(test, prepared)
    expect((await review(test, declaration)).exit).toBe(0)
    const executed = await test.invoke([
      "assessment",
      "execute",
      "--assessment",
      ASSESSMENT_ID,
      "--json-envelope",
    ])
    expect(executed.exit).toBe(0)

    const parent = await mkdtemp(join(tmpdir(), "합성 결과-"))
    roots.add(parent)
    const output = join(parent, "평가 결과".normalize("NFD"))
    const salt = join(parent, "원본 확인")
    const exportTo = (target: string, saltPath: string) =>
      test.invoke([
        "assessment",
        "export",
        "--assessment",
        ASSESSMENT_ID,
        "--output",
        target,
        "--source-salt-output",
        saltPath,
        "--json-envelope",
      ])
    expect(await exportTo(output, salt)).toMatchObject({ exit: 0 })
    const verify = (path: string) =>
      test.invoke([
        "assessment",
        "verify-exchange",
        "--input",
        output,
        "--source",
        join(test.root, path),
        "--source-salt",
        salt,
        "--json-envelope",
      ])
    expect(await verify(selected)).toMatchObject({
      exit: 0,
      result: { data: { source_check: "matched_source_commitment" } },
    })
    if (distinct) {
      expect(await verify(other)).toMatchObject({
        exit: 3,
        result: { data: { failure_code: "REVIEWED_ANSWER_VERIFY_SOURCE_MISMATCH" } },
      })
      expect(await readFile(join(test.root, other), "utf8")).toBe("합성 답안 둘")
    }
    expect(await readFile(join(test.root, selected), "utf8")).toBe("합성 답안 하나")

    const manifest = join(output, "manifest.json")
    const before = await readFile(manifest)
    const composed = join(parent, "평가 결과")
    if (distinct) {
      expect(await exportTo(composed, join(parent, "두 번째 원본 확인"))).toMatchObject({ exit: 0 })
      expect(await readFile(join(composed, "manifest.json"))).not.toEqual(before)
    }
    expect(
      await exportTo(distinct ? output : composed, join(parent, "새 원본 확인")),
    ).toMatchObject({
      exit: 3,
      result: { data: { failure_code: "REVIEWED_ANSWER_EXPORT_OUTPUT_INVALID" } },
    })
    expect(await readFile(manifest)).toEqual(before)
  }, 30_000)

  it("refuses legacy export and comparison for reviewed evidence without publishing output", async () => {
    const test = await fixture()
    const prepared = await prepare(test)
    const declarationPath = await writeCompletedDeclaration(test, prepared)
    await test.invoke([
      "assessment",
      "review",
      "--assessment",
      ASSESSMENT_ID,
      "--declaration",
      declarationPath,
      "--json-envelope",
    ])
    await test.invoke(["assessment", "execute", "--assessment", ASSESSMENT_ID, "--json-envelope"])
    const output = join(dirname(test.root), `${ASSESSMENT_ID}-unsupported-export`)
    await rm(output, { recursive: true, force: true })

    const exported = await test.invoke([
      "evalset",
      "export-assessment",
      "--assessment",
      ASSESSMENT_ID,
      "--output",
      output,
      "--json-envelope",
    ])
    const compared = await test.invoke([
      "evalset",
      "compare-assessments",
      "--baseline",
      ASSESSMENT_ID,
      "--candidate",
      ASSESSMENT_ID,
      "--json-envelope",
    ])

    expect(exported).toMatchObject({
      exit: 3,
      result: {
        status: "refused",
        code: "COMMAND_FAILED",
        data: { failure_code: "ASSESSMENT_EXPORT_UNSUPPORTED" },
      },
    })
    expect(compared).toMatchObject({
      exit: 3,
      result: {
        status: "refused",
        code: "COMMAND_FAILED",
        data: { failure_code: "ASSESSMENT_COMPARISON_UNSUPPORTED" },
      },
    })
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" })
  }, 30_000)

  it("keeps the assessment integrity diagnostic when comparison reads damaged reviewed evidence", async () => {
    const test = await fixture()
    const prepared = await prepare(test)
    const declarationPath = await writeCompletedDeclaration(test, prepared)
    await review(test, declarationPath)
    const executed = await test.invoke([
      "assessment",
      "execute",
      "--assessment",
      ASSESSMENT_ID,
      "--json-envelope",
    ])
    expect(executed).toMatchObject({ exit: 0, result: { status: "success" } })
    const attemptsBefore = await readdir(join(test.root, ".goppi/native-attempts"))
    await writePrivate(
      join(test.root, ".goppi/offline-assessments", ASSESSMENT_ID, "input-binding.json"),
      '{"tampered":true}\n',
    )

    const compared = await test.invoke([
      "evalset",
      "compare-assessments",
      "--baseline",
      ASSESSMENT_ID,
      "--candidate",
      ASSESSMENT_ID,
      "--json-envelope",
    ])
    expect(compared).toMatchObject({
      exit: 3,
      result: {
        status: "refused",
        code: "COMMAND_FAILED",
        data: { failure_code: "OFFLINE_ASSESSMENT_ARTIFACT_INVALID" },
      },
    })
    expect(await readdir(join(test.root, ".goppi/native-attempts"))).toEqual(attemptsBefore)
  }, 30_000)
})

async function prepare(test: Awaited<ReturnType<typeof fixture>>, answer = ANSWER_PATH) {
  return test.invoke([
    "assessment",
    "prepare",
    "--case-spec",
    CASE_SPEC_PATH,
    "--answer",
    answer,
    "--assessment",
    ASSESSMENT_ID,
    "--json-envelope",
  ])
}

async function review(test: Awaited<ReturnType<typeof fixture>>, declarationPath: string) {
  return test.invoke([
    "assessment",
    "review",
    "--assessment",
    ASSESSMENT_ID,
    "--declaration",
    declarationPath,
    "--json-envelope",
  ])
}

function declarationPathFrom(prepared: Awaited<ReturnType<typeof prepare>>): string {
  return (prepared.result as { data: { declaration_template_path: string } }).data
    .declaration_template_path
}

async function writeCompletedDeclaration(
  test: Awaited<ReturnType<typeof fixture>>,
  prepared: Awaited<ReturnType<typeof prepare>>,
  overrides: Readonly<Record<string, unknown>> = {},
): Promise<string> {
  const declarationPath = declarationPathFrom(prepared)
  const template = JSON.parse(await readFile(join(test.root, declarationPath), "utf8")) as Record<
    string,
    unknown
  >
  const declaration = {
    ...template,
    reviewer_id: "reviewer-one",
    reviewed_at: "2026-11-03T01:00:00.000Z",
    approved: true,
    instructions_and_private_material_reviewed: true,
    controls_reviewed: true,
    verifier_source_reviewed: true,
    source_claims_reviewed: true,
    source_and_mapping_reviewed: true,
    resources_reviewed: true,
    producer_claim_reviewed: true,
    verifier_reference_reviewed: true,
    control_references_reviewed: true,
    trusted_local_verifier_filesystem_and_network_access_acknowledged: true,
    subject_answer_seen_before_decision: true,
    external_exposure: "unknown",
    ...overrides,
  }
  await writePrivate(join(test.root, declarationPath), `${canonicalJson(declaration)}\n`)
  return declarationPath
}

async function fixture(options: { caseCount?: 1 | 2; outcome?: "binary" | "scalar" } = {}) {
  const root = await mkdtemp(join(tmpdir(), "goppi-assessment-command-"))
  roots.add(root)
  await mkdir(join(root, "harness"), { recursive: true })
  await writeFile(join(root, "harness/system-prompt.md"), "assessment command fixture\n")
  await initializeProject(root, "./harness")
  await enrollProjectDataIdentity(root)
  await writePrivate(join(root, ANSWER_PATH), "subject answer\n\0tail")
  const verifierBody = await readFile(
    fileURLToPath(
      new URL("./offline-assessment/fixtures/single-case-verifier.cjs", import.meta.url),
    ),
    "utf8",
  )
  const oneCase = {
    case_id: "case-one",
    family: "reviewed-fixture",
    source_group: null,
    source: { kind: "synthetic", reference: "fixture/case-one" },
    instruction: "Return the reviewed answer.",
    private_material: "private expected material\n",
    controls: [
      {
        control_id: "control-correct",
        assistant_output: "known correct\n",
        expected_binary: true,
      },
      {
        control_id: "control-wrong",
        assistant_output: "known wrong\n",
        expected_binary: false,
      },
    ],
  }
  await writePrivate(
    join(root, CASE_SPEC_PATH),
    `${canonicalJson({
      schema: "goppi.case_inventory_authoring_spec.v1",
      inventory_id: "reviewed-command-inventory",
      created_at: "2026-11-03T00:00:00.000Z",
      classification: "synthetic_fixture",
      verifier: {
        verifier_id: "reviewed-command-verifier",
        outcome: options.outcome ?? "binary",
        protocol: "json_stdio_assessment_v1",
        verifier_body: verifierBody,
      },
      cases:
        options.caseCount === 2
          ? [
              oneCase,
              {
                ...oneCase,
                case_id: "case-two",
                controls: oneCase.controls.map((control) => ({
                  ...control,
                  control_id: `${control.control_id}-two`,
                })),
              },
            ]
          : [oneCase],
    })}\n`,
  )
  const resolveCredential = vi.fn(async () => {
    throw new Error("credential resolver must not be called")
  })
  const execute = createApplicationCommandService({
    executeLiveCommand: refuseLiveCommand,
    executeLocalCommand: createLocalCommandPort({ resolveCredential }),
  })
  const invoke = async (argv: readonly string[]) => {
    let stdout = ""
    let stderr = ""
    const exit = await runCli(
      argv,
      {
        cwd: root,
        env: {},
        platform: process.platform,
        nodeVersion: process.versions.node,
        stdout: (text) => {
          stdout += text
        },
        stderr: (text) => {
          stderr += text
        },
      },
      execute,
    )
    return { exit, stdout, stderr, result: stdout.startsWith("{") ? JSON.parse(stdout) : null }
  }
  return { root, invoke, resolveCredential }
}

async function writePrivate(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeFile(path, content, { mode: 0o600 })
  await chmod(path, 0o600)
}
