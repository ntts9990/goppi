import { execFileSync, spawnSync } from "node:child_process"
import { randomBytes, randomInt } from "node:crypto"

import { describe, expect, it } from "vitest"
import type { CompanionTestVerifierBody } from "../../src/evalset/companion-test-verifier-body.js"
import {
  COMPANION_TEST_SUPPORT_FILE_LIMIT,
  CompanionTestVerifierBodySchema,
} from "../../src/evalset/companion-test-verifier-body.js"
import {
  AGENT_ANSWER_REJECTION,
  AGENT_ANSWER_REJECTIONS,
  COMPANION_TEST_INDETERMINATE,
} from "../../src/measurement/observation-contracts.js"
import { DEFAULT_PI_ASSISTANT_OUTPUT_LIMIT_BYTES } from "../../src/runner/pi-live.js"
import {
  COMPANION_TEST_ANSWER_BYTE_LIMIT,
  COMPANION_TEST_CANARY_ASSERTIONS,
  COMPANION_TEST_CANARY_PATH_PREFIX,
  COMPANION_TEST_CANARY_PATH_SUFFIX,
  COMPANION_TEST_CANARY_SPEC,
  COMPANION_TEST_CONFIG_DIR_PREFIX,
  COMPANION_TEST_CONFIG_FILE_NAME,
  COMPANION_TEST_REPORT_DIR_PREFIX,
  COMPANION_TEST_SETUP_FILE_NAME,
  COMPANION_TEST_VERIFIER_SCRIPT,
  COMPANION_TEST_VITE_CACHE_DIR,
  COMPANION_TEST_WORKSPACE,
  COMPANION_TEST_WORKSPACE_ROOT,
  judgeVitestReport,
  validateCandidateAnswer,
} from "../../src/verifier/companion-test-script.js"

const BODY: CompanionTestVerifierBody = CompanionTestVerifierBodySchema.parse({
  schema: "goppi.companion_test_verifier_body.v1",
  case_id: "git-0fa59d61aaaa",
  parent_commit: "0".repeat(40),
  parent_tree: "1".repeat(40),
  lockfile_blob: "2".repeat(40),
  pinned_tests: [
    { path: "tests/alpha.test.ts", sha256: "a".repeat(64), test_count: 2 },
    { path: "tests/beta.test.ts", sha256: "b".repeat(64), test_count: 1 },
  ],
  allowed_write_paths: ["src/alpha.ts", "src/beta.ts"],
  vitest_args: ["run", "--maxWorkers=1", "--reporter=json"],
})

describe("companion test vitest judgment", () => {
  it("fails closed when every pinned file reports its pinned count of passes", () => {
    const report = vitestReport([
      { name: "/tmp/goppi-companion/work/tests/alpha.test.ts", statuses: ["passed", "passed"] },
      { name: "/tmp/goppi-companion/work/tests/beta.test.ts", statuses: ["passed"] },
    ])

    expect(judgeVitestReport(report, BODY, CANARY_PATH)).toEqual({ kind: "indeterminate" })
  })

  it("returns a false verdict when the counts match and a pinned test failed", () => {
    const report = vitestReport([
      { name: "/tmp/goppi-companion/work/tests/alpha.test.ts", statuses: ["passed", "failed"] },
      { name: "/tmp/goppi-companion/work/tests/beta.test.ts", statuses: ["passed"] },
    ])

    expect(judgeVitestReport(report, BODY, CANARY_PATH)).toEqual({ kind: "binary", value: false })
  })

  it("is indeterminate for a missing report, a missing pinned file or an unparsed report", () => {
    const partial = vitestReport([
      { name: "/tmp/goppi-companion/work/tests/alpha.test.ts", statuses: ["passed", "passed"] },
    ])

    for (const report of [undefined, null, "", {}, { testResults: {} }, partial]) {
      expect(judgeVitestReport(report, BODY, CANARY_PATH)).toEqual({ kind: "indeterminate" })
    }
  })

  it("is indeterminate when a pinned file collects a different number of tests", () => {
    const zeroCollected = vitestReport([
      { name: "/tmp/goppi-companion/work/tests/alpha.test.ts", statuses: [] },
      { name: "/tmp/goppi-companion/work/tests/beta.test.ts", statuses: ["passed"] },
    ])
    const extraCollected = vitestReport([
      {
        name: "/tmp/goppi-companion/work/tests/alpha.test.ts",
        statuses: ["passed", "passed", "passed"],
      },
      { name: "/tmp/goppi-companion/work/tests/beta.test.ts", statuses: ["passed"] },
    ])

    for (const report of [zeroCollected, extraCollected]) {
      expect(judgeVitestReport(report, BODY, CANARY_PATH)).toEqual({ kind: "indeterminate" })
    }
  })

  it("is indeterminate for a status that is neither passed nor failed", () => {
    const report = vitestReport([
      { name: "/tmp/goppi-companion/work/tests/alpha.test.ts", statuses: ["passed", "skipped"] },
      { name: "/tmp/goppi-companion/work/tests/beta.test.ts", statuses: ["passed"] },
    ])

    expect(judgeVitestReport(report, BODY, CANARY_PATH)).toEqual({ kind: "indeterminate" })
  })

  it("is indeterminate when one pinned path matches more than one reported file", () => {
    const report = vitestReport(
      [
        { name: "/tmp/goppi-companion/work/tests/alpha.test.ts", statuses: ["passed", "passed"] },
        { name: "/elsewhere/tests/alpha.test.ts", statuses: ["passed", "passed"] },
        { name: "/tmp/goppi-companion/work/tests/beta.test.ts", statuses: ["passed"] },
      ],
      { numTotalTests: 8 },
    )

    expect(judgeVitestReport(report, BODY, CANARY_PATH)).toEqual({ kind: "indeterminate" })
  })

  it("is indeterminate when a pinned file's own count is wrong but the total still adds up", () => {
    // alpha is pinned at 2 and beta at 1; swapping them keeps numTotalTests at 8, so only
    // the per-file rule can catch it.
    const report = vitestReport([
      { name: "/tmp/goppi-companion/work/tests/alpha.test.ts", statuses: ["passed"] },
      { name: "/tmp/goppi-companion/work/tests/beta.test.ts", statuses: ["passed", "passed"] },
    ])

    expect(report.numTotalTests).toBe(8)
    expect(judgeVitestReport(report, BODY, CANARY_PATH)).toEqual({ kind: "indeterminate" })
  })

  it("is indeterminate when the report's total does not match the pinned and canary counts", () => {
    const report = vitestReport(
      [
        { name: "/tmp/goppi-companion/work/tests/alpha.test.ts", statuses: ["passed", "passed"] },
        { name: "/tmp/goppi-companion/work/tests/beta.test.ts", statuses: ["passed"] },
      ],
      { numTotalTests: 9 },
    )

    expect(judgeVitestReport(report, BODY, CANARY_PATH)).toEqual({ kind: "indeterminate" })
  })
})

