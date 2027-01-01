import { randomUUID } from "node:crypto"
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"
import { z } from "zod"

import type { ApplicationCommandRequest } from "../../../src/application/command-contracts.js"
import { refuseLiveCommand } from "../../../src/application/live-command.js"
import { createLocalDockerCommandPort } from "../../../src/application/live-execution/command.js"
import { loadLocalDockerCyclePlan } from "../../../src/application/live-execution/plan.js"
import { createApplicationCommandService } from "../../../src/application/orchestration/command-service.js"
import { runCli } from "../../../src/cli/run.js"
import { assignSplit } from "../../../src/evalset/split.js"
import type { SplitPolicy } from "../../../src/evalset/types.js"
import { temporaryDirectory } from "../../support/temporary-directory.js"
import {
  createHistoricalLocalRunReservation,
  publishHistoricalLocalRunReservation,
} from "./historical-run-artifacts.js"

const NODE_IMAGE = "node@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e"
const NO_CHANGE_WITH_12 =
  "If no held-out pair changes and no outcome is missing, goppi can say at most: not worse by more than 18.4 percentage points. This plan allows a drop of 10 percentage points (non_inferiority_margin), so 12 held-out cases with equal results cannot pass the non-inferiority criterion. For this margin, goppi's rule needs at least 25 such cases. With better results, 12 cases can be enough."

