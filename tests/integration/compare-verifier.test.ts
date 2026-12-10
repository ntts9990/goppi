import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { createLocalDockerExecutor } from "../../src/runtime/docker-executor.js"
import {
  COMPARE_REGEX_PATTERN_BYTE_LIMIT,
  COMPARE_VERIFIER_PROGRAM_BYTE_LIMIT,
  type CompareVerifierProgramSpec,
  createCompareVerifierProgram,
  regexTimeoutRisk,
} from "../../src/verifier/compare-verifier-scripts.js"
import {
  COMPARE_VERIFIER_TABLE,
  type CompareVerifierRequest,
  compareVerifierRequest,
  labelCompareResponse,
  NODE_24_IMAGE,
  scriptSpec,
} from "../verifier/compare-verifier-fixture.js"
import { REAL_DOCKER_LIMITS } from "./real-docker-limits.js"

const enabled = Reflect.get(process.env, "GOPPI_DOCKER_TESTS") === "1"
const describeDocker = enabled ? describe : describe.skip
const roots = new Set<string>()

beforeAll(() => {
  if (!enabled) return
  try {
    execFileSync("docker", ["image", "inspect", NODE_24_IMAGE, "--format", "{{.Id}}"], {
      stdio: "pipe",
      timeout: 30_000,
    })
  } catch {
    execFileSync("docker", ["pull", NODE_24_IMAGE], { stdio: "pipe", timeout: 600_000 })
  }
}, 660_000)

afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

type DockerRun = Readonly<{ stdout: string; label: string }>

/** One verifier attempt through goppi's own Docker executor, hardened as a real verifier run. */
async function runInImage(request: CompareVerifierRequest): Promise<DockerRun> {
  const root = await mkdtemp(join(tmpdir(), "goppi-compare-verifier-"))
  roots.add(root)
  const executor = createLocalDockerExecutor({ projectRoot: root, dockerExecutable: "docker" })
  const execution = await executor.execute({
    schema: "goppi.docker_process_request.v1",
    attempt_id: `compare-${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`,
    operation: "verifier",
    image_repo_digest: NODE_24_IMAGE,
    executable: "/usr/local/bin/node",
    argv: request.argv,
    working_directory: "/work",
    stdin: { content: request.stdinContent, max_bytes: request.stdinLimitBytes },
    environment: {},
    network: "none",
    limits: {
      workload_timeout_ms: 60_000,
      docker_cli_timeout_ms: REAL_DOCKER_LIMITS.unboundCliTimeoutMs,
      output_bytes: 262_144,
      memory_bytes: 2_147_483_648,
      cpu_count: 2,
      pids: 512,
      tmpfs_bytes: 268_435_456,
    },
  })
  if (execution.kind !== "observed") {
    throw new Error(`verifier container unavailable: ${execution.kind}`)
  }
  if (execution.process.kind !== "completed") {
    throw new Error(`verifier process did not complete: ${execution.process.kind}`)
  }
  expect(execution.process.exitCode).toBe(0)
  const stdout = execution.output.stdout.exactText() ?? ""
  return { stdout, label: labelCompareResponse(stdout, request.expected) }
}

/** The longest run of `unit` that still fits a v2 request with this program's body. */
function largestAnswer(
  program: ReturnType<typeof createCompareVerifierProgram>,
  unit: string,
): string {
  let low = 0
  let high = 1 << 20
  while (low < high) {
    const middle = (low + high + 1) >> 1
    try {
      compareVerifierRequest(program, unit.repeat(middle))
      low = middle
    } catch {
      high = middle - 1
    }
  }
  return unit.repeat(low)
}

async function judgeInImage(spec: CompareVerifierProgramSpec, answer: string): Promise<DockerRun> {
  return runInImage(compareVerifierRequest(createCompareVerifierProgram(spec), answer))
}

describeDocker("compare verifiers in the pinned node image", { timeout: 120_000 }, () => {
  it("uses the image goppi's own example pins", async () => {
    const example = await readFile(
      join(process.cwd(), "src/application/live-execution/example.ts"),
      "utf8",
    )

    expect(example).toContain(`const NODE_24_IMAGE = "${NODE_24_IMAGE}"`)
  })

  it.each(COMPARE_VERIFIER_TABLE)("$spec.kind: $name", async (row) => {
    const run = await judgeInImage(row.spec, row.answer)

    expect(run.label).toBe(row.want)
  })

  it("answers with the same bytes on a second run", async () => {
    for (const row of COMPARE_VERIFIER_TABLE.filter((_, index) => index % 9 === 0)) {
      const request = compareVerifierRequest(createCompareVerifierProgram(row.spec), row.answer)

      const first = await runInImage(request)
      const second = await runInImage(request)

      expect(second.stdout).toBe(first.stdout)
    }
  })

  it("runs a program of exactly the argv limit", async () => {
    const base = "export default ({ answer }) => answer === 'ok'\n//"
    const overhead = Buffer.byteLength(
      createCompareVerifierProgram(scriptSpec(base, "x")).argv[1],
      "utf8",
    )
    const spec = scriptSpec(base + "x".repeat(COMPARE_VERIFIER_PROGRAM_BYTE_LIMIT - overhead), "x")

    expect(Buffer.byteLength(createCompareVerifierProgram(spec).argv[1], "utf8")).toBe(
      COMPARE_VERIFIER_PROGRAM_BYTE_LIMIT,
    )
    expect((await judgeInImage(spec, "ok")).label).toBe("pass")
    expect((await judgeInImage(spec, "no")).label).toBe("fail")
  })

  // The costliest shapes regexTimeoutRisk's allowlist rates low, against the largest answer a v2
  // request can carry: each must keep its verdict inside the match timeout in the pinned image.
  it.each([
    ["\\w{63}Z", "a"],
    ["\\w{0,63}Z", "a"],
    ["[\\p{L}\\p{N}]{63}Z", "a"],
    ["(?i:\\p{Lu}{63})Z", "a"],
    ["(?:ab|bc|cd|de|ef|fg|gh|hi|ij|jk|kl|lm|mn|no|op|pq)\\w{31}Z", "a"],
    ["((((\\w{15}))))\\w{48}Z", "a"],
    ["^\\w*\\w{63}Z", "a"],
  ])("keeps a verdict for the low-rated %s on the largest answer", async (pattern, unit) => {
    expect(regexTimeoutRisk(pattern).risk).toBe("low")
    const program = createCompareVerifierProgram({ kind: "regex", expected: pattern })

    const run = await runInImage(compareVerifierRequest(program, largestAnswer(program, unit)))

    expect(run.label).toBe("fail")
  })

  it("compiles and runs the heaviest pattern the length cap allows", async () => {
    const heavy = "\\p{L}".repeat(Math.floor(COMPARE_REGEX_PATTERN_BYTE_LIMIT / 5))
    const spec = { kind: "regex", expected: heavy } as const

    expect((await judgeInImage(spec, "a".repeat(heavy.length / 5))).label).toBe("pass")
    expect((await judgeInImage(spec, "1")).label).toBe("fail")
  })

  it("gives a user script no network", async () => {
    const run = await judgeInImage(
      scriptSpec(
        [
          "export default async () => {",
          "  try {",
          "    await fetch('http://1.1.1.1/', { signal: AbortSignal.timeout(5000) })",
          "    return false",
          "  } catch {",
          "    return true",
          "  }",
          "}",
          "",
        ].join("\n"),
        "x",
      ),
      "x",
    )

    expect(run.label).toBe("pass")
  })
})