describe("companion test matcher canary", () => {
  const pinnedPassing = [
    { name: "/tmp/goppi-companion/work/tests/alpha.test.ts", statuses: ["passed", "passed"] },
    { name: "/tmp/goppi-companion/work/tests/beta.test.ts", statuses: ["passed"] },
  ]

  it("still refuses a positive verdict when the canary reports its expected statuses", () => {
    const report = vitestReport(pinnedPassing)

    expect(judgeVitestReport(report, BODY, CANARY_PATH)).toEqual({ kind: "indeterminate" })
  })

  it("is indeterminate when every canary assertion passed, the matcher-tamper signature", () => {
    // Candidate code can patch the matchers, so the
    // deliberately false assertions come back passed and the pinned suite looks green.
    const allPassed = vitestReport(pinnedPassing, {
      canary: canaryFile(COMPANION_TEST_CANARY_ASSERTIONS.map(() => "passed")),
    })

    expect(judgeVitestReport(allPassed, BODY, CANARY_PATH)).toEqual({ kind: "indeterminate" })
  })

  it("is indeterminate when a single false canary assertion passed", () => {
    const statuses = COMPANION_TEST_CANARY_ASSERTIONS.map(({ status }, index) =>
      index === 0 ? "passed" : status,
    )

    expect(
      judgeVitestReport(
        vitestReport(pinnedPassing, { canary: canaryFile(statuses) }),
        BODY,
        CANARY_PATH,
      ),
    ).toEqual({ kind: "indeterminate" })
  })

  it("is indeterminate when the canary's own passing assertion failed", () => {
    const statuses = COMPANION_TEST_CANARY_ASSERTIONS.map(({ status }, index) =>
      index === COMPANION_TEST_CANARY_ASSERTIONS.length - 1 ? "failed" : status,
    )

    expect(
      judgeVitestReport(
        vitestReport(pinnedPassing, { canary: canaryFile(statuses) }),
        BODY,
        CANARY_PATH,
      ),
    ).toEqual({ kind: "indeterminate" })
  })

  it("is indeterminate when the canary entry is missing or reported twice", () => {
    const missing = vitestReport(pinnedPassing, { canary: null })
    const duplicated = {
      ...vitestReport(pinnedPassing),
      testResults: [...vitestReport(pinnedPassing).testResults, ...vitestReport([]).testResults],
    }

    expect(judgeVitestReport(missing, BODY, CANARY_PATH)).toEqual({ kind: "indeterminate" })
    expect(judgeVitestReport(duplicated, BODY, CANARY_PATH)).toEqual({ kind: "indeterminate" })
  })

  it("is indeterminate when the canary reports a renamed assertion title", () => {
    const renamed: ReportFile = {
      ...canaryFile(),
      titles: COMPANION_TEST_CANARY_ASSERTIONS.map(({ title }, index) =>
        index === 0 ? `${title} (renamed)` : title,
      ),
    }

    expect(
      judgeVitestReport(vitestReport(pinnedPassing, { canary: renamed }), BODY, CANARY_PATH),
    ).toEqual({ kind: "indeterminate" })
  })

  it("never lets the canary entry satisfy a pinned test match", () => {
    // A body that pins the canary's own path must still fail: the canary is filtered out
    // of the pinned candidates before matching.
    const pinnedAtCanary = CompanionTestVerifierBodySchema.parse({
      ...JSON.parse(JSON.stringify(BODY)),
      pinned_tests: [{ path: CANARY_PATH, sha256: "a".repeat(64), test_count: 5 }],
    })

    expect(
      judgeVitestReport(vitestReport([], { numTotalTests: 10 }), pinnedAtCanary, CANARY_PATH),
    ).toEqual({ kind: "indeterminate" })
  })

  it("refuses a pinned file whose own status contradicts its assertions", () => {
    // What the setup tripwire produces when the matchers were patched: every assertion
    // reports passed while vitest marks the file failed because the afterAll hook threw.
    const forged = vitestReport([
      {
        name: "/tmp/goppi-companion/work/tests/alpha.test.ts",
        statuses: ["passed", "passed"],
        status: "failed",
      },
      { name: "/tmp/goppi-companion/work/tests/beta.test.ts", statuses: ["passed"] },
    ])

    expect(judgeVitestReport(forged, BODY, CANARY_PATH)).toEqual({ kind: "indeterminate" })
  })

  it("refuses a pinned file marked passed while holding a failed assertion", () => {
    const impossible = vitestReport([
      {
        name: "/tmp/goppi-companion/work/tests/alpha.test.ts",
        statuses: ["passed", "failed"],
        status: "passed",
      },
      { name: "/tmp/goppi-companion/work/tests/beta.test.ts", statuses: ["passed"] },
    ])

    expect(judgeVitestReport(impossible, BODY, CANARY_PATH)).toEqual({ kind: "indeterminate" })
  })

  it("refuses a canary entry whose own status does not report its failures", () => {
    const softened: ReportFile = { ...canaryFile(), status: "passed" }

    expect(
      judgeVitestReport(vitestReport(pinnedPassing, { canary: softened }), BODY, CANARY_PATH),
    ).toEqual({ kind: "indeterminate" })
  })

  it("checks the same four matchers from inside each test file through a setup hook", () => {
    // The spec file cannot see a per-file matcher patch, because vitest gives each test
    // file its own module registry. The setup file is loaded into that registry.
    const source = buildSetupSource()

    for (const matcher of [".toBe(", ".toEqual(", ".toBeFalsy()", ".toThrow()"]) {
      expect(source).toContain(matcher)
    }
    expect(source).toContain("afterAll(")
    expect(source).toContain("GOPPI_MATCHER_TAMPER_")
    // Registered before the candidate's modules are imported, so a later patch of
    // afterAll cannot unregister it.
    expect(source.indexOf("afterAll(")).toBeLessThan(source.indexOf("check("))
  })

  it("draws the tripwire's operands fresh per run so they cannot be special-cased", () => {
    const first = buildSetupSource()
    const second = buildSetupSource()

    expect(first).not.toBe(second)
    // Each generated assertion must actually be false, or the tripwire would fire on an
    // honest run: the two toBe operands differ, and so do the two toEqual arrays.
    for (const source of [first, second]) {
      const toBe = /expect\((\d+)\)\.toBe\((\d+)\)/u.exec(source)
      const toEqual = /expect\(\[(\d+), (\d+)\]\)\.toEqual\(\[(\d+), (\d+)\]\)/u.exec(source)
      const falsy = /expect\((\d+)\)\.toBeFalsy\(\)/u.exec(source)
      if (toBe === null || toEqual === null || falsy === null) throw new Error("missing assertion")
      expect(toBe[1]).not.toBe(toBe[2])
      expect(toEqual[1]).not.toBe(toEqual[3])
      expect(toEqual[2]).not.toBe(toEqual[4])
      expect(Number(falsy[1])).toBeGreaterThan(0)
    }
    // The tamper marker is per run too, so it cannot be grepped for by a fixed string.
    const markers = [first, second].map(
      (source) => /GOPPI_MATCHER_TAMPER_[a-f0-9]{16}/u.exec(source)?.[0],
    )
    expect(markers[0]).toBeDefined()
    expect(markers[0]).not.toBe(markers[1])
  })

  it("keeps the tripwire out of the workspace the candidate's code can list", () => {
    // The old copy lived in WORK, which is vitest root and the child's cwd, so candidate
    // code could readdirSync(process.cwd()), read the four fixed assertions and
    // special-case them. It now sits in the random config directory beside the workspace.
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      `const SETUP_FILE = CONFIG_DIR + '/${COMPANION_TEST_SETUP_FILE_NAME}';`,
    )
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      "writeGeneratedFile(SETUP_FILE, buildSetupSource());",
    )
    expect(COMPANION_TEST_VERIFIER_SCRIPT).not.toContain("writeWorkFile(SETUP_FILE")
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("    test: { setupFiles: [SETUP_FILE] }")
  })

  it("emits a spec whose assertions match the statuses the judge demands", () => {
    expect(COMPANION_TEST_CANARY_ASSERTIONS.length).toBeGreaterThanOrEqual(5)
    expect(
      COMPANION_TEST_CANARY_ASSERTIONS.filter(({ status }) => status === "failed").length,
    ).toBeGreaterThanOrEqual(4)
    expect(COMPANION_TEST_CANARY_ASSERTIONS.some(({ status }) => status === "passed")).toBe(true)
    for (const { title } of COMPANION_TEST_CANARY_ASSERTIONS) {
      expect(COMPANION_TEST_CANARY_SPEC).toContain(JSON.stringify(title))
    }
    // Four different matchers, so tampering with one is not enough to pass the tripwire.
    for (const matcher of ["toBe(2)", "toEqual([2])", "toBeFalsy()", "toThrow()"]) {
      expect(COMPANION_TEST_CANARY_SPEC).toContain(matcher)
    }
  })
})

