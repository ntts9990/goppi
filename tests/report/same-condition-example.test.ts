/**
 * The same-condition example page (roadmap D5). The page is a presentation artifact about
 * evidence, so these tests check the two things that make it one: that it renders the runs'
 * own values in the order criteria-then-verdict, and that it refuses — writing nothing —
 * whenever a sentence it prints would stop being true.
 *
 * No Docker. The runs come from the D4 fixture project builder, which seals a real plan, a
 * real cycle and real verifier evidence bundles on disk, and they are read back through the
 * D4 loader, so these tests exercise the same source objects the export builds from.
 */

import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, describe, expect, it } from "vitest"
import { loadRunSummarySource } from "../../scripts/run-summary-table/load.js"
import type { RunSummarySource } from "../../scripts/run-summary-table/table.js"
import { buildRunSummaryTable } from "../../scripts/run-summary-table/table.js"
import { SameConditionError } from "../../scripts/same-condition-example/errors.js"
import {
  assertOwnedOutDirectory,
  DEFAULT_OUT_DIR,
  IN_PROGRESS_NAME,
  MARKER_NAME,
  parseArguments,
} from "../../scripts/same-condition-example/options.js"
import {
  buildSameConditionPage,
  PAGE_SCHEMA,
  renderJson,
  renderMarkdown,
  type SameConditionRunInput,
} from "../../scripts/same-condition-example/page.js"
import { driveScenario, type ScenarioRun } from "../../scripts/same-condition-example/scenario.js"
import { isLocalNativeCyclePlan } from "../../src/application/live-execution/local-plan.js"
import { createRunProject, type FixtureOptions, type RunProject } from "./run-summary-fixtures.js"

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url))
const script = join(repositoryRoot, "scripts/export-same-condition-example.ts")
const loader = import.meta.resolve("tsx")
const GENERATED_AT = "2026-09-18T00:00:00.000Z"
const APPROVAL = { reviewerId: "same-condition-example-export", decidedAt: "2026-09-10T02:00:00Z" }

const projects: RunProject[] = []
const directories: string[] = []

afterEach(async () => {
  await Promise.all(
    [...projects.splice(0).map((created) => created.root), ...directories.splice(0)].map((root) =>
      rm(root, { recursive: true, force: true }),
    ),
  )
})

