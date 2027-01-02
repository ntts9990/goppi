import { execFileSync, fork, spawnSync } from "node:child_process"
import { once } from "node:events"
import {
  lstat,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  truncate,
  unlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"
import {
  assertLocalExampleUnchanged,
  fillLocalExampleApproval,
  initLocalExample,
  LOCAL_EXAMPLE_VERIFIER_SCRIPT,
} from "../../../src/application/live-execution/example.js"
import { LocalDockerCyclePlanAuthoringSchema } from "../../../src/application/live-execution/plan.js"
import {
  authorLocalEvalset,
  LocalEvalsetApprovalSpecSchema,
} from "../../../src/evalset/local-authoring.js"
import { MeasurementPolicyV2Schema } from "../../../src/measurement/policy.js"
import { GOPPI_IGNORE_FILE } from "../../../src/project/layout.js"
import { generateEvolveBlockEdit } from "../../../src/proposals/diff.js"
import { temporaryDirectory } from "../../support/temporary-directory.js"

describe("local deterministic example", () => {
  it.each(["22.19.0", "25.2.0", "27.0.0", "24.invalid"])(
    "refuses unsupported Node %s before writing an example plan",
    async (version) => {
      const root = await mkdtemp(join(tmpdir(), "goppi-unsupported-node-example-"))
      const original = Object.getOwnPropertyDescriptor(process.versions, "node")
      try {
        Object.defineProperty(process.versions, "node", { value: version, configurable: true })
        await expect(initLocalExample(root, { scenario: "better" })).rejects.toMatchObject({
          code: "NODE_VERSION_UNSUPPORTED",
        })
        expect(await readdir(root)).toEqual([])
      } finally {
        if (original !== undefined) Object.defineProperty(process.versions, "node", original)
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it("opts into declared synthetic criteria without changing the original examples", async () => {
    const root = await temporaryDirectory("goppi-policy-example-")
    const result = await initLocalExample(root, { scenario: "policy-better" })
    const plan = LocalDockerCyclePlanAuthoringSchema.parse(
      JSON.parse(await readFile(join(root, result.paths.docker_plan_authoring), "utf8")),
    )
    expect(plan.schema).toBe("goppi.local_docker_cycle_plan_authoring.v5")
    expect(plan.measurement_policy).toMatchObject({
      schema: "goppi.measurement_policy.v2",
      confirmation: { mode: "disabled" },
      primary_metric: { kind: "paired_binary_task_success_rate" },
      fixed_horizon: {
        alpha: 0.05,
        minimum_meaningful_improvement: 0.05,
        non_inferiority_margin: 0.1,
        minimum_pairs: 12,
      },
    })
    expect(await readFile(join(root, result.paths.task_runner), "utf8")).toContain(
      "task.left - task.right",
    )
    const proposal = JSON.parse(await readFile(join(root, result.paths.proposal_import), "utf8"))
    expect(proposal.target.replacement).toContain("task.left + task.right")
    expect(await missing(join(root, ".goppi/docker-plans"))).toBe(true)
  })

  it.each(["better", "worse", "unchanged", "incomplete"] as const)(
    "writes a complete editable %s scaffold without creating authority",
    async (scenario) => {
      const root = await temporaryDirectory(`goppi-local-example-${scenario}-`)
      const result = await initLocalExample(root, { scenario })
      const evalsetSpec = JSON.parse(
        await readFile(join(root, result.paths.evalset_authoring), "utf8"),
      )
      expect(await missing(join(root, ".goppi/evalset/draft"))).toBe(true)
      expect(await missing(join(root, ".goppi/evalset/approved"))).toBe(true)
      expect(await missing(join(root, ".goppi/proposals"))).toBe(true)
      expect(await missing(join(root, ".goppi/docker-plans"))).toBe(true)
      const authored = await authorLocalEvalset(root, evalsetSpec, {
        hasEarlierDraft: async () => false,
      })
      const approvalTemplate = JSON.parse(
        await readFile(join(root, result.paths.evalset_approval), "utf8"),
      )
      const plan = LocalDockerCyclePlanAuthoringSchema.parse(
        JSON.parse(await readFile(join(root, result.paths.docker_plan_authoring), "utf8")),
      )

      expect(authored.public_case_ids).toHaveLength(24)
      expect(authored.partition.explore_case_ids).toHaveLength(12)
      expect(authored.partition.confirm_case_ids).toHaveLength(12)
      expect(authored.partition.explore_case_ids.length).toBeGreaterThanOrEqual(
        MeasurementPolicyV2Schema.parse(plan.measurement_policy).fixed_horizon.minimum_pairs,
      )
      expect(authored.partition.confirm_case_ids.length).toBeGreaterThanOrEqual(
        MeasurementPolicyV2Schema.parse(plan.measurement_policy).fixed_horizon.minimum_pairs,
      )
      expect(MeasurementPolicyV2Schema.parse(plan.measurement_policy).fixed_horizon).toEqual({
        alpha: 0.05,
        minimum_meaningful_improvement: 0.05,
        non_inferiority_margin: 0.1,
        minimum_pairs: 12,
      })
      for (const requirements of Object.values(plan.gate_policy.required_claims)) {
        expect(requirements).toContainEqual({ claim_id: "data_completeness", effect: "validity" })
      }
      expect(plan.approved_draft).toBe(evalsetSpec.evalset_id)
      expect(plan.verifier.argv).toEqual(["-e", LOCAL_EXAMPLE_VERIFIER_SCRIPT])
      expect(approvalTemplate.case_ids).toEqual(
        evalsetSpec.cases.map((evalCase: { case_id: string }) => evalCase.case_id),
      )
      expect(LocalEvalsetApprovalSpecSchema.safeParse(approvalTemplate).success).toBe(false)
      expect(await missing(join(root, ".goppi/evalset/approved"))).toBe(true)
      expect((await stat(join(root, result.paths.evalset_authoring))).mode & 0o077).toBe(0)

      const source = await readFile(join(root, result.paths.task_runner), "utf8")
      expect(source).toContain("export async function runTask(instruction)")
      const task = evalsetSpec.cases[0].instruction as string
      const answer = await runTask(root, result.paths.task_runner, task)
      const parsed = JSON.parse(answer) as { answer: number }
      const expected = JSON.parse(evalsetSpec.cases[0].verifier_body) as {
        expected_answer: number
      }
      expect(parsed.answer === expected.expected_answer).toBe(scenario !== "better")
      const proposal = JSON.parse(await readFile(join(root, result.paths.proposal_import), "utf8"))
      expect(proposal.rollout_budget.max_runs).toBe(72)
      const candidateSource = generateEvolveBlockEdit({
        path: proposal.target.path,
        content: source,
        startMarker: proposal.target.evolve_block.start_marker,
        endMarker: proposal.target.evolve_block.end_marker,
        replacement: proposal.target.replacement,
      }).afterContent
      if (scenario === "incomplete") {
        const incompleteCase = evalsetSpec.cases.find(
          (value: { case_id: string }) => value.case_id === authored.partition.explore_case_ids[0],
        )
        expect(incompleteCase).toBeDefined()
        // The runner kills its own process, so it runs in a child, not in this test's process.
        expect(runSourceInChild(candidateSource, incompleteCase.instruction)).toMatchObject({
          status: null,
          signal: "SIGKILL",
          stdout: "",
        })
        // As a container's PID 1, whose own SIGKILL the kernel drops, it ends with SIGKILL's exit
        // status itself; any other runner whose kill is dropped or refused ends with a signal.
        for (const kill of [
          "process.kill=()=>true;",
          'process.kill=()=>{throw new Error("EPERM")};',
        ]) {
          expect(
            runSourceInChild(
              candidateSource,
              incompleteCase.instruction,
              `${kill}Object.defineProperty(process,"pid",{value:1});`,
            ),
          ).toMatchObject({ status: 137, signal: null, stdout: "" })
          expect(runSourceInChild(candidateSource, incompleteCase.instruction, kill)).toMatchObject(
            { status: null, signal: "SIGABRT", stdout: "" },
          )
        }
        for (const other of evalsetSpec.cases.filter(
          (value: { case_id: string }) => value.case_id !== incompleteCase.case_id,
        )) {
          const answer = JSON.parse(await runSource(candidateSource, other.instruction))
          expect(answer).toMatchObject({ case_id: other.case_id })
          expect(answer.answer).toBe(JSON.parse(other.verifier_body).expected_answer)
        }
      } else {
        const candidate = JSON.parse(await runSource(candidateSource, task)) as { answer: number }
        expect(candidate.answer === expected.expected_answer).toBe(scenario !== "worse")
      }
    },
  )

  it("provides an independent verifier v2 script that echoes runtime identity", () => {
    const digest = `sha256:${"a".repeat(64)}`
    const request = {
      schema: "goppi.verifier_request.v2",
      expected: {
        case_id: "synthetic-arithmetic-001",
        run_id: "run-1",
        variant_id: "baseline",
        config_hash: digest,
        trace_digest: digest,
        verifier: { verifier_id: "synthetic-arithmetic-verifier-v1", verifier_digest: digest },
        verifier_runtime_digest: `sha256:${"b".repeat(64)}`,
      },
      task: {
        instruction: "fixture",
        assistant_output: JSON.stringify({
          schema: "goppi.synthetic_arithmetic_answer.v1",
          case_id: "synthetic-arithmetic-001",
          answer: 9,
        }),
      },
      material: {
        instruction: "fixture",
        verifierBody: JSON.stringify({ expected_answer: 9 }),
      },
    }
    const stdout = execFileSync(process.execPath, ["-e", LOCAL_EXAMPLE_VERIFIER_SCRIPT], {
      input: JSON.stringify(request),
      encoding: "utf8",
    })

    expect(JSON.parse(stdout)).toEqual({
      schema: "goppi.verifier_response.v2",
      case_id: request.expected.case_id,
      run_id: request.expected.run_id,
      variant_id: request.expected.variant_id,
      config_hash: request.expected.config_hash,
      trace_digest: request.expected.trace_digest,
      verifier: request.expected.verifier,
      verifier_runtime_digest: request.expected.verifier_runtime_digest,
      outcome: { kind: "binary", value: true },
    })
  })

  it("preserves operator edits and refuses a conflicting scenario", async () => {
    const root = await temporaryDirectory("goppi-local-example-preserve-")
    const first = await initLocalExample(root, { scenario: "better" })
    const edited = "// operator-owned edit\n"
    await writeFile(join(root, first.paths.task_runner), edited, "utf8")

    const repeated = await initLocalExample(root, { scenario: "better" })

    expect(repeated.existing).toContain(first.paths.task_runner)
    expect(await readFile(join(root, first.paths.task_runner), "utf8")).toBe(edited)
    await expect(initLocalExample(root, { scenario: "worse" })).rejects.toMatchObject({
      code: "SCENARIO_CONFLICT",
    })
  })

  it("keeps a task runner truncated after it was generated as an outside edit", async () => {
    const root = await temporaryDirectory("goppi-local-example-truncated-")
    const first = await initLocalExample(root, { scenario: "better" })
    const runner = join(root, first.paths.task_runner)
    const generated = await readFile(runner, "utf8")
    // Except on the cross-device fallback, the runner is linked into place whole, so a short one
    // is somebody else's edit; either way a rerun keeps it as it is.
    await truncate(runner, 40)

    const repeated = await initLocalExample(root, { scenario: "better" })

    expect(repeated.existing).toContain(first.paths.task_runner)
    expect(repeated.created).toEqual([])
    expect(await readFile(runner, "utf8")).toBe(generated.slice(0, 40))
    await expect(
      assertLocalExampleUnchanged(root, {
        scenario: "better",
        approval: { reviewer_id: "example-driver", decided_at: "2026-09-10T02:00:00Z" },
      }),
    ).rejects.toMatchObject({ code: "EXAMPLE_TEMPLATE_CHANGED" })
  })

  it("fills only the generated approval template, once, for the named caller", async () => {
    const root = await temporaryDirectory("goppi-local-example-approval-")
    const example = await initLocalExample(root, { scenario: "better" })
    const approval = { reviewer_id: "example-driver", decided_at: "2026-09-10T02:00:00Z" }

    // A project of an earlier version has no ignore file: the fill adds it.
    await rm(join(root, GOPPI_IGNORE_FILE.path))
    expect(await fillLocalExampleApproval(root, { scenario: "better", approval })).toBe("filled")
    expect(await readFile(join(root, GOPPI_IGNORE_FILE.path), "utf8")).toBe("*\n")
    const filled = await readFile(join(root, example.paths.evalset_approval), "utf8")
    expect(LocalEvalsetApprovalSpecSchema.parse(JSON.parse(filled))).toMatchObject({
      reviewer_id: "example-driver",
      decided_at: "2026-09-10T02:00:00Z",
    })
    expect((await stat(join(root, example.paths.evalset_approval))).mode & 0o077).toBe(0)
    expect(await fillLocalExampleApproval(root, { scenario: "better", approval })).toBe(
      "already_filled",
    )
    expect(await readFile(join(root, example.paths.evalset_approval), "utf8")).toBe(filled)

    // A different caller's fill is not the template any more, so it is not overwritten.
    await expect(
      fillLocalExampleApproval(root, {
        scenario: "better",
        approval: { ...approval, reviewer_id: "someone-else" },
      }),
    ).rejects.toMatchObject({ code: "EXAMPLE_TEMPLATE_CHANGED" })
    expect(await readFile(join(root, example.paths.evalset_approval), "utf8")).toBe(filled)
  })

  it("refuses to approve an evalset that is not the generated one", async () => {
    const root = await temporaryDirectory("goppi-local-example-approval-edited-")
    const example = await initLocalExample(root, { scenario: "worse" })
    const approvalPath = join(root, example.paths.evalset_approval)
    const template = await readFile(approvalPath, "utf8")
    const authoring = JSON.parse(
      await readFile(join(root, example.paths.evalset_authoring), "utf8"),
    )
    authoring.classification = "customer"
    await writeFile(join(root, example.paths.evalset_authoring), JSON.stringify(authoring))

    await expect(
      fillLocalExampleApproval(root, {
        scenario: "worse",
        approval: { reviewer_id: "example-driver", decided_at: "2026-09-10T02:00:00Z" },
      }),
    ).rejects.toMatchObject({ code: "EXAMPLE_TEMPLATE_CHANGED" })
    expect(await readFile(approvalPath, "utf8")).toBe(template)
    // The generated example's other files are held to their templates too.
    await expect(
      assertLocalExampleUnchanged(root, {
        scenario: "worse",
        approval: { reviewer_id: "example-driver", decided_at: "2026-09-10T02:00:00Z" },
      }),
    ).rejects.toMatchObject({ code: "EXAMPLE_TEMPLATE_CHANGED" })
  })

  it("accepts every generated file unchanged, with the approval template or its own fill", async () => {
    const root = await temporaryDirectory("goppi-local-example-unchanged-")
    const example = await initLocalExample(root, { scenario: "incomplete" })
    const approval = { reviewer_id: "example-driver", decided_at: "2026-09-10T02:00:00Z" }

    await assertLocalExampleUnchanged(root, { scenario: "incomplete", approval })
    await fillLocalExampleApproval(root, { scenario: "incomplete", approval })
    await assertLocalExampleUnchanged(root, { scenario: "incomplete", approval })
    await expect(
      assertLocalExampleUnchanged(root, {
        scenario: "incomplete",
        approval: { ...approval, reviewer_id: "someone-else" },
      }),
    ).rejects.toMatchObject({ code: "EXAMPLE_TEMPLATE_CHANGED" })

    await writeFile(join(root, example.paths.task_runner), "// operator edit\n")
    await expect(
      assertLocalExampleUnchanged(root, { scenario: "incomplete", approval }),
    ).rejects.toMatchObject({ code: "EXAMPLE_TEMPLATE_CHANGED" })
  })

  it.skipIf(process.platform === "win32")(
    "refuses a preexisting editable harness FIFO without waiting for a writer",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "goppi-local-example-fifo-"))
      try {
        const example = await initLocalExample(root, { scenario: "better" })
        const runner = join(root, example.paths.task_runner)
        await unlink(runner)
        execFileSync("mkfifo", ["-m", "644", runner])
        const before = await lstat(runner)

        expect(await probeExample(root)).toMatchObject({
          status: "rejected",
          code: "HARNESS_PATH_INVALID",
        })
        const after = await lstat(runner)
        expect(after.isFIFO()).toBe(true)
        expect(after.ino).toBe(before.ino)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it("ships a source-free pinned Pi bootstrap with a checked shell entrypoint", async () => {
    const manifest = JSON.parse(await readFile(join(process.cwd(), "package.json"), "utf8"))
    const version = manifest.devDependencies["@earendil-works/pi-coding-agent"]
    const context = `docker/pi-${version}`
    expect(manifest.files).toContain(context)
    const root = join(process.cwd(), context)
    const bootstrap = JSON.parse(await readFile(join(root, "package.json"), "utf8"))
    const lock = JSON.parse(await readFile(join(root, "package-lock.json"), "utf8"))
    expect(bootstrap.dependencies["@earendil-works/pi-coding-agent"]).toBe(version)
    expect(lock.packages["node_modules/@earendil-works/pi-coding-agent"].version).toBe(version)
    const dockerfile = await readFile(join(root, "Dockerfile"), "utf8")
    const script = join(root, "build-and-inspect.sh")

    expect(dockerfile).toContain(
      "FROM node:24-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e",
    )
    expect(dockerfile).toContain("COPY package.json package-lock.json verify-closure.mjs")
    expect(dockerfile).toContain("npm ci --omit=dev --ignore-scripts")
    expect(dockerfile).toContain("node verify-closure.mjs")
    expect(dockerfile).toContain("--ignore-scripts")
    expect(dockerfile).toContain("USER 65532:65532")
    expect(dockerfile).not.toContain("COPY .")
    expect(await readFile(join(root, ".dockerignore"), "utf8")).toBe(
      "*\n!Dockerfile\n!package.json\n!package-lock.json\n!verify-closure.mjs\n!THIRD_PARTY_NOTICES.txt\n",
    )
    expect((await stat(script)).mode & 0o111).not.toBe(0)
    expect(() => execFileSync("sh", ["-n", script])).not.toThrow()
    const shell = await readFile(script, "utf8")
    expect(shell).toContain('"--offline", "--list-models", "goppi_gateway"')
    expect(shell).toContain("verify-closure.mjs")
    expect(shell).toContain("verify-model-catalog.mjs")
  })
})

async function probeExample(root: string): Promise<unknown> {
  const child = fork(
    fileURLToPath(new URL("./fixtures/example-reader.ts", import.meta.url)),
    [root],
    {
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: { ...process.env, OMX_ROOT: undefined, OMX_STATE_ROOT: undefined },
    },
  )
  const exited = once(child, "exit")
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise((resolve, reject) => {
      timeout = setTimeout(
        () => reject(new Error("editable harness reader startup timed out")),
        5000,
      )
      child.on("message", (message: { kind: string }) => {
        if (message.kind === "ready") {
          clearTimeout(timeout)
          timeout = setTimeout(() => resolve({ status: "hung" }), 1500)
        } else if (message.kind === "result") resolve(message)
      })
      child.once("error", reject)
      child.once("exit", () => reject(new Error("editable harness reader exited without result")))
    })
  } finally {
    clearTimeout(timeout)
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    await exited
  }
}

async function runTask(root: string, path: string, instruction: string): Promise<string> {
  const module = (await import(
    `${pathToFileURL(join(root, path)).href}?test=${crypto.randomUUID()}`
  )) as {
    runTask: (input: string) => Promise<string>
  }
  return module.runTask(instruction)
}

function runSourceInChild(source: string, instruction: string, prelude = "") {
  const url = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`
  return spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `${prelude}const {runTask}=await import(${JSON.stringify(url)});process.stdout.write(await runTask(${JSON.stringify(instruction)}))`,
    ],
    { encoding: "utf8", timeout: 5_000 },
  )
}

async function runSource(source: string, instruction: string): Promise<string> {
  const url = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}#${crypto.randomUUID()}`
  const module = (await import(url)) as { runTask: (input: string) => Promise<string> }
  return module.runTask(instruction)
}

async function missing(path: string): Promise<boolean> {
  try {
    await stat(path)
    return false
  } catch (cause) {
    return cause instanceof Error && "code" in cause && cause.code === "ENOENT"
  }
}