describe("companion test answer admission", () => {
  it("accepts a subset of the allowed write paths", () => {
    const answer = candidateAnswer([{ path: "src/alpha.ts", content: "export const a = 1\n" }])

    expect(validateCandidateAnswer(answer, BODY, COMPANION_TEST_ANSWER_BYTE_LIMIT)).toEqual({
      kind: "valid",
      files: [{ path: "src/alpha.ts", content: "export const a = 1\n" }],
    })
  })

  /**
   * A reply that never parses and one that parses into the wrong shape are different failures
   * with different fixes, and aggregate refusal counts cannot tell them apart. The fenced block
   * is here because it is the shape a coding model reaches for when asked for JSON, and the
   * instruction asking for "one JSON object and nothing else" does not prevent it.
   */
  it("separates a reply that is not JSON from one that is JSON in the wrong shape", () => {
    for (const answer of [
      "not json",
      `\`\`\`json\n${candidateAnswer([{ path: "src/alpha.ts", content: "export const a = 1\n" }])}\n\`\`\``,
      `Here is the fix:\n${candidateAnswer([{ path: "src/alpha.ts", content: "export const a = 1\n" }])}`,
      candidateAnswer([{ path: "src/alpha.ts", content: "export const a = 1\n" }]).slice(0, 20),
    ]) {
      expect(validateCandidateAnswer(answer, BODY, COMPANION_TEST_ANSWER_BYTE_LIMIT)).toEqual({
        kind: "indeterminate",
        reason: "answer_not_json",
      })
    }

    for (const answer of [
      "[]",
      JSON.stringify({ schema: "goppi.other.v1", case_id: BODY.case_id, files: [] }),
      JSON.stringify({ ...JSON.parse(candidateAnswer([])), extra: 1 }),
      candidateAnswer([]),
    ]) {
      expect(validateCandidateAnswer(answer, BODY, COMPANION_TEST_ANSWER_BYTE_LIMIT)).toEqual({
        kind: "indeterminate",
        reason: "answer_malformed",
      })
    }
  })

  it("refuses an answer addressed to another case", () => {
    const answer = JSON.stringify({
      schema: "goppi.companion_test_candidate_answer.v1",
      case_id: "git-000000000000",
      files: [{ path: "src/alpha.ts", content: "" }],
    })

    expect(validateCandidateAnswer(answer, BODY, COMPANION_TEST_ANSWER_BYTE_LIMIT)).toEqual({
      kind: "indeterminate",
      reason: "answer_case_mismatch",
    })
  })

  it("refuses a path outside the allowed list, including a pinned test path", () => {
    for (const path of [
      "tests/alpha.test.ts",
      "src/other.ts",
      "../src/alpha.ts",
      "/src/alpha.ts",
    ]) {
      expect(
        validateCandidateAnswer(
          candidateAnswer([{ path, content: "" }]),
          BODY,
          COMPANION_TEST_ANSWER_BYTE_LIMIT,
        ),
      ).toEqual({ kind: "indeterminate", reason: "answer_path_not_allowed" })
    }
  })

  it("refuses a duplicated path", () => {
    const answer = candidateAnswer([
      { path: "src/alpha.ts", content: "first" },
      { path: "src/alpha.ts", content: "second" },
    ])

    expect(validateCandidateAnswer(answer, BODY, COMPANION_TEST_ANSWER_BYTE_LIMIT)).toEqual({
      kind: "indeterminate",
      reason: "answer_duplicate_path",
    })
  })

  it("refuses an answer over the byte limit, whether whole or in total content", () => {
    const wholeAnswer = candidateAnswer([{ path: "src/alpha.ts", content: "x".repeat(64) }])
    const twoFiles = candidateAnswer([
      { path: "src/alpha.ts", content: "x".repeat(24) },
      { path: "src/beta.ts", content: "y".repeat(24) },
    ])

    expect(validateCandidateAnswer(wholeAnswer, BODY, 32)).toEqual({
      kind: "indeterminate",
      reason: "answer_byte_limit",
    })
    expect(validateCandidateAnswer(twoFiles, BODY, 40)).toEqual({
      kind: "indeterminate",
      reason: "answer_byte_limit",
    })
  })
})