describe("same-condition example: what the page renders", () => {
  it("shows both runs, the criteria they share, and the verdicts those criteria produced", async () => {
    const page = buildSameConditionPage({
      generatedAt: GENERATED_AT,
      approval: APPROVAL,
      runs: await pair(),
    })
    const rendered = renderMarkdown(page)

    expect(page.schema).toBe(PAGE_SCHEMA)
    expect(page.runs.map((run) => run.scenario)).toEqual(["policy-better", "worse"])
    // The criteria a presenter has to read out, each from the run's own sealed policy.
    for (const label of [
      "최소 유의미 개선 (minimum_meaningful_improvement)",
      "비열등성 margin (non_inferiority_margin)",
      "alpha",
      "최소 쌍 수 (minimum_pairs)",
      "최대 사례 결측률 (maximum_case_drop_rate)",
    ]) {
      expect(page.criteria.map((row) => row.label)).toContain(label)
    }
    expect(rendered).toContain("## 2. 기준 — 실행 전에 봉인된 값")
    expect(rendered).toContain("## 4. 판정 — 위 기준이 낳은 결과")
    // Criteria first, result second: the order is the claim, so it is asserted as one.
    expect(rendered.indexOf("## 2. 기준")).toBeLessThan(rendered.indexOf("## 4. 판정"))
    expect(rendered.indexOf("## 1. 같은 조건")).toBeLessThan(rendered.indexOf("## 2. 기준"))
    expect(rendered.indexOf("## 3. 후보")).toBeLessThan(rendered.indexOf("## 4. 판정"))
  })

  it("opens by saying the scenarios are synthetic and claim no improvement", async () => {
    const rendered = renderMarkdown(
      buildSameConditionPage({ generatedAt: GENERATED_AT, approval: APPROVAL, runs: await pair() }),
    )

    const disclaimer = rendered.slice(0, rendered.indexOf("## 1. 같은 조건"))
    expect(disclaimer).toContain("**합성(synthetic) 시나리오다.**")
    expect(disclaimer).toContain("**어떤 제품에 대해서도 개선 주장을 하지 않는다.**")
    expect(disclaimer).toContain("모델을 호출하지 않고 자격증명도 쓰지 않는다")
    // Every number on the page sits after that paragraph.
    expect(rendered.indexOf("합성(synthetic) 시나리오다")).toBeLessThan(
      rendered.indexOf("## 1. 같은 조건"),
    )
  })

  it("prints the product's own verdict words and maps them to nothing", async () => {
    const page = buildSameConditionPage({
      generatedAt: GENERATED_AT,
      approval: APPROVAL,
      runs: await pair(),
    })
    const rendered = renderMarkdown(page)

    for (const verdict of page.verdicts) {
      expect(rendered).toContain(`\`${verdict.classification}\``)
      expect(verdict.mergeAuthorized).toBe(false)
      expect(verdict.revertAuthorized).toBe(false)
    }
    expect(rendered).toContain(
      "`screened / indeterminate / rejected`는 발표의 PASS/FAIL/HOLD와 자동으로 대응하지 않는다.",
    )
    expect(rendered).toContain("merge_authorized: false · revert_authorized: false")
    // The only place those three words may appear is the sentence that refuses the mapping.
    for (const word of ["PASS", "FAIL", "HOLD"]) {
      expect(occurrences(rendered, word)).toBe(1)
    }
    // 병합·배포가 나오는 줄은 모두 그 권한을 부정하는 문장이어야 한다.
    const authorityLines = rendered
      .split("\n")
      .filter((line) => line.includes("병합") || line.includes("배포"))
    expect(authorityLines.length).toBeGreaterThan(0)
    for (const line of authorityLines) expect(line).toContain("주체가 아니다")
  })

  it("never prints a point estimate without the interval it was reported with", async () => {
    const page = buildSameConditionPage({
      generatedAt: GENERATED_AT,
      approval: APPROVAL,
      runs: await pair({ pauseAfter: "held_in" }),
    })
    const rendered = renderMarkdown(page)

    // A floor: without it this test passes by checking nothing if the fixture stops sealing
    // intervals, which is the shape the next test covers on purpose.
    const effects = page.verdicts.flatMap((verdict) => verdict.effects)
    expect(effects).not.toHaveLength(0)
    for (const effect of effects) {
      expect(rendered).toContain(
        `${effect.estimate} (${effect.level * 100}% CI ${effect.low}–${effect.high})`,
      )
    }
  })

  /**
   * The default fixture pauses after `same_batch`, which seals no interval: the run view
   * still carries a point estimate, and the page must print it with the missing interval said
   * out loud rather than as a bare number.
   */
  it("says out loud when a run sealed no interval for the estimate it prints", async () => {
    const page = buildSameConditionPage({
      generatedAt: GENERATED_AT,
      approval: APPROVAL,
      runs: await pair(),
    })
    const rendered = renderMarkdown(page)

    expect(page.verdicts.flatMap((verdict) => verdict.effects)).toHaveLength(0)
    for (const verdict of page.verdicts) {
      expect(verdict.pointEstimate).not.toBeNull()
    }
    expect(rendered).toContain("**이 run은 구간 근거를 봉인하지 않았다**")
    expect(rendered).toContain(
      "구간 없는 점추정이므로 개선·악화·무변화 어느 쪽의 근거로도 읽지 않는다",
    )
  })

  it("records every command in order, with each plan sealed before its own cycle", async () => {
    const page = buildSameConditionPage({
      generatedAt: GENERATED_AT,
      approval: APPROVAL,
      runs: await pair(),
    })
    const rendered = renderMarkdown(page)

    for (const scenario of ["policy-better", "worse"]) {
      const commands = page.commands.filter((command) => command.scenario === scenario)
      const seal = commands.findIndex((command) => command.argv.includes("seal"))
      const cycle = commands.findIndex((command) => command.argv[0] === "cycle")
      expect(seal).toBeGreaterThanOrEqual(0)
      expect(cycle).toBeGreaterThan(seal)
    }
    expect(rendered).toContain(
      "`goppi cycle --docker-plan plan-alias --for-self-improvement-gate --run",
    )
  })

  it("says the two runs swap one pair of harness states only when they do", async () => {
    const first = `sha256:${"1".repeat(64)}`
    const second = `sha256:${"2".repeat(64)}`
    const third = `sha256:${"3".repeat(64)}`
    // The real export produces the mirrored shape: each scenario's candidate harness is the
    // other scenario's baseline, so only the direction of the change differs.
    const mirrored = withHarnessRoles(await pair(), [
      [first, second],
      [second, first],
    ])
    const unrelated = withHarnessRoles(await pair(), [
      [first, second],
      [first, third],
    ])

    const withNote = renderMarkdown(
      buildSameConditionPage({ generatedAt: GENERATED_AT, approval: APPROVAL, runs: mirrored }),
    )
    const withoutNote = renderMarkdown(
      buildSameConditionPage({ generatedAt: GENERATED_AT, approval: APPROVAL, runs: unrelated }),
    )

    expect(withNote).toContain("서로 뒤바뀐 같은 값 한 쌍이다")
    expect(withoutNote).not.toContain("서로 뒤바뀐 같은 값 한 쌍이다")
  })

  /**
   * The degenerate shape the two swap equalities alone accept: one digest in all four roles.
   * It is the D4 fixture's own default, so this is the pair a careless predicate meets first.
   * "The same two harness states" and "opposite candidate directions" are both false there.
   */
  it("says nothing about swapped harness states when all four digests are one value", async () => {
    const runs = await pair()
    const reservations = runs.map((run) => run.source.result.reservation)
    expect(
      new Set(
        reservations.flatMap((r) => [r.baseline_snapshot_digest, r.candidate_snapshot_digest]),
      ),
    ).toHaveLength(1)

    const page = buildSameConditionPage({ generatedAt: GENERATED_AT, approval: APPROVAL, runs })

    expect(page.swappedHarnessStates).toBe(false)
    expect(renderMarkdown(page)).not.toContain("서로 뒤바뀐 같은 값 한 쌍이다")
  })

  /**
   * The substitution that makes this example possible: only `policy-better` ships a v2
   * measurement policy, so the second scenario's criteria were moved in. A page arguing that
   * the criteria were fixed before the run has to say so where the criteria are.
   */
  it("prints the policy substitution beside the criteria, with the file it came from", async () => {
    const page = buildSameConditionPage({
      generatedAt: GENERATED_AT,
      approval: APPROVAL,
      runs: await pair(),
    })
    const rendered = renderMarkdown(page)

    expect(page.policyProvenance.map((source) => source.kind)).toEqual(["own", "copied"])
    expect(rendered).toContain("**이 예시가 한 정책 교체.**")
    expect(rendered).toContain("`.goppi/examples/local/policy-better/docker-plan-authoring.json`")
    expect(rendered).toContain("`.goppi/examples/local/worse/docker-plan-authoring.json`")
    expect(rendered).toContain(
      "측정 정책 v1로 제공되어 주 지표도 최소 유의미 개선도 선언하지 않는다",
    )
    expect(rendered).toContain(
      "`goppi init example`이 생성한 저작(authoring) 파일이며 어떤 실행 결과도 아니다",
    )
    expect(rendered).toContain("`config docker-plan seal`보다 앞서고 따라서 `cycle`보다도 앞서므로")
    // Beside the criteria, not after them.
    expect(rendered.indexOf("**이 예시가 한 정책 교체.**")).toBeGreaterThan(
      rendered.indexOf("## 2. 기준"),
    )
    expect(rendered.indexOf("**이 예시가 한 정책 교체.**")).toBeLessThan(
      rendered.indexOf("| 최소 유의미 개선"),
    )
    // The substitution is in the machine-readable output too, not only the prose.
    expect(JSON.parse(renderJson(page))).toMatchObject({
      policyProvenance: [
        { kind: "own", scenario: "policy-better" },
        { kind: "copied", fromScenario: "policy-better", intoScenario: "worse" },
      ],
    })
  })

  it("credits the code path that actually produced the per-run tables", async () => {
    const rendered = renderMarkdown(
      buildSameConditionPage({ generatedAt: GENERATED_AT, approval: APPROVAL, runs: await pair() }),
    )

    expect(rendered).toContain("D4 모듈(`scripts/run-summary-table/`)의 로더와 렌더러를 호출해")
    expect(rendered).toContain("그 스크립트가 따로 돌지는 않았다")
    // The script that never ran must not be credited with having run.
    expect(rendered).not.toContain(
      "D4 스크립트(`scripts/export-run-summary-table.ts`)가 같은 산출물에 쓴 것",
    )
  })

  it("names the approval fields this export filled and denies they are a human review", async () => {
    const rendered = renderMarkdown(
      buildSameConditionPage({ generatedAt: GENERATED_AT, approval: APPROVAL, runs: await pair() }),
    )

    expect(rendered).toContain(`\`${APPROVAL.reviewerId}\` / \`${APPROVAL.decidedAt}\``)
    expect(rendered).toContain("**사람이 수행한 누출 검토가 아니다.**")
  })

  it("serialises the same values it renders", async () => {
    const page = buildSameConditionPage({
      generatedAt: GENERATED_AT,
      approval: APPROVAL,
      runs: await pair(),
    })

    const parsed: unknown = JSON.parse(renderJson(page))

    expect(parsed).toMatchObject({ schema: PAGE_SCHEMA, generatedAt: GENERATED_AT })
    expect(JSON.stringify(parsed)).toBe(JSON.stringify(page))
  })
})