describe("local Docker command port", () => {
  it("refuses unsupported Node through CLI before example writes or credentials", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-example-node-refusal-"))
    const original = Object.getOwnPropertyDescriptor(process.versions, "node")
    const resolveCredential = vi.fn(async () => ({ EXAMPLE_PROVIDER_API_KEY: "must-not-be-read" }))
    const execute = createApplicationCommandService({
      executeLiveCommand: refuseLiveCommand,
      executeLocalCommand: createLocalDockerCommandPort({ resolveCredential }),
    })
    try {
      Object.defineProperty(process.versions, "node", { value: "25.2.0", configurable: true })
      for (const format of ["--json-envelope", "--human"]) {
        let output = ""
        const exit = await runCli(
          ["init", "example", "--scenario", "better", format],
          {
            cwd: root,
            env: {},
            platform: process.platform,
            nodeVersion: "25.2.0",
            stdout: (text) => {
              output += text
            },
            stderr: () => {},
          },
          execute,
        )
        expect(exit).toBe(3)
        if (format === "--json-envelope") {
          expect(JSON.parse(output)).toMatchObject({
            status: "refused",
            code: "COMMAND_FAILED",
            data: {
              failure_code: "NODE_VERSION_UNSUPPORTED",
              remediation: expect.stringContaining("Use Node.js 24.x or 26.x (26.15.1 or later)"),
            },
          })
        } else {
          expect(output).toContain("NODE_VERSION_UNSUPPORTED")
          expect(output).toContain("Use Node.js 24.x or 26.x (26.15.1 or later)")
        }
        expect(output).not.toContain(root)
        expect(await readdir(root)).toEqual([])
      }
      expect(resolveCredential).not.toHaveBeenCalled()
    } finally {
      if (original !== undefined) Object.defineProperty(process.versions, "node", original)
      await rm(root, { recursive: true, force: true })
    }
  })

  it("runs explicit authoring, approval, import, and plan sealing without resolving credentials", async () => {
    const root = await temporaryDirectory("goppi-local-command-")
    const docker = await fakeDocker(root)
    const resolveCredential = vi.fn(async () => ({ EXAMPLE_PROVIDER_API_KEY: "must-not-be-read" }))
    const execute = createLocalDockerCommandPort({ resolveCredential, dockerExecutable: docker })

    const initialized = await execute(request(root, "init", ["example", "--scenario", "better"]))
    expect(initialized).toMatchObject({
      status: "success",
      data: { schema: "goppi.local_command_output.v1", action: "init_example" },
    })
    const paths = LocalPathsSchema.parse(initialized.data).paths
    const evalsetPath = paths.evalset_authoring
    const approvalPath = paths.evalset_approval
    const proposalPath = paths.proposal_import
    const planPath = paths.docker_plan_authoring

    const drafted = await execute(request(root, "evalset", ["draft", "--spec", evalsetPath]))
    expect(drafted).toMatchObject({
      status: "success",
      data: { action: "evalset_draft", alias: "synthetic-local-better-v1" },
    })
    const approvalTemplate = JSON.parse(await readFile(join(root, approvalPath), "utf8"))
    const evalsetSpec = JSON.parse(await readFile(join(root, evalsetPath), "utf8"))
    await writeFile(
      join(root, approvalPath),
      JSON.stringify({
        ...approvalTemplate,
        reviewer_id: "local-human-reviewer",
        decided_at: "2026-09-10T02:00:00Z",
        leakage_checklist: {
          no_solution_diffs: true,
          no_hidden_verifier_in_authoring: true,
          split_fixed_before_candidate_results: true,
          private_confirm_separated: true,
        },
        case_ids: evalsetSpec.cases.map((evalCase: { case_id: string }) => evalCase.case_id),
      }),
      "utf8",
    )
    const approved = await execute(
      request(root, "evalset", [
        "approve",
        "--draft",
        "synthetic-local-better-v1",
        "--spec",
        approvalPath,
      ]),
    )
    expect(approved).toMatchObject({
      status: "success",
      data: { action: "evalset_approve", decision: "approved" },
    })

    const proposal = await execute(request(root, "propose", ["import", "--spec", proposalPath]))
    expect(proposal).toMatchObject({
      status: "success",
      data: {
        action: "proposal_import",
        alias: "synthetic-local-better-proposal-v1",
        next_command: "goppi config plan seal --spec <plan-spec>",
      },
    })
    const plan = await execute(request(root, "config", ["docker-plan", "seal", "--spec", planPath]))
    expect(plan).toMatchObject({
      status: "success",
      data: {
        action: "docker_plan_seal",
        alias: "synthetic-local-better-proposal-v1-plan",
        runner_image: NODE_IMAGE,
        verifier_image: NODE_IMAGE,
        model_contacted: false,
      },
    })
    const resealed = await execute(
      request(root, "config", ["docker-plan", "seal", "--spec", planPath]),
    )
    expect(resealed).toEqual(plan)
    // The example uses measurement policy v2 with 12 cases per stage.
    expect(plan.data).toHaveProperty("limitations", [
      NO_CHANGE_WITH_12,
      "A criterion can pass by chance more often than the 5% that this plan allows (alpha). Improvement can pass only if the run ends with 12 complete pairs from its 12 held-in cases. If the true improvement is 5 percentage points or less, this criterion passes by chance in up to 5.87% of runs with 12 pairs. If the true decrease is 10 percentage points or more, non-inferiority passes by chance in up to 6.18% of runs with 12 held-out cases. These values assume that the cases are a random sample. With a fixed set of cases, they can be higher.",
    ])
    expect(resolveCredential).not.toHaveBeenCalled()
    expect(await stat(join(root, ".goppi/docker-plans"))).toBeDefined()
    await expect(stat(join(root, ".goppi/runs/by-alias"))).rejects.toMatchObject({ code: "ENOENT" })
    await expect(stat(join(root, ".goppi/workspaces"))).rejects.toMatchObject({ code: "ENOENT" })

    const planSpec = JSON.parse(await readFile(join(root, planPath), "utf8"))
    const caseImages = evalsetSpec.cases.map((item: { case_id: string }) => ({
      case_id: item.case_id,
      runner_image_repo_digest: NODE_IMAGE,
      verifier_image_repo_digest: NODE_IMAGE,
    }))
    await writeFile(
      join(root, planPath),
      JSON.stringify({ ...planSpec, plan_id: "mapped-plan", case_images: caseImages }),
    )
    const mapped = await execute(
      request(root, "config", ["docker-plan", "seal", "--spec", planPath]),
    )
    expect(mapped).toMatchObject({
      status: "success",
      data: { action: "docker_plan_seal", case_images: caseImages },
    })
    expect(mapped.data).not.toHaveProperty("runner_image")
    expect(mapped.data).not.toHaveProperty("verifier_image")

    await reserveGuidedRuns(root, [plan.data, mapped.data])

    await writeFile(
      join(root, planPath),
      JSON.stringify({
        ...planSpec,
        schema: "goppi.local_docker_cycle_plan_authoring.v5",
        plan_id: "declared-criteria-plan",
        measurement_policy: {
          ...planSpec.measurement_policy,
          schema: "goppi.measurement_policy.v2",
          primary_metric: {
            kind: "paired_binary_task_success_rate",
            success_source: "independent_verifier",
            analysis_unit: "case",
            contrast: "candidate_minus_baseline",
          },
          fixed_horizon: {
            ...planSpec.measurement_policy.fixed_horizon,
            minimum_meaningful_improvement: 0.05,
            minimum_pairs: 3,
          },
        },
      }),
    )
    const declared = await execute(
      request(root, "config", ["docker-plan", "seal", "--spec", planPath]),
    )
    // Each stage has 12 approved cases, and the policy accepts as few as 3 complete pairs.
    const limitations = [
      NO_CHANGE_WITH_12,
      "A criterion can pass by chance more often than the 5% that this plan allows (alpha). For improvement, the risk is highest if the run ends with 3 complete pairs from its 12 held-in cases. If the true improvement is 5 percentage points or less, this criterion passes by chance in up to 14.5% of runs with 3 pairs. If a held-in outcome is missing, a run that is not paused answers incomplete or rejected, also when this criterion passes. In a new plan, a minimum_pairs above 3 and up to 12 lowers this risk, but not necessarily to 5% or less. If the true decrease is 10 percentage points or more, non-inferiority passes by chance in up to 6.18% of runs with 12 held-out cases. These values assume that the cases are a random sample. With a fixed set of cases, they can be higher.",
    ]
    expect(declared).toMatchObject({
      status: "success",
      data: { schema: "goppi.local_command_output.v1", limitations },
    })
    let human = ""
    const context = {
      cwd: root,
      env: {},
      platform: process.platform,
      nodeVersion: process.versions.node,
      stdout: (text: string) => {
        human += text
      },
      stderr: () => {},
    }
    expect(
      await runCli(
        [
          "config",
          "docker-plan",
          "seal",
          "--for-self-improvement-gate",
          "--spec",
          planPath,
          "--human",
        ],
        context,
        createApplicationCommandService({
          executeLiveCommand: refuseLiveCommand,
          executeLocalCommand: execute,
        }),
      ),
    ).toBe(0)
    expect(human).toContain(limitations.map((text) => `Limitation: ${text}\n`).join(""))

    await writeFile(
      join(root, planPath),
      JSON.stringify({
        ...planSpec,
        plan_id: "missing-image-plan",
        case_images: caseImages.slice(1),
      }),
    )
    const incomplete = await execute(
      request(root, "config", ["docker-plan", "seal", "--spec", planPath]),
    )
    expect(incomplete.status).toBe("refused")
    const beforeImages = await readdir(join(root, ".goppi/docker-plans"))
    const unavailableImages = caseImages.map((item: { case_id: string }, index: number) =>
      index === 1 ? { ...item, verifier_image_repo_digest: `node@sha256:${"f".repeat(64)}` } : item,
    )
    await writeFile(
      join(root, planPath),
      JSON.stringify({
        ...planSpec,
        plan_id: "unavailable-image-plan",
        case_images: unavailableImages,
      }),
    )
    const unavailable = await execute(
      request(root, "config", ["docker-plan", "seal", "--spec", planPath]),
    )
    expect(unavailable.status).toBe("refused")
    expect(await readdir(join(root, ".goppi/docker-plans"))).toEqual(beforeImages)
    expect(resolveCredential).not.toHaveBeenCalled()
  })

  it("names the path, mode, and chmod command when a spec directory is not private", async () => {
    const root = await temporaryDirectory("goppi-local-command-")
    const docker = await fakeDocker(root)
    const execute = createLocalDockerCommandPort({
      resolveCredential: async () => ({}),
      dockerExecutable: docker,
    })

    const initialized = await execute(request(root, "init", ["example", "--scenario", "better"]))
    const paths = LocalPathsSchema.parse(initialized.data).paths
    const specDirectory = join(root, ".goppi/examples/local/better")
    await chmod(specDirectory, 0o755)
    const relativeSpecDirectory = ".goppi/examples/local/better"

    const refused = await execute(
      request(root, "evalset", ["draft", "--spec", paths.evalset_authoring]),
    )

    expect(refused).toMatchObject({
      status: "refused",
      code: "COMMAND_FAILED",
      data: { failure_code: "PATH_INVALID" },
    })
    const remediation = (refused.data as { remediation: string }).remediation
    // Project-relative, never the private absolute filesystem path.
    expect(remediation).toContain(relativeSpecDirectory)
    expect(remediation).not.toContain(root)
    expect(remediation).toContain("0755")
    expect(remediation).toContain("0700")
    expect(remediation).toContain(`chmod 700 '${relativeSpecDirectory}'`)
  })

  it("refuses placeholder approval metadata and malformed command arguments", async () => {
    const root = await temporaryDirectory("goppi-local-command-invalid-")
    const resolveCredential = vi.fn(async () => ({ EXAMPLE_PROVIDER_API_KEY: "unused" }))
    const execute = createLocalDockerCommandPort({ resolveCredential })
    const initialized = await execute(request(root, "init", ["example", "--scenario", "better"]))
    const paths = LocalPathsSchema.parse(initialized.data).paths
    const evalsetPath = paths.evalset_authoring
    const approvalPath = paths.evalset_approval
    await execute(request(root, "evalset", ["draft", "--spec", evalsetPath]))

    await expect(
      execute(
        request(root, "evalset", [
          "approve",
          "--draft",
          "synthetic-local-better-v1",
          "--spec",
          approvalPath,
        ]),
      ),
    ).resolves.toMatchObject({
      status: "refused",
      code: "COMMAND_INPUT_INVALID",
      data: {
        failure_code: "LOCAL_COMMAND_INPUT_INVALID",
        remediation: expect.stringContaining("reviewer_id"),
      },
    })
    await expect(
      execute(request(root, "init", ["example", "--scenario", "better", "extra"])),
    ).resolves.toMatchObject({ status: "refused", code: "COMMAND_INPUT_INVALID" })
    expect(resolveCredential).not.toHaveBeenCalled()
  })

  it("identifies a paired-cycle spec supplied to baseline preparation without revealing it", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-baseline-wrong-spec-"))
    try {
      const resolveCredential = vi.fn(async () => ({
        EXAMPLE_PROVIDER_API_KEY: "must-not-be-read",
      }))
      const execute = createLocalDockerCommandPort({ resolveCredential })
      const initialized = await execute(request(root, "init", ["example", "--scenario", "better"]))
      const paths = LocalPathsSchema.parse(initialized.data).paths
      const specPath = join(root, paths.native_plan_authoring)
      const spec = JSON.parse(await readFile(specPath, "utf8"))
      await writeFile(specPath, JSON.stringify({ ...spec, private_note: "PRIVATE_SPEC_CANARY" }))
      const before = await snapshot(root)

      const result = await execute(
        request(root, "baseline", [
          "prepare",
          "--spec",
          paths.native_plan_authoring,
          "--run",
          "first-baseline",
        ]),
      )

      expect(result).toMatchObject({
        status: "refused",
        code: "COMMAND_INPUT_INVALID",
        data: {
          failure_code: "LOCAL_COMMAND_INPUT_INVALID",
          remediation: expect.stringContaining("paired-cycle"),
        },
      })
      expect(JSON.stringify(result)).toContain("baseline-plan draft")
      expect(JSON.stringify(result)).not.toContain("PRIVATE_SPEC_CANARY")
      expect(await snapshot(root)).toEqual(before)
      expect(resolveCredential).not.toHaveBeenCalled()

      await writeFile(
        specPath,
        JSON.stringify({ schema: "goppi.baseline_discovery_plan_authoring.v2" }),
      )
      const malformedBaseline = await execute(
        request(root, "baseline", [
          "prepare",
          "--spec",
          paths.native_plan_authoring,
          "--run",
          "first-baseline",
        ]),
      )
      expect(malformedBaseline).toMatchObject({
        status: "refused",
        code: "COMMAND_INPUT_INVALID",
        data: { remediation: expect.stringContaining("baseline-discovery authoring spec") },
      })
      expect(JSON.stringify(malformedBaseline)).not.toContain("paired-cycle plan")

      const invalidArgs = await execute(
        request(root, "baseline", ["prepare", "--spec", paths.native_plan_authoring]),
      )
      expect(invalidArgs).toMatchObject({
        status: "refused",
        code: "COMMAND_INPUT_INVALID",
        data: { remediation: expect.stringContaining("baseline-discovery authoring spec") },
      })
      expect(JSON.stringify(invalidArgs)).not.toContain("paired-cycle plan")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("accepts an 8 MiB spec read and refuses one byte more before effects", async () => {
    const root = await temporaryDirectory("goppi-local-command-limit-")
    const resolveCredential = vi.fn(async () => ({ EXAMPLE_PROVIDER_API_KEY: "must-not-be-read" }))
    const execute = createLocalDockerCommandPort({ resolveCredential })
    const initialized = await execute(request(root, "init", ["example", "--scenario", "better"]))
    const paths = LocalPathsSchema.parse(initialized.data).paths
    const specPath = join(root, paths.evalset_authoring)
    const draftDirectory = join(root, ".goppi/evalset/draft")
    const limit = 8 * 1024 * 1024

    await writeFile(specPath, JSON.stringify("x".repeat(limit - 2)))
    await expect(
      execute(request(root, "evalset", ["draft", "--spec", paths.evalset_authoring])),
    ).resolves.toMatchObject({
      status: "refused",
      code: "COMMAND_INPUT_INVALID",
      data: { failure_code: "LOCAL_COMMAND_INPUT_INVALID" },
    })

    await writeFile(specPath, JSON.stringify("x".repeat(limit - 1)))
    await expect(
      execute(request(root, "evalset", ["draft", "--spec", paths.evalset_authoring])),
    ).resolves.toMatchObject({
      status: "refused",
      code: "COMMAND_FAILED",
      data: { failure_code: "ARTIFACT_TOO_LARGE" },
    })
    await expect(stat(draftDirectory)).rejects.toMatchObject({ code: "ENOENT" })
    expect(resolveCredential).not.toHaveBeenCalled()
  })

  it("keeps stored views read-only and avoids Docker and credential access on failure", async () => {
    const root = await temporaryDirectory("goppi-local-view-")
    const marker = join(root, "docker-called")
    const docker = join(root, "docker-probe.sh")
    await writeFile(docker, `#!/bin/sh\nprintf x >> '${marker}'\nexit 1\n`, "utf8")
    await chmod(docker, 0o700)
    const resolveCredential = vi.fn(async () => ({ EXAMPLE_PROVIDER_API_KEY: "unused" }))
    const execute = createLocalDockerCommandPort({ resolveCredential, dockerExecutable: docker })

    for (const command of ["report", "measure", "gate"] as const) {
      await expect(
        execute(request(root, command, ["--run", "missing-run"])),
      ).resolves.toMatchObject({ status: "refused", code: "COMMAND_FAILED" })
    }
    expect(resolveCredential).not.toHaveBeenCalled()
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("keeps approval guidance private and confines it to invalid input shape without writes", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-approval-guidance-"))
    try {
      const marker = join(root, "docker-called")
      const docker = join(root, "docker-probe.sh")
      await writeFile(docker, `#!/bin/sh\nprintf x >> '${marker}'\nexit 1\n`)
      await chmod(docker, 0o700)
      const resolveCredential = vi.fn(async () => ({
        EXAMPLE_PROVIDER_API_KEY: "PRIVATE_CREDENTIAL_CANARY",
      }))
      const execute = createLocalDockerCommandPort({ resolveCredential, dockerExecutable: docker })
      const initialized = await execute(request(root, "init", ["example", "--scenario", "better"]))
      const paths = LocalPathsSchema.parse(initialized.data).paths
      await execute(request(root, "evalset", ["draft", "--spec", paths.evalset_authoring]))
      const specPath = join(root, paths.evalset_approval)
      const template = JSON.parse(await readFile(specPath, "utf8"))
      const valid = {
        ...template,
        reviewer_id: "synthetic-test-reviewer",
        decided_at: "2026-09-20T00:00:00Z",
        leakage_checklist: {
          no_solution_diffs: true,
          no_hidden_verifier_in_authoring: true,
          split_fixed_before_candidate_results: true,
          private_confirm_separated: true,
        },
      }
      const args = [
        "approve",
        "--draft",
        "synthetic-local-better-v1",
        "--spec",
        paths.evalset_approval,
      ]
      for (const invalid of [
        template,
        { ...valid, reviewer_id: { PRIVATE_FIELD_CANARY: "PRIVATE_VALUE_CANARY" } },
        { ...valid, case_ids: [] },
        { ...valid, PRIVATE_FIELD_CANARY: "PRIVATE_VALUE_CANARY" },
      ]) {
        await writeFile(specPath, JSON.stringify(invalid))
        const before = await snapshot(root)
        const result = await execute(request(root, "evalset", args))
        expect(result).toMatchObject({
          status: "refused",
          code: "COMMAND_INPUT_INVALID",
          exit_code: 3,
          data: {
            failure_code: "LOCAL_COMMAND_INPUT_INVALID",
            remediation: expect.stringContaining("reviewer_id"),
          },
        })
        const text = JSON.stringify(result)
        expect(text).toContain("decided_at")
        expect(text).toContain("leakage_checklist")
        expect(text).toContain("Do not mark unverified checks true")
        expect(text).not.toContain("PRIVATE_")
        expect(await snapshot(root)).toEqual(before)
      }

      // A valid shape with the wrong case set must still reach the core's semantic check.
      await writeFile(specPath, JSON.stringify({ ...valid, case_ids: ["PRIVATE_CASE_CANARY"] }))
      const beforeMismatch = await snapshot(root)
      const mismatch = await execute(request(root, "evalset", args))
      expect(mismatch).toMatchObject({
        status: "refused",
        code: "COMMAND_FAILED",
        exit_code: 3,
        data: { failure_code: "CASE_LIST_MISMATCH" },
      })
      expect(JSON.stringify(mismatch)).not.toContain("reviewer_id")
      expect(JSON.stringify(mismatch)).not.toContain("PRIVATE_CASE_CANARY")
      expect(await snapshot(root)).toEqual(beforeMismatch)

      await writeFile(specPath, "{PRIVATE_MALFORMED_CANARY")
      const malformed = await execute(request(root, "evalset", args))
      expect(malformed).toMatchObject({
        code: "COMMAND_INPUT_INVALID",
        data: {
          remediation: "Use the exact command syntax and a strict project-relative JSON spec.",
        },
      })
      expect(JSON.stringify(malformed)).not.toContain("PRIVATE_MALFORMED_CANARY")
      expect(resolveCredential).not.toHaveBeenCalled()
      await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("pair counts of a sealed Docker plan", () => {
  it.each([12, 6])(
    "names the highest risk for minimum 2 and %d approved cases in each stage",
    async (approved) => {
      const { seal } = await approvedExample(approved)
      const { exit, output } = await seal({ minimum_pairs: 2 })

      expect(exit).toBe(0)
      expect(output).toContain(
        `if the run ends with 3 complete pairs from its ${approved} held-in cases. If the true improvement is 5 percentage points or less, this criterion passes by chance in up to 14.5% of runs with 3 pairs.`,
      )
      expect(output.match(/^Limitation: /gmu)).toHaveLength(2)
    },
  )

  it("seals a plan that can never pass, says so and still exits with 0", async () => {
    const { seal } = await approvedExample(6)
    const { exit, output } = await seal({ minimum_pairs: 12 })

    expect(exit).toBe(0)
    expect(output).toContain("goppi docker_plan_seal: success\n")
    expect(output).toContain(
      "Limitation: The improvement criterion can never pass: minimum_pairs is 12, but only 6 held-in cases are approved. The non-inferiority criterion can never pass: minimum_pairs is 12, but only 6 held-out cases are approved. With equal results, goppi's rule needs at least 25 held-out cases for non-inferiority. Even with perfect results, a run of this plan cannot show that the candidate is better, so the run answers indeterminate. Approve more cases and seal a new plan. A new plan with minimum_pairs 6 or lower can also pass, but its evidence is weaker.\nNext: goppi cycle --docker-plan ",
    )
  })

  it("tells a comparison with few cases which number it needs, and still seals the plan", async () => {
    const { sealComparison } = await approvedExample(5)
    const improvement = { question: "improvement", improvement_threshold: "0.1", minimum_pairs: 1 }
    const nonRegression = {
      question: "non_regression",
      improvement_threshold: "0.05",
      margin: "0.2",
    }
    const independence =
      "Limitation: Independence is not declared. This comparison cannot establish an improvement or non-regression.\n"

    const few = await sealComparison(improvement, true)
    expect(few.exit).toBe(0)
    expect(few.output).toContain(
      "\nLimitation: This plan has 5 held_in cases. This number cannot give better, even if every case improves. That needs at least 6 held_in cases. This is a minimum, not a recommended number. More repeats do not replace cases.\nPlanned exchange rows: 30\nNext: goppi cycle --docker-plan ",
    )
    expect((await sealComparison(nonRegression, true)).output).toContain(
      "\nLimitation: This plan has 5 held_out cases. If no case changes, this number cannot give not_worse. With no change, not_worse needs at least 15 held_out cases. This is a minimum, not a recommended number. More repeats do not replace cases.\nPlanned",
    )
    const enough = await sealComparison({ ...improvement, improvement_threshold: "0.05" }, true)
    expect(enough.exit).toBe(0)
    expect(enough.output).not.toContain("Limitation")
    // Without the declaration, no number of cases is enough. So there is no number.
    for (const declaration of [false, null]) {
      const improve = await sealComparison(improvement, declaration)
      expect(improve.output).toContain(`\n${independence}Planned`)
      expect((await sealComparison(nonRegression, declaration)).output).toContain(
        `\n${independence}Limitation: With equal results, these held-out cases cannot establish not_worse (not_worse_not_reachable).\nPlanned`,
      )
    }
  })
})

/**
 * The generated example, cut to `approved` cases in each stage. The result seals its plan with
 * other values of the fixed horizon.
 */
async function approvedExample(approved: number) {
  const root = await temporaryDirectory("goppi-seal-pairs-")
  const service = createApplicationCommandService({
    executeLiveCommand: refuseLiveCommand,
    executeLocalCommand: createLocalDockerCommandPort({ dockerExecutable: await fakeDocker(root) }),
  })
  const run = async (args: readonly string[], format = "--json") => {
    let output = ""
    const write = (text: string) => {
      output += text
    }
    const system = {
      cwd: root,
      env: {},
      platform: process.platform,
      nodeVersion: process.versions.node,
      stdout: write,
      stderr: write,
    }
    return { exit: await runCli([...args, format], system, service), output }
  }
  const succeed = async (args: readonly string[]) => {
    const { exit, output } = await run(args)
    expect(exit, output).toBe(0)
    return JSON.parse(output)
  }
  const edit = async (path: string, change: (spec: never) => unknown) => {
    const spec = JSON.parse(await readFile(join(root, path), "utf8")) as never
    await writeFile(join(root, path), JSON.stringify(change(spec)))
  }

  const { paths } = LocalPathsSchema.parse(
    await succeed(["init", "example", "--scenario", "policy-better"]),
  )
  let caseIds: readonly string[] = []
  await edit(
    paths.evalset_authoring,
    (spec: { cases: readonly { case_id: string }[]; split_policy: SplitPolicy }) => {
      const cases = (["explore", "confirm"] as const).flatMap((split) =>
        spec.cases
          .filter(({ case_id }) => assignSplit(case_id, spec.split_policy) === split)
          .slice(0, approved),
      )
      caseIds = cases.map(({ case_id }) => case_id)
      return { ...spec, cases }
    },
  )
  await edit(paths.evalset_approval, (spec: object) => ({
    ...spec,
    reviewer_id: "synthetic-test-reviewer",
    decided_at: "2026-09-20T00:00:00Z",
    leakage_checklist: {
      no_solution_diffs: true,
      no_hidden_verifier_in_authoring: true,
      split_fixed_before_candidate_results: true,
      private_confirm_separated: true,
    },
    case_ids: caseIds,
  }))
  const draft = "synthetic-local-policy-better-v1"
  await succeed(["evalset", "draft", "--spec", paths.evalset_authoring])
  await succeed(["evalset", "approve", "--draft", draft, "--spec", paths.evalset_approval])
  await succeed(["propose", "import", "--spec", paths.proposal_import])
  const sealPlan = async (path: string, change: (spec: never) => unknown, flags: string[] = []) => {
    await edit(path, change)
    return run(["config", "docker-plan", "seal", ...flags, "--spec", path], "--human")
  }
  return {
    seal: (horizon: Readonly<Record<string, number>>) =>
      sealPlan(
        paths.docker_plan_authoring,
        (spec: { measurement_policy: { fixed_horizon: object } }) => ({
          ...spec,
          measurement_policy: {
            ...spec.measurement_policy,
            fixed_horizon: { ...spec.measurement_policy.fixed_horizon, ...horizon },
          },
        }),
        ["--for-self-improvement-gate"],
      ),
    sealComparison: (question: object, independence_declared: boolean | null) =>
      sealPlan(paths.comparison_docker_plan_authoring, (spec: { plan_id: string }) => ({
        ...spec,
        // A sealed plan keeps its alias, so each plan has its own.
        plan_id: `comparison-${randomUUID()}`,
        measurement_policy: {
          schema: "goppi.measurement_policy.v3",
          one_means: "pass",
          ...question,
        },
        independence_declared,
        gate_policy: {
          schema: "goppi.gate_claim_policy.v1",
          required_claims: { same_batch: [], held_in: [], held_out: [] },
        },
      })),
  }
}

async function snapshot(root: string): Promise<readonly string[]> {
  const entries: string[] = []
  for (const entry of (await readdir(root, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const path = join(root, entry.name)
    entries.push(path)
    if (entry.isDirectory()) entries.push(...(await snapshot(path)))
    else entries.push((await readFile(path)).toString("base64"))
  }
  return entries
}

function request(
  root: string,
  command: ApplicationCommandRequest["command"],
  args: readonly string[],
): ApplicationCommandRequest {
  return {
    schema: "goppi.command_request.v1",
    command,
    args: args[1] === "seal" ? [...args, "--for-self-improvement-gate"] : args,
    format: "json",
    host: { kind: "cli", trusted: true, has_ui: false },
    system: { cwd: root, env: {}, node_version: "24.20.0", platform: process.platform },
  }
}

async function fakeDocker(root: string): Promise<string> {
  const path = join(root, "fake-docker.sh")
  await writeFile(path, `#!/bin/sh\nprintf '%s\\n' '["${NODE_IMAGE}"]'\n`, "utf8")
  await chmod(path, 0o700)
  return path
}

const LocalPathsSchema = z.object({
  paths: z.object({
    evalset_authoring: z.string(),
    evalset_approval: z.string(),
    proposal_import: z.string(),
    docker_plan_authoring: z.string(),
    comparison_docker_plan_authoring: z.string(),
    native_plan_authoring: z.string(),
  }),
})

async function reserveGuidedRuns(root: string, outputs: readonly unknown[]): Promise<void> {
  const emitted: { planDigest: string; selector: string; alias: string }[] = []
  for (const [index, output] of outputs.entries()) {
    const parsed = z
      .object({
        plan_digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
        next_command: z.string(),
      })
      .parse(output)
    const match =
      /^goppi cycle --docker-plan ([A-Za-z0-9:._-]+) --run ([A-Za-z0-9._-]+) --for-self-improvement-gate$/.exec(
        parsed.next_command,
      )
    const selector = match?.[1]
    const alias = match?.[2]
    if (selector === undefined || alias === undefined)
      throw new Error("missing digest-bound Docker cycle guidance")
    expect((await loadLocalDockerCyclePlan(root, selector)).content_digest).toBe(parsed.plan_digest)
    emitted.push({ planDigest: parsed.plan_digest, selector, alias })
    await publishHistoricalLocalRunReservation(
      root,
      createHistoricalLocalRunReservation({
        schema: "goppi.local_run_reservation.v1",
        alias,
        plan_digest: parsed.plan_digest,
        execution_identity_digest: `sha256:${String(index + 1).repeat(64)}`,
        run_id: `sha256:${String(index + 3).repeat(64)}`,
        workspace_namespace: String(index + 5).repeat(64),
        baseline_snapshot_digest: `sha256:${String(index + 7).repeat(64)}`,
        candidate_snapshot_digest: `sha256:${String(index + 8).repeat(64)}`,
      }),
    )
  }
  for (const item of emitted) {
    expect(item.selector).toBe(item.planDigest)
    expect(item.alias).toBe(`run-${item.planDigest.slice(7)}`)
  }
  expect(new Set(emitted.map((item) => item.alias)).size).toBe(emitted.length)
}