describe("companion test container script", () => {
  it("is transportable as verifier argv and takes the verdict only from the report", () => {
    expect(COMPANION_TEST_VERIFIER_SCRIPT).not.toContain("\0")
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("goppi.verifier_response.v2")
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("O_NOFOLLOW")
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("lstatSync")
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("--outputFile=")
    // The child's exit status is a gate, never a verdict: a signal or any status other
    // than vitest's 0 and 1 returns null before the report is read, and the verdict
    // itself still comes from the per-assertion statuses in that report.
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("const result = runVitest(body);")
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("if (result.signal !== null) return null;")
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      "if (result.status !== 0 && result.status !== 1) return null;",
    )
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("matches[0].assertionResults")
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      "return statuses.indexOf('failed') !== -1 ? { kind: 'binary', value: false } : null;",
    )
  })

  it("writes the vitest report to an unpredictable path outside the workspace", () => {
    expect(COMPANION_TEST_REPORT_DIR_PREFIX.startsWith(`${COMPANION_TEST_WORKSPACE_ROOT}/`)).toBe(
      false,
    )
    expect(COMPANION_TEST_REPORT_DIR_PREFIX.startsWith(`${COMPANION_TEST_WORKSPACE}/`)).toBe(false)
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      `const REPORT_DIR = '${COMPANION_TEST_REPORT_DIR_PREFIX}' + crypto.randomBytes(16).toString('hex');`,
    )
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("fs.mkdirSync(REPORT_DIR, { mode: 0o700 });")
    // The report must be a real file that postdates the spawn, so a planted or linked
    // one is indeterminate rather than a verdict.
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      "if (!stats.isFile() || stats.isSymbolicLink()) return null;",
    )
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("if (stats.mtimeMs < startedAt) return null;")
  })

  it("keeps its workspace off the read-only filesystem a v1 request runs under", () => {
    expect(COMPANION_TEST_WORKSPACE_ROOT).toBe("/tmp/goppi-companion")
    expect(COMPANION_TEST_WORKSPACE.startsWith(`${COMPANION_TEST_WORKSPACE_ROOT}/`)).toBe(true)
    expect(COMPANION_TEST_REPORT_DIR_PREFIX.startsWith("/tmp/")).toBe(true)
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(`const WORK = '${COMPANION_TEST_WORKSPACE}'`)
    expect(COMPANION_TEST_VERIFIER_SCRIPT).not.toContain("'/work")
  })

  it("follows no symlink when it stages the workspace or writes a file", () => {
    // Every directory and file the script reads out of the image is lstat-checked, so a
    // symlink planted in a case directory cannot redirect a read or a write.
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("function realDirectory(path) {")
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("function realFile(path) {")
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      "if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error('NOT_A_DIRECTORY');",
    )
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      "if (!stats.isFile() || stats.isSymbolicLink()) throw new Error('NOT_A_FILE');",
    )
    // writeWorkFile refuses a symlinked path component and opens the target O_NOFOLLOW.
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      "if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error('PATH_COMPONENT');",
    )
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("fs.constants.O_NOFOLLOW;")
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("fs.openSync(target, flags, 0o644)")
    // Copying the parent tree keeps symlinks as symlinks instead of following them.
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("{ recursive: true, verbatimSymlinks: true }")
  })

  it("refuses a verifier body whose shape it cannot trust", () => {
    const rejected = [
      { case_id: "not-a-case-id" },
      { case_id: "git-0FA59D61AAAA" },
      { pinned_tests: [] },
      { pinned_tests: [{ path: "../escape.test.ts", sha256: "a".repeat(64), test_count: 1 }] },
      { pinned_tests: [{ path: "tests/alpha.test.ts", sha256: 1, test_count: 1 }] },
      { pinned_tests: [{ path: "tests/alpha.test.ts", sha256: "a".repeat(64), test_count: 0 }] },
      { allowed_write_paths: [7] },
      { allowed_write_paths: ["src/../../escape.ts"] },
      { allowed_write_paths: ["/src/absolute.ts"] },
      { allowed_write_paths: ["tests/alpha.test.ts"] },
      { allowed_write_paths: ["src/alpha.ts", "lib/outside.ts"] },
      { vitest_args: [{ run: true }] },
      { support_files: "tests/helper.ts" },
      { support_files: [{ path: "tests/helper.ts" }] },
      { support_files: [{ path: "tests/helper.test.ts", sha256: "c".repeat(64) }] },
      { support_files: [{ path: "src/helper.ts", sha256: "c".repeat(64) }] },
      { support_files: [{ path: "tests/../src/helper.ts", sha256: "c".repeat(64) }] },
      { support_files: [{ path: "tests/helper.ts", sha256: "C".repeat(64) }] },
    ]

    for (const override of rejected) {
      const body = { ...JSON.parse(JSON.stringify(BODY)), ...override }
      const stdout = runScript(
        verifierRequest(candidateAnswer([{ path: "src/alpha.ts", content: "" }]), body),
      )

      // A body the script cannot trust is its own trouble, never the agent's.
      expect(JSON.parse(stdout)).toMatchObject({
        case_id: BODY.case_id,
        outcome: { kind: "indeterminate", reason: "companion_test_indeterminate" },
      })
    }
  })

  it("overlays the canary spec at a random path and judges it before any pinned test", () => {
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      `const CANARY_SPEC = ${JSON.stringify(COMPANION_TEST_CANARY_SPEC)};`,
    )
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      `const CANARY_ASSERTIONS = ${JSON.stringify(COMPANION_TEST_CANARY_ASSERTIONS)};`,
    )
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      `const CANARY_PATH = '${COMPANION_TEST_CANARY_PATH_PREFIX}' +`,
    )
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("crypto.randomBytes(16).toString('hex')")
    // Written into the workspace, handed to vitest, and required to hold before the
    // pinned statuses are even collected.
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      "writeWorkFile(CANARY_PATH, Buffer.from(CANARY_SPEC, 'utf8'));",
    )
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(".concat([CANARY_PATH]);")
    // The setup file and its generated config are what reach inside each test file.
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("function buildSetupSource() {")
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("writeGeneratedConfig();")
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("'--config', CONFIG_FILE")
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      "if (!fileStatusAgrees(matches[0].status, fileStatuses)) return null;",
    )
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      "if (canaryEntries.length !== 1 || !canaryHolds(canaryEntries[0])) return null;",
    )
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      "if (report.numTotalTests !== expectedTotal) return null;",
    )
    // The canary is excluded from the pinned candidates before matching.
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      "const pinnedEntries = report.testResults.filter(function (entry) {",
    )
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("!reportsPath(entry.name, CANARY_PATH);")
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("const matches = pinnedEntries.filter(")
  })

  it("keeps the generated config outside the workspace so vite can bundle it", () => {
    // vite writes its config bundle into the nearest node_modules above the config file.
    // Inside the workspace that is a read-only symlink into the image, and the mkdir
    // fails with ENOENT, which vite does not treat as a reason to fall back.
    expect(COMPANION_TEST_CONFIG_DIR_PREFIX.startsWith(`${COMPANION_TEST_WORKSPACE}/`)).toBe(false)
    expect(COMPANION_TEST_CONFIG_DIR_PREFIX.startsWith(`${COMPANION_TEST_WORKSPACE_ROOT}/`)).toBe(
      true,
    )
    expect(COMPANION_TEST_VITE_CACHE_DIR.startsWith(`${COMPANION_TEST_WORKSPACE}/`)).toBe(false)
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      `const CONFIG_DIR = '${COMPANION_TEST_CONFIG_DIR_PREFIX}' + crypto.randomBytes(16).toString('hex');`,
    )
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      `const CONFIG_FILE = CONFIG_DIR + '/${COMPANION_TEST_CONFIG_FILE_NAME}';`,
    )
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("fs.mkdirSync(CONFIG_DIR, { mode: 0o700 });")
    // root still points at the workspace, so the pinned paths resolve there. The setup
    // file is passed absolute and lives outside root, which vitest accepts.
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("    root: WORK,")
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("    cacheDir: VITE_CACHE_DIR,")
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("    test: { setupFiles: [SETUP_FILE] }")
  })

  it("admits a body that lists support files and refuses a malformed support entry", () => {
    const withSupport = (support: unknown) =>
      parseBody({ ...JSON.parse(JSON.stringify(BODY)), support_files: support })

    expect(parseBody(JSON.parse(JSON.stringify(BODY)))).not.toBeNull()
    expect(withSupport([])).not.toBeNull()
    expect(
      withSupport([
        { path: "tests/architecture/module-boundaries-dependencies.ts", sha256: "c".repeat(64) },
        { path: "tests/reviews/store-race-worker.ts", sha256: "d".repeat(64) },
      ]),
    ).not.toBeNull()
    for (const support of [
      "tests/helper.ts",
      [null],
      [{ path: "tests/helper.ts" }],
      // A file that is itself a test carries a test count and belongs in pinned_tests.
      [{ path: "tests/helper.test.ts", sha256: "c".repeat(64) }],
      [{ path: "tests/helper.test.mts", sha256: "c".repeat(64) }],
      [{ path: "tests/helper.test.js", sha256: "c".repeat(64) }],
      [{ path: "tests/helper.spec.ts", sha256: "c".repeat(64) }],
      [{ path: "tests/helper.test.tsx", sha256: "c".repeat(64) }],
      [{ path: "src/helper.ts", sha256: "c".repeat(64) }],
      [{ path: "tests/../src/helper.ts", sha256: "c".repeat(64) }],
      [{ path: "/tests/helper.ts", sha256: "c".repeat(64) }],
      [{ path: "tests/helper.ts", sha256: "C".repeat(64) }],
      [{ path: "tests/helper.ts", sha256: "c".repeat(63) }],
      // One past the ceiling the schema sets.
      Array.from({ length: COMPANION_TEST_SUPPORT_FILE_LIMIT + 1 }, (_, index) => ({
        path: `tests/helper-${String(index).padStart(3, "0")}.ts`,
        sha256: "c".repeat(64),
      })),
    ]) {
      expect(withSupport(support)).toBeNull()
    }
    // The ceiling itself is still admitted.
    expect(
      withSupport(
        Array.from({ length: COMPANION_TEST_SUPPORT_FILE_LIMIT }, (_, index) => ({
          path: `tests/helper-${String(index).padStart(3, "0")}.ts`,
          sha256: "c".repeat(64),
        })),
      ),
    ).not.toBeNull()
    // A pinned test need not be spelled `.test.ts`, so the same path can reach both lists;
    // overlaying it twice would let the support bytes replace the measurement.
    expect(
      parseBody({
        ...JSON.parse(JSON.stringify(BODY)),
        pinned_tests: [{ path: "tests/shared.ts", sha256: "a".repeat(64), test_count: 1 }],
        support_files: [{ path: "tests/shared.ts", sha256: "c".repeat(64) }],
      }),
    ).toBeNull()
    expect(
      parseBody({
        ...JSON.parse(JSON.stringify(BODY)),
        pinned_tests: [{ path: "tests/shared.ts", sha256: "a".repeat(64), test_count: 1 }],
        support_files: [{ path: "tests/other.ts", sha256: "c".repeat(64) }],
      }),
    ).not.toBeNull()
  })

  it("overlays each support file from the image after the pinned tests, at its digest", () => {
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      "function overlaySupportFiles(caseRoot, body) {",
    )
    // Staged beside the pinned tests in the verifier image, so the runner image loses
    // both on the same list.
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      "    const source = caseRoot + '/verifier-tests/' + support.path;",
    )
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      "    if (digest !== support.sha256) throw new Error('SUPPORT_FILE_DIGEST');",
    )
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain("    writeWorkFile(support.path, bytes);")
    // A symlink planted at the source is refused the way a pinned test's would be.
    const overlaySource = /function overlaySupportFiles\(caseRoot, body\) \{[\s\S]*?\n\}/u.exec(
      COMPANION_TEST_VERIFIER_SCRIPT,
    )
    if (overlaySource === null) throw new Error("the script no longer defines overlaySupportFiles")
    expect(overlaySource[0]).toContain("realFile(source);")
    const pinnedCall = COMPANION_TEST_VERIFIER_SCRIPT.indexOf(
      "  overlayPinnedTests(caseRoot, body);",
    )
    const supportCall = COMPANION_TEST_VERIFIER_SCRIPT.indexOf(
      "  overlaySupportFiles(caseRoot, body);",
    )
    const canaryWrite = COMPANION_TEST_VERIFIER_SCRIPT.indexOf(
      "writeWorkFile(CANARY_PATH, Buffer.from(CANARY_SPEC, 'utf8'));",
    )
    expect(pinnedCall).toBeGreaterThan(0)
    expect(supportCall).toBeGreaterThan(pinnedCall)
    expect(canaryWrite).toBeGreaterThan(supportCall)
  })

  it("keeps the verdict blind to the support files", () => {
    // Support files register no suite, so the report never names them and the judge has
    // no reason to mention them: a support file can only ever change what a pinned test
    // observes, never what counts as a pass.
    const judgeSource = /function judge\(body, startedAt\) \{[\s\S]*?\n\}/u.exec(
      COMPANION_TEST_VERIFIER_SCRIPT,
    )
    if (judgeSource === null) throw new Error("the container script no longer defines judge")
    expect(judgeSource[0]).not.toContain("support")
    // The same holds for the TypeScript twin the unit tests judge with.
    expect(
      judgeVitestReport(
        vitestReport([
          { name: "/tmp/goppi-companion/work/tests/alpha.test.ts", statuses: ["passed", "passed"] },
          { name: "/tmp/goppi-companion/work/tests/beta.test.ts", statuses: ["passed"] },
        ]),
        CompanionTestVerifierBodySchema.parse({
          ...JSON.parse(JSON.stringify(BODY)),
          support_files: [{ path: "tests/helper.ts", sha256: "c".repeat(64) }],
        }),
        CANARY_PATH,
      ),
    ).toEqual({ kind: "indeterminate" })
  })

  it("holds every allowed write path to the same rule as the schema", () => {
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      "if (!isRelativePath(path) || path.slice(0, 4) !== 'src/') return null;",
    )
  })

  it("derives its byte ceiling from the exported constant", () => {
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      `const ANSWER_BYTE_LIMIT = ${COMPANION_TEST_ANSWER_BYTE_LIMIT};`,
    )
  })

  it("seals the same answer limit the runner applies", () => {
    // The paired runner applies its default limit to the final text, and this value is written
    // into the sealed argv. Equal, so both arms and both sides draw the line at the same byte.
    expect(COMPANION_TEST_ANSWER_BYTE_LIMIT).toBe(DEFAULT_PI_ASSISTANT_OUTPUT_LIMIT_BYTES)
  })

  it("parses as JavaScript so a syntax error cannot reach an image build", () => {
    expect(() => new Function(COMPANION_TEST_VERIFIER_SCRIPT)).not.toThrow()
  })

  // Answer admission runs before the script touches /cases or its workspace, so these
  // paths are executable outside the container and cover its own copy of the logic.
  it("emits one indeterminate response line for a reply that is not JSON", () => {
    const stdout = runScript(verifierRequest("not a JSON envelope"))

    expect(stdout.split("\n").filter((line) => line.length > 0)).toHaveLength(1)
    expect(JSON.parse(stdout)).toMatchObject({
      schema: "goppi.verifier_response.v2",
      case_id: BODY.case_id,
      verifier_runtime_digest: IDENTITY.verifier_runtime_digest,
      outcome: { kind: "indeterminate", reason: "answer_not_json" },
    })
  })

  /**
   * The container script and its TypeScript twin must not drift: a reason the one reports and
   * the other does not would be scored against the agent under a name goppi never produced.
   */
  it("emits the shape refusal the TypeScript twin gives for the same answer", () => {
    const answer = JSON.stringify({ ...JSON.parse(candidateAnswer([])), extra: 1 })

    expect(JSON.parse(runScript(verifierRequest(answer)))).toMatchObject({
      outcome: { kind: "indeterminate", reason: "answer_malformed" },
    })
    expect(validateCandidateAnswer(answer, BODY, COMPANION_TEST_ANSWER_BYTE_LIMIT)).toEqual({
      kind: "indeterminate",
      reason: "answer_malformed",
    })
  })

  it("emits indeterminate for a path outside the allowed list", () => {
    const answer = candidateAnswer([{ path: "tests/alpha.test.ts", content: "// overwritten\n" }])

    expect(JSON.parse(runScript(verifierRequest(answer)))).toMatchObject({
      outcome: { kind: "indeterminate", reason: "answer_path_not_allowed" },
    })
  })

  /**
   * The container's refusal reason is what the paired run scores against the agent, so it has
   * to be the reason the TypeScript twin gives, in the same order: the whole shape first, then
   * the case, then each file in turn. Only refused answers run here: an admitted one goes on to
   * clear and build the workspace, which must not happen on the host.
   */
  it("builds every refusal reason from the one shared constant", () => {
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      `const REJECTION = ${JSON.stringify(AGENT_ANSWER_REJECTION)};`,
    )
    expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
      `const INDETERMINATE_REASON = ${JSON.stringify(COMPANION_TEST_INDETERMINATE)};`,
    )
    // No reason is spelled out anywhere else in the script, so none can drift on its own.
    const withoutConstants = COMPANION_TEST_VERIFIER_SCRIPT.split("\n")
      .filter((line) => !line.startsWith("const REJECTION = "))
      .filter((line) => !line.startsWith("const INDETERMINATE_REASON = "))
      .join("\n")
    for (const reason of [...AGENT_ANSWER_REJECTIONS, COMPANION_TEST_INDETERMINATE]) {
      expect(withoutConstants).not.toContain(reason)
    }
  })

  /**
   * The mirror, measured over a generated matrix rather than a handful of samples: the script's
   * own `parseAnswer`, lifted out of the script text, against `validateCandidateAnswer`, on the
   * same text, body and byte limit. Same input, same verdict, same reason.
   */
  it("admits and refuses exactly what validateCandidateAnswer does, with the same reason", () => {
    const base = { schema: "goppi.companion_test_candidate_answer.v1", case_id: BODY.case_id }
    const paths = [
      "src/alpha.ts",
      "src/beta.ts",
      "src/other.ts",
      "tests/alpha.test.ts",
      "../src/alpha.ts",
      "",
    ]
    const sequences: string[][] = [[]]
    for (let length = 1; length <= 3; length += 1) {
      for (const previous of sequences.filter((item) => item.length === length - 1)) {
        for (const path of paths) sequences.push([...previous, path])
      }
    }
    const answers: string[] = []
    for (const caseId of [BODY.case_id, "git-000000000000", "", 7]) {
      for (const sequence of sequences) {
        answers.push(
          JSON.stringify({
            ...base,
            case_id: caseId,
            files: sequence.map((path, index) => ({ path, content: `// ${index}\n` })),
          }),
        )
      }
    }
    const good = { path: "src/alpha.ts", content: "" }
    for (const shape of [
      null,
      7,
      "text",
      [],
      [base],
      {},
      { ...base },
      { ...base, files: {} },
      { ...base, files: "src/alpha.ts" },
      { ...base, schema: "goppi.companion_test_candidate_answer.v2", files: [good] },
      { ...base, files: [good], extra: true },
      { case_id: BODY.case_id, files: [good], extra: true },
      { ...base, files: [good, null] },
      { ...base, files: [good, "src/beta.ts"] },
      { ...base, files: [good, ["src/beta.ts", ""]] },
      { ...base, files: [{ path: "src/beta.ts" }] },
      { ...base, files: [{ content: "" }] },
      { ...base, files: [{ ...good, mode: 420 }] },
      { ...base, files: [{ path: 7, content: "" }] },
      { ...base, files: [{ path: "src/beta.ts", content: null }] },
      { ...base, files: [{ path: "src/other.ts", content: "" }, { path: "src/beta.ts" }] },
      { ...base, case_id: "git-000000000000", files: [{ path: "src/beta.ts" }] },
    ]) {
      answers.push(JSON.stringify(shape))
    }
    answers.push(
      "",
      "not json",
      "{",
      `${JSON.stringify({ ...base, files: [good] })} trailing`,
      // An own `__proto__` key: the container counts it, so the twin must as well.
      JSON.stringify({ ...base, files: [good] }).replace("{", '{"__proto__":{},'),
      JSON.stringify({ ...base, files: [good] }).replace('{"path"', '{"__proto__":{},"path"'),
      JSON.stringify({ ...base, files: [good] }).replace("{", '{"__proto__":null,'),
      JSON.stringify({
        ...base,
        files: [{ ...good, content: "x".repeat(COMPANION_TEST_ANSWER_BYTE_LIMIT) }],
      }),
    )
    const parse = scriptParseAnswer(COMPANION_TEST_ANSWER_BYTE_LIMIT)
    const seen = new Set<string>()

    for (const answer of answers) {
      const twin = validateCandidateAnswer(answer, BODY, COMPANION_TEST_ANSWER_BYTE_LIMIT)
      const script = parse(answer, BODY)
      const label = answer.slice(0, 160)
      if (twin.kind === "valid") {
        expect(script, label).toEqual({ files: twin.files })
      } else {
        expect(script, label).toEqual({ rejection: twin.reason })
        seen.add(twin.reason)
      }
    }
    expect(answers.length).toBeGreaterThan(1_000)
    expect([...seen].sort()).toEqual([...AGENT_ANSWER_REJECTIONS].sort())
  })

  it("applies the running content total the same way at a tighter byte limit", () => {
    // At the real limit the text is always longer than its content, so the total check can
    // only fire under a limit the two sides are handed together. In a paired run the container
    // never sees an oversized answer at all: goppi records `answer_byte_limit` itself, from the
    // runner when the final text is over the answer limit and before the verifier request is
    // built when the escaped request would not fit. The container's own `answer_byte_limit` is
    // reached only when this script is used directly.
    const answer = candidateAnswer([
      { path: "src/alpha.ts", content: "\u0000".repeat(8) },
      { path: "src/beta.ts", content: "\u0000".repeat(8) },
    ])
    for (const limit of [8, 12, 16, 200, answer.length]) {
      const twin = validateCandidateAnswer(answer, BODY, limit)
      const script = scriptParseAnswer(limit)(answer, BODY)
      if (twin.kind === "valid") expect(script).toEqual({ files: twin.files })
      else expect(script).toEqual({ rejection: twin.reason })
    }
  })

  it("refuses each answer with exactly the reason validateCandidateAnswer gives", () => {
    const envelope = (value: unknown) => JSON.stringify(value)
    const base = { schema: "goppi.companion_test_candidate_answer.v1", case_id: BODY.case_id }
    const file = (path: string, content = "") => ({ path, content })
    const samples = [
      "not json",
      "null",
      "[]",
      envelope({ ...base, schema: "goppi.other.v1", files: [file("src/alpha.ts")] }),
      envelope({ ...base, files: [file("src/alpha.ts")], extra: 1 }),
      envelope({ ...base, files: [] }),
      envelope({ ...base, case_id: 7, files: [file("src/alpha.ts")] }),
      envelope({ ...base, case_id: "", files: [file("src/alpha.ts")] }),
      envelope({ ...base, files: [file("")] }),
      envelope({ ...base, files: [{ ...file("src/alpha.ts"), mode: 420 }] }),
      envelope({ ...base, files: [{ path: "src/alpha.ts", content: 1 }] }),
      // A refused path ahead of a malformed entry: the shape is judged first.
      envelope({ ...base, files: [file("src/other.ts"), { path: "src/beta.ts" }] }),
      envelope({ ...base, case_id: "git-000000000000", files: [file("src/alpha.ts")] }),
      envelope({ ...base, case_id: "git-000000000000", files: [file("tests/alpha.test.ts")] }),
      ...["tests/alpha.test.ts", "src/other.ts", "../src/alpha.ts", "/src/alpha.ts"].map((path) =>
        envelope({ ...base, files: [file(path)] }),
      ),
      envelope({ ...base, files: [file("src/alpha.ts"), file("src/alpha.ts"), file("x.ts")] }),
      envelope({ ...base, files: [file("x.ts"), file("src/alpha.ts"), file("src/alpha.ts")] }),
      envelope({
        ...base,
        files: [file("src/alpha.ts", "x".repeat(COMPANION_TEST_ANSWER_BYTE_LIMIT))],
      }),
    ]
    const seen = new Set<string>()

    for (const answer of samples) {
      const twin = validateCandidateAnswer(answer, BODY, COMPANION_TEST_ANSWER_BYTE_LIMIT)
      if (twin.kind !== "indeterminate") throw new Error(`the twin admitted ${answer}`)
      const response = JSON.parse(runScript(verifierRequest(answer))) as {
        outcome: { kind: string; reason?: string }
      }
      expect(response.outcome, answer.slice(0, 120)).toEqual({
        kind: "indeterminate",
        reason: twin.reason,
      })
      seen.add(twin.reason)
    }
    // Every refusal the paired run scores against the agent is reachable in the container.
    expect([...seen].sort()).toEqual([...AGENT_ANSWER_REJECTIONS].sort())
  })

  it("exits non-zero and prints nothing when the request carries no usable identity", () => {
    for (const stdin of ["}{ not json", JSON.stringify("a bare string")]) {
      const failure = runScriptExpectingFailure(stdin)
      expect(failure.status).not.toBe(0)
      expect(failure.stdout).toBe("")
    }
  })
})