describe("same-condition example: what it refuses", () => {
  it("refuses one run, because one direction alone reads as a tool that only confirms", async () => {
    const runs = await pair()

    expect(() =>
      buildSameConditionPage({
        generatedAt: GENERATED_AT,
        approval: APPROVAL,
        runs: runs.slice(0, 1),
      }),
    ).toThrow(SameConditionError)
    expect(() =>
      buildSameConditionPage({
        generatedAt: GENERATED_AT,
        approval: APPROVAL,
        runs: runs.slice(0, 1),
      }),
    ).toThrow(/exactly two completed runs/u)
  })

  it("refuses the same scenario twice", async () => {
    const runs = await pair()
    const doubled = [expectRun(runs[0]), withScenario(expectRun(runs[1]), "policy-better")]

    expect(() =>
      buildSameConditionPage({ generatedAt: GENERATED_AT, approval: APPROVAL, runs: doubled }),
    ).toThrow(/both runs are the `policy-better` scenario/u)
  })

  it("refuses a run whose plan is not the synthetic conformance profile", async () => {
    const runs = await pair({}, { second: { runner: "pi" } })

    expect(() =>
      buildSameConditionPage({ generatedAt: GENERATED_AT, approval: APPROVAL, runs }),
    ).toThrow(/seals runner profile `pi_1_8_0`/u)
  })

  it("refuses when sealing the plan reported that a model was contacted", async () => {
    const runs = await pair()
    const contacted = [
      expectRun(runs[0]),
      withRecord(expectRun(runs[1]), (record) => ({ ...record, modelContacted: true })),
    ]

    expect(() =>
      buildSameConditionPage({ generatedAt: GENERATED_AT, approval: APPROVAL, runs: contacted }),
    ).toThrow(/reported `model_contacted: true`/u)
  })

  it("refuses a run that evaluated no stage, because there is no verdict to attribute", async () => {
    const runs = await pair({}, { second: { stage: "stopped" } })

    expect(() =>
      buildSameConditionPage({ generatedAt: GENERATED_AT, approval: APPROVAL, runs }),
    ).toThrow(/evaluated no stage/u)
  })

  it("refuses a run whose view declares no criteria", async () => {
    const runs = await pair()
    const undeclared = [
      expectRun(runs[0]),
      withSource(expectRun(runs[1]), (source) => {
        const { criteria: _criteria, ...view } = source.view
        return { ...source, view }
      }),
    ]

    expect(() =>
      buildSameConditionPage({ generatedAt: GENERATED_AT, approval: APPROVAL, runs: undeclared }),
    ).toThrow(/carries no declared criteria in its run view/u)
  })

  it("refuses when a value the page calls shared is not shared", async () => {
    const runs = await pair()
    const divergent = [
      expectRun(runs[0]),
      withSource(expectRun(runs[1]), (source) => ({
        ...source,
        plan: { ...source.plan, measurement_policy_digest: `sha256:${"b".repeat(64)}` },
      })),
    ]

    expect(() =>
      buildSameConditionPage({ generatedAt: GENERATED_AT, approval: APPROVAL, runs: divergent }),
    ).toThrow(/do not share "측정 정책 digest"/u)
  })

  it("refuses when the two runs declare different criteria", async () => {
    const runs = await pair()
    const divergent = [
      expectRun(runs[0]),
      withSource(expectRun(runs[1]), (source) => {
        const criteria = source.view.criteria
        if (criteria === undefined) throw new Error("fixture must declare criteria")
        return { ...source, view: { ...source.view, criteria: { ...criteria, alpha: 0.01 } } }
      }),
    ]

    expect(() =>
      buildSameConditionPage({ generatedAt: GENERATED_AT, approval: APPROVAL, runs: divergent }),
    ).toThrow(/do not share "alpha"/u)
  })

  /**
   * The plan schema types both networks as the literal `none`, so today this branch is
   * unreachable through a parsed plan and the cast is how the test reaches it. It is kept
   * because the page opens by stating that the containers have no network: were the literal
   * ever widened, the page must refuse rather than keep printing that sentence.
   */
  it("refuses a run whose containers are not network-isolated", async () => {
    const runs = await pair()
    const networked = [
      expectRun(runs[0]),
      withSource(expectRun(runs[1]), (source) => {
        if (isLocalNativeCyclePlan(source.plan)) throw new Error("Docker fixture required")
        return {
          ...source,
          plan: {
            ...source.plan,
            verifier: { ...source.plan.verifier, network: "bridge" as "none" },
          },
        }
      }),
    ]

    expect(() =>
      buildSameConditionPage({ generatedAt: GENERATED_AT, approval: APPROVAL, runs: networked }),
    ).toThrow(/verifier network `bridge`/u)
  })

  /** Unreachable for the same reason: a conformance runner types the tuple as empty. */
  it("refuses a run that declares a credential environment name", async () => {
    const runs = await pair()
    const credentialled = [
      expectRun(runs[0]),
      withSource(expectRun(runs[1]), (source) => {
        if (isLocalNativeCyclePlan(source.plan)) throw new Error("Docker fixture required")
        return {
          ...source,
          plan: {
            ...source.plan,
            runner: {
              ...source.plan.runner,
              credential_environment_names: ["INVALID-ENV-NAME"],
            } as unknown as typeof source.plan.runner,
          },
        }
      }),
    ]

    expect(() =>
      buildSameConditionPage({
        generatedAt: GENERATED_AT,
        approval: APPROVAL,
        runs: credentialled,
      }),
    ).toThrow(/credential environment name/u)
  })
})