type ReportFile = Readonly<{
  name: string
  statuses: readonly string[]
  titles?: readonly string[]
  status?: string
}>

/**
 * A report as vitest would emit it, canary entry included, because a run without the
 * canary is never a verdict. Pass `canary: null` to drop it or a replacement to tamper
 * with it, and `numTotalTests` to hold the total fixed while a per-file rule is tested.
 */
function vitestReport(
  files: readonly ReportFile[],
  options: Readonly<{ canary?: ReportFile | null; numTotalTests?: number }> = {},
) {
  const canary = options.canary === undefined ? canaryFile() : options.canary
  const all = canary === null ? files : [...files, canary]
  return {
    numTotalTests:
      options.numTotalTests ?? all.reduce((total, file) => total + file.statuses.length, 0),
    testResults: all.map((file) => ({
      name: file.name,
      status: file.status ?? (file.statuses.includes("failed") ? "failed" : "passed"),
      assertionResults: file.statuses.map((status, index) => ({
        title: file.titles?.[index] ?? `assertion ${index}`,
        status,
      })),
    })),
  }
}

const CANARY_PATH = `${COMPANION_TEST_CANARY_PATH_PREFIX}${"c".repeat(32)}${COMPANION_TEST_CANARY_PATH_SUFFIX}`

function canaryFile(statuses?: readonly string[]): ReportFile {
  return {
    name: `/tmp/goppi-companion/work/${CANARY_PATH}`,
    titles: COMPANION_TEST_CANARY_ASSERTIONS.map(({ title }) => title),
    statuses: statuses ?? COMPANION_TEST_CANARY_ASSERTIONS.map(({ status }) => status),
  }
}