describe("same-condition example: where it is allowed to write", () => {
  it("defaults to the gitignored evidence directory and rejects an unknown flag", () => {
    expect(parseArguments([])).toEqual({ outDirectory: DEFAULT_OUT_DIR })
    expect(parseArguments(["--out-dir", "elsewhere"])).toEqual({ outDirectory: "elsewhere" })
    expect(() => parseArguments(["--run", "x"])).toThrow(/expected --out-dir/u)
    expect(() => parseArguments(["--out-dir"])).toThrow(/needs a value/u)
    expect(() => parseArguments(["--out-dir", "a", "--out-dir", "b"])).toThrow(/--out-dir twice/u)
  })

  it("accepts an absent, an empty, or its own directory, and refuses anybody else's", async () => {
    const empty = await directory()
    const owned = await directory()
    await writeFile(join(owned, MARKER_NAME), "{}")
    const foreign = await directory()
    await writeFile(join(foreign, "notes.md"), "someone else's work")

    await expect(assertOwnedOutDirectory(join(empty, "missing"))).resolves.toBeUndefined()
    await expect(assertOwnedOutDirectory(empty)).resolves.toBeUndefined()
    await expect(assertOwnedOutDirectory(owned)).resolves.toBeUndefined()
    await expect(assertOwnedOutDirectory(foreign)).rejects.toThrow(SameConditionError)
    await expect(assertOwnedOutDirectory(foreign)).rejects.toThrow(
      /is not empty and holds neither/u,
    )
  })

  /**
   * An export that dies midway — a stopped daemon, a dropped link, a `^C` — leaves the
   * in-progress claim and half a project tree. The next attempt has to recognise that as its
   * own; before the claim existed it refused, and the operator had a directory the tool
   * would not touch and would not tell them to delete.
   */
  it("still owns a directory an interrupted run left behind, and says what to do otherwise", async () => {
    const interrupted = await directory()
    await mkdir(join(interrupted, "projects", "policy-better"), { recursive: true })
    await writeFile(join(interrupted, IN_PROGRESS_NAME), "2026-09-18T00:00:00.000Z\n")

    await expect(assertOwnedOutDirectory(interrupted)).resolves.toBeUndefined()

    // The same shape without the claim is what an older build left; the refusal now says so.
    await rm(join(interrupted, IN_PROGRESS_NAME))
    await expect(assertOwnedOutDirectory(interrupted)).rejects.toThrow(/delete .* and run again/u)
  })

  /**
   * End to end, without Docker: the directory check runs before anything is executed, so the
   * script can be shown to exit non-zero with nothing added. "Writes nothing on refusal" is
   * the property, and a directory listing is how it is checked rather than asserted.
   */
  it("exits non-zero and adds no file when the output directory is somebody else's", async () => {
    const foreign = await directory()
    await writeFile(join(foreign, "notes.md"), "someone else's work")

    const result = await invoke(["--out-dir", foreign])

    expect(result.code).toBe(1)
    expect(result.stderr).toMatch(/is not empty and holds neither same-condition-example\.json/u)
    expect(result.stdout).toBe("")
    expect(await readdir(foreign)).toEqual(["notes.md"])
  }, 60_000)
})