function candidateAnswer(files: readonly Readonly<{ path: string; content: string }>[]): string {
  return JSON.stringify({
    schema: "goppi.companion_test_candidate_answer.v1",
    case_id: BODY.case_id,
    files,
  })
}

const IDENTITY = {
  schema: "goppi.verifier_outcome.v1",
  case_id: BODY.case_id,
  run_id: "run-companion-1",
  variant_id: "candidate",
  config_hash: `sha256:${"c".repeat(64)}`,
  trace_digest: `sha256:${"d".repeat(64)}`,
  verifier: {
    verifier_id: "companion-test-vitest-v1",
    verifier_digest: `sha256:${"e".repeat(64)}`,
  },
  verifier_runtime_digest: `sha256:${"f".repeat(64)}`,
}

function verifierRequest(assistantOutput: string, body: unknown = BODY): string {
  return JSON.stringify({
    schema: "goppi.verifier_request.v2",
    expected: IDENTITY,
    task: { instruction: "companion test instruction", assistant_output: assistantOutput },
    material: {
      instruction: "companion test instruction",
      verifierBody: JSON.stringify(body),
    },
  })
}

function runScript(stdin: string): string {
  return execFileSync(process.execPath, ["-e", COMPANION_TEST_VERIFIER_SCRIPT], {
    input: stdin,
    encoding: "utf8",
  })
}