/**
 * The Docker CLI override used to be passed in the child environment only, where the command
 * port never read it: an operator who pointed it at a missing binary got a normal run against
 * whatever `docker` was on `PATH`. It now reaches the port, so a missing binary refuses — at
 * `config docker-plan seal`, which is where the product checks the Docker prerequisite. That
 * is the export's behaviour when Docker is unavailable, and reaching it needs no Docker.
 */
describe("same-condition example: the Docker executable it was told to use", () => {
  it("refuses the export when the configured Docker CLI does not exist", async () => {
    const projectRoot = await directory()

    const failure = await driveScenario({
      scenario: "policy-better",
      projectRoot,
      alias: "docker-missing",
      dockerExecutable: join(projectRoot, "no-such-docker"),
    }).catch((cause: unknown) => cause)

    expect(failure).toBeInstanceOf(SameConditionError)
    expect(String(failure)).toMatch(/DOCKER_EXECUTABLE_UNAVAILABLE/u)
    expect(String(failure)).toMatch(/exited 3/u)
    expect(String(failure)).toContain("nothing is written")
  }, 120_000)
})

async function invoke(args: readonly string[]) {
  const child = spawn(process.execPath, ["--import", loader, script, ...args], {
    cwd: repositoryRoot,
    stdio: ["ignore", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk
  })
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk
  })
  const [code] = (await once(child, "close")) as [number | null, NodeJS.Signals | null]
  return { code, stdout, stderr }
}

type PairOverrides = Readonly<{
  first?: FixtureOptions
  second?: FixtureOptions
}>

/** Two loaded runs in the shape the export hands the page builder. */
async function pair(
  shared: FixtureOptions = {},
  overrides: PairOverrides = {},
): Promise<SameConditionRunInput[]> {
  const scenarios = ["policy-better", "worse"] as const
  const options = [
    { ...shared, ...overrides.first },
    { ...shared, ...overrides.second },
  ]
  const runs: SameConditionRunInput[] = []
  for (const [index, scenario] of scenarios.entries()) {
    const created = await createRunProject({ ...options[index], alias: `${scenario}-run` })
    projects.push(created)
    const source = await loadRunSummarySource({
      projectRoot: created.root,
      alias: created.alias,
      generatedAt: GENERATED_AT,
    })
    runs.push({
      record: record(scenario, created),
      source,
      table: buildRunSummaryTable(source),
      summaryPath: `run-summary-${scenario}.md`,
    })
  }
  return runs
}

function record(scenario: string, created: RunProject): ScenarioRun {
  return {
    scenario: scenario as ScenarioRun["scenario"],
    projectRoot: created.root,
    alias: created.alias,
    planAlias: "plan-alias",
    planDigest: created.plan.content_digest,
    modelContacted: false,
    declaredPolicy: created.plan.measurement_policy,
    // The real export copies `policy-better`'s generated policy into the second scenario,
    // because only `policy-better` ships measurement policy v2.
    policySource:
      scenario === "policy-better"
        ? {
            kind: "own",
            scenario,
            path: ".goppi/examples/local/policy-better/docker-plan-authoring.json",
          }
        : {
            kind: "copied",
            fromScenario: "policy-better",
            fromPath: ".goppi/examples/local/policy-better/docker-plan-authoring.json",
            intoScenario: scenario,
            intoPath: `.goppi/examples/local/${scenario}/docker-plan-authoring.json`,
          },
    commands: [
      { argv: ["init", "--target", "harness", "--json"], exitCode: 0 },
      { argv: ["init", "example", "--scenario", scenario, "--json"], exitCode: 0 },
      {
        argv: [
          "config",
          "docker-plan",
          "seal",
          "--for-self-improvement-gate",
          "--spec",
          "plan.json",
          "--json",
        ],
        exitCode: 0,
      },
      {
        argv: [
          "cycle",
          "--docker-plan",
          "plan-alias",
          "--for-self-improvement-gate",
          "--run",
          created.alias,
          "--json",
        ],
        exitCode: 0,
      },
    ],
  }
}