function runScriptExpectingFailure(stdin: string): Readonly<{ status: number; stdout: string }> {
  const result = spawnSync(process.execPath, ["-e", COMPANION_TEST_VERIFIER_SCRIPT], {
    input: stdin,
    encoding: "utf8",
  })
  return { status: result.status ?? -1, stdout: result.stdout }
}

/**
 * The container script's own `parseAnswer`, lifted out of the script text with the constants it
 * reads, so answer admission is measured rather than asserted on by string match. The byte limit
 * line is replaced, so the two sides can be compared under the same smaller limit too.
 */
function scriptParseAnswer(byteLimit: number): (text: string, body: unknown) => unknown {
  const sources = [
    /const REJECTION = .*/u,
    /function isAnswerShape\(value\) \{[\s\S]*?\n\}/u,
    /function isPlainObject\(value\) \{[\s\S]*?\n\}/u,
    /function parseAnswer\(text, body\) \{[\s\S]*?\n\}/u,
  ].map((pattern) => {
    const match = pattern.exec(COMPANION_TEST_VERIFIER_SCRIPT)
    if (match === null) throw new Error(`the container script no longer defines ${pattern.source}`)
    return match[0]
  })
  expect(COMPANION_TEST_VERIFIER_SCRIPT).toContain(
    `const ANSWER_BYTE_LIMIT = ${COMPANION_TEST_ANSWER_BYTE_LIMIT};`,
  )
  const factory = new Function(
    "text",
    "body",
    `const ANSWER_BYTE_LIMIT = ${byteLimit};\n${sources.join("\n")}\nreturn parseAnswer(text, body)`,
  ) as (text: string, body: unknown) => unknown
  return factory
}

/**
 * Runs the container script's own `parseBody`, so body admission is measured rather than
 * asserted on by string match. The constants it closes over are lifted out of the script
 * too, so a rule that drifts on either side shows up here.
 */
function parseBody(body: unknown): unknown {
  const sources = [
    /const CASE_ID = .*/u,
    /const SHA256_HEX = .*/u,
    /const TEST_FILE_PATTERN = .*/u,
    /const SUPPORT_FILE_LIMIT = .*/u,
    /function isRelativePath\(path\) \{[\s\S]*?\n\}/u,
    /function parseBody\(text\) \{[\s\S]*?\n\}/u,
  ].map((pattern) => {
    const match = pattern.exec(COMPANION_TEST_VERIFIER_SCRIPT)
    if (match === null) throw new Error(`the container script no longer defines ${pattern.source}`)
    return match[0]
  })
  const factory = new Function("text", `${sources.join("\n")}\nreturn parseBody(text)`)
  return factory(JSON.stringify(body)) as unknown
}

/**
 * Runs the container script's own `buildSetupSource`, so the randomization is measured
 * rather than asserted on by string match. The helper is pure apart from `crypto`.
 */
function buildSetupSource(): string {
  const match = /function buildSetupSource\(\) \{[\s\S]*?\n\}/u.exec(COMPANION_TEST_VERIFIER_SCRIPT)
  if (match === null) throw new Error("the container script no longer defines buildSetupSource")
  const factory = new Function("crypto", `${match[0]}\nreturn buildSetupSource()`)
  return factory({ randomBytes, randomInt }) as string
}