/**
 * Re-seats each run's baseline and candidate harness digests. The fixture writes the same
 * digest into both roles of both runs, so a test that wants to tell the mirrored shape from
 * an unrelated one has to say which four values it means.
 */
function withHarnessRoles(
  runs: readonly SameConditionRunInput[],
  roles: readonly (readonly [string, string])[],
): SameConditionRunInput[] {
  return runs.map((run, index) => {
    const role = roles[index]
    if (role === undefined) throw new Error("expected a role pair per run")
    return withSource(run, (source) => ({
      ...source,
      result: {
        ...source.result,
        reservation: {
          ...source.result.reservation,
          baseline_snapshot_digest: role[0],
          candidate_snapshot_digest: role[1],
        },
      },
    }))
  })
}

function withSource(
  run: SameConditionRunInput,
  change: (source: RunSummarySource) => RunSummarySource,
): SameConditionRunInput {
  const source = change(run.source)
  return { ...run, source, table: buildRunSummaryTable(source) }
}

function withRecord(
  run: SameConditionRunInput,
  change: (record: ScenarioRun) => ScenarioRun,
): SameConditionRunInput {
  return { ...run, record: change(run.record) }
}

function withScenario(run: SameConditionRunInput, scenario: string): SameConditionRunInput {
  return withRecord(run, (existing) => ({
    ...existing,
    scenario: scenario as ScenarioRun["scenario"],
  }))
}

function expectRun(run: SameConditionRunInput | undefined): SameConditionRunInput {
  if (run === undefined) throw new Error("expected a run")
  return run
}

async function directory(): Promise<string> {
  const created = await mkdtemp(join(tmpdir(), "goppi-same-condition-"))
  directories.push(created)
  return created
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1
}
