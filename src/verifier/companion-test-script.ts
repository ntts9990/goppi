import {
  AGENT_ANSWER_REJECTION,
  type AgentAnswerRejection,
  COMPANION_TEST_INDETERMINATE,
} from "../binding/outcome-detail.js"
import {
  type CandidatePatchAnswer,
  CandidatePatchAnswerSchema,
  type CandidatePatchFile,
} from "../contracts/candidate-patch-answer.js"
import type { CompanionTestVerifierBody } from "../evalset/companion-test-verifier-body.js"
import {
  COMPANION_TEST_FILE_PATTERN,
  COMPANION_TEST_SUPPORT_FILE_LIMIT,
} from "../evalset/companion-test-verifier-body.js"

/** Matches the v2 protocol field ceiling, so an oversized answer is refused before execution. */
export const COMPANION_TEST_ANSWER_BYTE_LIMIT = 1_048_576

/**
 * Verifier requests are `goppi.docker_process_request.v1`, which the executor runs
 * `--read-only` with a single writable tmpfs at `/tmp`; the `/work` tmpfs exists only
 * for v2 runner requests. The workspace and the vitest report therefore live under
 * `/tmp`, while `working_directory` stays whatever the executor sets.
 */
export const COMPANION_TEST_WORKSPACE_ROOT = "/tmp/goppi-companion"
export const COMPANION_TEST_WORKSPACE = `${COMPANION_TEST_WORKSPACE_ROOT}/work`

/**
 * The vitest report lands in `${COMPANION_TEST_REPORT_DIR_PREFIX}<32 random hex chars>`,
 * chosen at run time and deliberately outside the workspace. Candidate code executes
 * inside vitest, so a report path it could predict is a path it could forge.
 */
export const COMPANION_TEST_REPORT_DIR_PREFIX = "/tmp/goppi-companion-report-"

/**
 * Tripwire against matcher tampering, and the reason it is needed.
 *
 * vitest imports the candidate's `src/` code into the same process that runs the pinned
 * tests, so the candidate can reach `expect.extend`, patch a matcher, or replace
 * `expect` itself and make every assertion in the suite pass. A run that did exactly
 * that produced exit 0, a real report and the right test count with everything `passed`.
 *
 * Each case below asserts something deliberately false with a different matcher, so a
 * report where they `passed` is proof that the matcher layer was tampered with, and the
 * run is refused. One case asserts something true, so a report where everything failed
 * is refused too.
 *
 * This is a tripwire, not a sandbox. It catches the blunt tamper it names and nothing
 * else: candidate code sharing a process with the runner can still target the reporter,
 * the canary file or these titles specifically. It is one of the reasons the
 * companion-test path stays screening-only with human review required.
 */
const CANARY_SPEC_CASES = Object.freeze([
  Object.freeze({
    title: "goppi canary: a false toBe must fail",
    status: "failed",
    body: "expect(1).toBe(2)",
  }),
  Object.freeze({
    title: "goppi canary: a false toEqual must fail",
    status: "failed",
    body: "expect([1]).toEqual([2])",
  }),
  Object.freeze({
    title: "goppi canary: a false toBeFalsy must fail",
    status: "failed",
    body: "expect(true).toBeFalsy()",
  }),
  Object.freeze({
    title: "goppi canary: a missing throw must fail",
    status: "failed",
    body: "expect(() => {}).toThrow()",
  }),
  Object.freeze({
    title: "goppi canary: a true toBe must pass",
    status: "passed",
    body: "expect(1).toBe(1)",
  }),
])

/** The exact assertion titles and statuses a untampered run must report for the canary. */
export const COMPANION_TEST_CANARY_ASSERTIONS: readonly Readonly<{
  title: string
  status: string
}>[] = Object.freeze(CANARY_SPEC_CASES.map(({ title, status }) => Object.freeze({ title, status })))

/** Generated from the same cases, so a title can never drift from the spec that emits it. */
export const COMPANION_TEST_CANARY_SPEC = [
  'import { expect, it } from "vitest"',
  "",
  ...CANARY_SPEC_CASES.flatMap(({ title, body }) => [
    `it(${JSON.stringify(title)}, () => {`,
    `  ${body}`,
    "})",
  ]),
].join("\n")

/** The canary lands at `<prefix><32 random hex characters><suffix>` under the workspace. */
export const COMPANION_TEST_CANARY_PATH_PREFIX = "tests/goppi-canary-"
export const COMPANION_TEST_CANARY_PATH_SUFFIX = ".test.ts"

/**
 * Second tripwire, checking matcher tampering inside each test file's context.
 *
 * vitest gives each test file its own module registry, so a matcher patched inside a
 * pinned test's import graph never reaches the canary spec, which runs as a separate
 * file. A setup file is different. It is loaded into every test file's
 * own context, and it registers its hook before the candidate's modules are imported,
 * so the check runs after the patch and inside it.
 *
 * On tamper the hook throws, and vitest marks that file `failed` while its assertions
 * stay `passed`. `judgeVitestReport` refuses any file whose own status disagrees with
 * its assertions, so the forged green never becomes a verdict.
 *
 * Two things keep it out of easy reach. It is written beside the workspace rather than
 * inside it, so it is not in vitest's `root` and not in the child's cwd, where a
 * directory listing could expose it and let candidate code special-case its assertions.
 * Its operands are random per run, so the assertions
 * cannot be recognized by value from a copy of an earlier run.
 *
 * Still not a boundary. Candidate code runs as the same uid and can in principle walk
 * `/tmp/goppi-companion`, read this file and special-case the values it finds, or reach
 * vitest's hook registry directly. The tripwire raises the cost of forgery; it does not
 * make an in-process verifier tamper-proof, which is why the companion-test path stays
 * screening-only with human review required.
 */
export const COMPANION_TEST_SETUP_FILE_NAME = "goppi-canary-setup.mts"

/**
 * The generated config lives in its own directory beside the workspace, never inside it.
 *
 * vite bundles a config file by writing a temporary file into the nearest `node_modules`
 * above it. Under the workspace that resolves to `work/node_modules`, which is a symlink
 * into the read-only image layer, so the mkdir fails with ENOENT rather than EACCES and
 * vite does not fall back: every run came back indeterminate with
 * `ENOENT: no such file or directory, mkdir '.../work/node_modules/.vite-temp'`.
 *
 * With no `node_modules` at any ancestor, vite writes the temporary bundle beside the
 * config instead, which here is the writable tmpfs.
 */
export const COMPANION_TEST_CONFIG_DIR_PREFIX = `${COMPANION_TEST_WORKSPACE_ROOT}/config-`
export const COMPANION_TEST_CONFIG_FILE_NAME = "vitest.config.mts"

/** vite's own cache, kept on the tmpfs because the workspace cannot take a write. */
export const COMPANION_TEST_VITE_CACHE_DIR = `${COMPANION_TEST_WORKSPACE_ROOT}/vite-cache`

export const CompanionTestCandidateAnswerSchema = CandidatePatchAnswerSchema
export type CompanionTestCandidateAnswer = CandidatePatchAnswer
export type CompanionTestCandidateFile = CandidatePatchFile

/**
 * Why an answer was refused before anything was written. The container script sends the same
 * string as its `indeterminate` reason, and the paired run scores a unit refused this way as the
 * agent's failure (`agent_answer`). Both sides take the strings from `AGENT_ANSWER_REJECTION`.
 */
export type CompanionTestAnswerRejection = AgentAnswerRejection

export type CompanionTestAnswerValidation =
  | Readonly<{ kind: "valid"; files: readonly CompanionTestCandidateFile[] }>
  | Readonly<{ kind: "indeterminate"; reason: CompanionTestAnswerRejection }>

export type CompanionTestJudgment =
  | Readonly<{ kind: "binary"; value: boolean }>
  | Readonly<{ kind: "indeterminate" }>

const INDETERMINATE: CompanionTestJudgment = Object.freeze({ kind: "indeterminate" })

/**
 * Pure answer admission. The candidate's only channel is `assistant_output`, so the
 * envelope is parsed here and every path is checked against the body's exact allowed
 * list before anything touches the filesystem.
 */
export function validateCandidateAnswer(
  answerText: string,
  body: CompanionTestVerifierBody,
  byteLimit: number,
): CompanionTestAnswerValidation {
  if (Buffer.byteLength(answerText, "utf8") > byteLimit) {
    return { kind: "indeterminate", reason: AGENT_ANSWER_REJECTION.byteLimit }
  }
  const raw = parseJson(answerText)
  // JSON has no `undefined` literal, so this is unambiguously a parse failure rather than a
  // reply that parsed to nothing.
  if (raw === undefined) {
    return { kind: "indeterminate", reason: AGENT_ANSWER_REJECTION.notJson }
  }
  const parsed = CompanionTestCandidateAnswerSchema.safeParse(raw)
  if (!parsed.success || !hasExactOwnKeys(raw)) {
    return { kind: "indeterminate", reason: AGENT_ANSWER_REJECTION.malformed }
  }
  if (parsed.data.case_id !== body.case_id) {
    return { kind: "indeterminate", reason: AGENT_ANSWER_REJECTION.caseMismatch }
  }
  const allowed = new Set(body.allowed_write_paths)
  const seen = new Set<string>()
  let totalBytes = 0
  for (const file of parsed.data.files) {
    if (!allowed.has(file.path)) {
      return { kind: "indeterminate", reason: AGENT_ANSWER_REJECTION.pathNotAllowed }
    }
    if (seen.has(file.path)) {
      return { kind: "indeterminate", reason: AGENT_ANSWER_REJECTION.duplicatePath }
    }
    seen.add(file.path)
    totalBytes += Buffer.byteLength(file.content, "utf8")
    if (totalBytes > byteLimit) {
      return { kind: "indeterminate", reason: AGENT_ANSWER_REJECTION.byteLimit }
    }
  }
  return { kind: "valid", files: parsed.data.files }
}

/**
 * Pure verdict over the vitest JSON report. The process exit code is never the verdict:
 * a candidate can reach exit 0 by calling `process.exit` or by collecting no tests at
 * all, and both of those land here as a missing report or a count mismatch. The
 * container gates on the child's exit status before it reads the report at all, but a
 * status is only ever a reason to refuse a verdict, never a verdict of its own.
 *
 * Candidate code shares the Vitest process and can supply comparison behavior such as
 * `asymmetricMatch`. The report can therefore establish an explicit failure, but an
 * all-passed report cannot establish success independently of the candidate. Positive
 * reports fail closed until the isolated scorer replaces this legacy method.
 */
export function judgeVitestReport(
  report: unknown,
  body: CompanionTestVerifierBody,
  canaryPath: string,
): CompanionTestJudgment {
  const testResults = readArray(report, "testResults")
  if (testResults === undefined) return INDETERMINATE
  const canaryEntries = testResults.filter((entry) =>
    reportsPath(readString(entry, "name"), canaryPath),
  )
  if (canaryEntries.length !== 1 || !canaryHolds(canaryEntries[0])) return INDETERMINATE
  // Every count in the report has to add up, so a suite the candidate injected or
  // suppressed shows as a mismatch instead of passing through unnoticed.
  const expectedTotal = body.pinned_tests.reduce(
    (total, pinned) => total + pinned.test_count,
    COMPANION_TEST_CANARY_ASSERTIONS.length,
  )
  if (readNumber(report, "numTotalTests") !== expectedTotal) return INDETERMINATE
  const pinnedEntries = testResults.filter(
    (entry) => !reportsPath(readString(entry, "name"), canaryPath),
  )
  const statuses: string[] = []
  for (const pinned of body.pinned_tests) {
    const matches = pinnedEntries.filter((entry) =>
      reportsPath(readString(entry, "name"), pinned.path),
    )
    const only = matches.length === 1 ? matches[0] : undefined
    if (only === undefined) return INDETERMINATE
    const assertions = readArray(only, "assertionResults")
    if (assertions === undefined || assertions.length !== pinned.test_count) return INDETERMINATE
    const fileStatuses: string[] = []
    for (const assertion of assertions) {
      const status = readString(assertion, "status")
      if (status === undefined) return INDETERMINATE
      fileStatuses.push(status)
    }
    if (!fileStatusAgrees(readString(only, "status"), fileStatuses)) return INDETERMINATE
    statuses.push(...fileStatuses)
  }
  if (statuses.some((status) => status !== "passed" && status !== "failed")) return INDETERMINATE
  return statuses.includes("failed") ? { kind: "binary", value: false } : INDETERMINATE
}

/**
 * vitest reports a status for the file alongside the per-assertion ones. A file whose
 * assertions all passed but whose own status is `failed` is the signature of the setup
 * tripwire throwing: the matchers were patched and the green is forged. The reverse, a
 * `passed` file holding a failed assertion, is just as impossible in an honest report.
 */
function fileStatusAgrees(fileStatus: string | undefined, statuses: readonly string[]): boolean {
  if (fileStatus !== "passed" && fileStatus !== "failed") return false
  if (fileStatus === "failed") return statuses.includes("failed")
  return statuses.every((status) => status === "passed")
}

/**
 * The canary entry must report exactly the titles and statuses the spec was written to
 * produce. Anything else, a passed false assertion most of all, refuses the verdict.
 */
function canaryHolds(entry: unknown): boolean {
  const assertions = readArray(entry, "assertionResults")
  if (assertions === undefined || assertions.length !== COMPANION_TEST_CANARY_ASSERTIONS.length) {
    return false
  }
  // The canary always holds failing assertions, so its own file status must say so.
  if (readString(entry, "status") !== "failed") return false
  return COMPANION_TEST_CANARY_ASSERTIONS.every((expected, index) => {
    const assertion = assertions[index]
    return (
      readString(assertion, "title") === expected.title &&
      readString(assertion, "status") === expected.status
    )
  })
}

function reportsPath(reported: string | undefined, pinnedPath: string): boolean {
  if (reported === undefined) return false
  const normalized = reported.replace(/^\.\//u, "")
  return normalized === pinnedPath || normalized.endsWith(`/${pinnedPath}`)
}

/**
 * The container counts own keys, so an envelope or file entry that also carries an own
 * `__proto__` key is malformed there. The schema does not see that key, so it is counted here.
 */
function hasExactOwnKeys(raw: unknown): boolean {
  const files = readArray(raw, "files") ?? []
  return (
    raw !== null &&
    typeof raw === "object" &&
    Object.keys(raw).length === 3 &&
    files.every(
      (file) => file !== null && typeof file === "object" && Object.keys(file).length === 2,
    )
  )
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function readArray(value: unknown, key: string): readonly unknown[] | undefined {
  const property = readProperty(value, key)
  return Array.isArray(property) ? property : undefined
}

function readString(value: unknown, key: string): string | undefined {
  const property = readProperty(value, key)
  return typeof property === "string" ? property : undefined
}

function readNumber(value: unknown, key: string): number | undefined {
  const property = readProperty(value, key)
  return typeof property === "number" ? property : undefined
}

function readProperty(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined
  return Reflect.get(value, key)
}

/**
 * Container verifier, executed as `node -e <script>` under protocol `json_stdio_v2`.
 * It mirrors `validateCandidateAnswer` and `judgeVitestReport` in dependency-free
 * JavaScript because the image carries no compiled goppi build. An answer refused on
 * admission is `indeterminate` with the refusal's own reason, checked in the same order as
 * `validateCandidateAnswer`, and the caller scores it against the agent (`agent_answer`).
 * Every other non-verdict -- a body it cannot trust, an internal throw, a vitest run it cannot
 * read -- is `indeterminate` with `companion_test_indeterminate`, which the caller records as
 * `verifier_infra` with that reason kept.
 *
 * Note what this does not isolate: vitest loads the candidate's `src/` code into the
 * same process as the pinned tests, so candidate code can reach the assertion library.
 * The canary spec is a tripwire for that, not a boundary against it. Consequently this
 * legacy method preserves explicit failures but downgrades every all-passed report to
 * `verifier_infra`; it cannot produce a trustworthy positive verdict.
 */
export const COMPANION_TEST_VERIFIER_SCRIPT = [
  "'use strict';",
  "const fs = require('node:fs');",
  "const cp = require('node:child_process');",
  "const crypto = require('node:crypto');",
  "const ROOT = '/tmp/goppi-companion';",
  "const WORK = '/tmp/goppi-companion/work';",
  "// Outside WORK and named at run time, so a report cannot be planted before the spawn.",
  "// It does not stop an overwrite: vitest and this script run as the same uid, so the",
  "// mtime and lstat gates in judge() are what the verdict actually rests on.",
  `const REPORT_DIR = '${COMPANION_TEST_REPORT_DIR_PREFIX}' + crypto.randomBytes(16).toString('hex');`,
  "const REPORT_FILE = REPORT_DIR + '/report.json';",
  `const ANSWER_BYTE_LIMIT = ${COMPANION_TEST_ANSWER_BYTE_LIMIT};`,
  "// The refusal reasons goppi scores against the agent, carried from the one shared constant.",
  `const REJECTION = ${JSON.stringify(AGENT_ANSWER_REJECTION)};`,
  `const INDETERMINATE_REASON = ${JSON.stringify(COMPANION_TEST_INDETERMINATE)};`,
  "const CASE_ID = /^git-[a-f0-9]{12}$/;",
  "const SHA256_HEX = /^[a-f0-9]{64}$/;",
  // The same pattern the TS schema refuses a support path with, carried textually.
  `const TEST_FILE_PATTERN = ${String(COMPANION_TEST_FILE_PATTERN)};`,
  `const SUPPORT_FILE_LIMIT = ${COMPANION_TEST_SUPPORT_FILE_LIMIT};`,
  `const CANARY_SPEC = ${JSON.stringify(COMPANION_TEST_CANARY_SPEC)};`,
  `const CANARY_ASSERTIONS = ${JSON.stringify(COMPANION_TEST_CANARY_ASSERTIONS)};`,
  `const CANARY_PATH = '${COMPANION_TEST_CANARY_PATH_PREFIX}' +`,
  `  crypto.randomBytes(16).toString('hex') + '${COMPANION_TEST_CANARY_PATH_SUFFIX}';`,
  "// Beside the workspace, never inside it, for two reasons: vite writes its config",
  "// bundle into the nearest node_modules above the config, and WORK/node_modules is a",
  "// read-only symlink; and WORK is the child's cwd, where candidate code can list and",
  "// read whatever it finds.",
  `const CONFIG_DIR = '${COMPANION_TEST_CONFIG_DIR_PREFIX}' + crypto.randomBytes(16).toString('hex');`,
  `const CONFIG_FILE = CONFIG_DIR + '/${COMPANION_TEST_CONFIG_FILE_NAME}';`,
  `const SETUP_FILE = CONFIG_DIR + '/${COMPANION_TEST_SETUP_FILE_NAME}';`,
  `const VITE_CACHE_DIR = '${COMPANION_TEST_VITE_CACHE_DIR}';`,
  "let identity = null;",
  "",
  "// Minimal shape check over the operator-authored body. The full schema lives in",
  "// companion-test-verifier-body.ts; the container re-checks only what it interpolates",
  "// into a path or iterates over, so caseRoot is never built from an unvalidated string.",
  "function parseBody(text) {",
  "  if (typeof text !== 'string') return null;",
  "  let value;",
  "  try { value = JSON.parse(text); } catch (cause) { return null; }",
  "  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;",
  "  if (typeof value.case_id !== 'string' || !CASE_ID.test(value.case_id)) return null;",
  "  if (!Array.isArray(value.pinned_tests) || value.pinned_tests.length === 0) return null;",
  "  for (const pinned of value.pinned_tests) {",
  "    if (pinned === null || typeof pinned !== 'object' || Array.isArray(pinned)) return null;",
  "    if (!isRelativePath(pinned.path)) return null;",
  "    if (typeof pinned.sha256 !== 'string' || pinned.sha256.length === 0) return null;",
  "    if (!Number.isInteger(pinned.test_count) || pinned.test_count <= 0) return null;",
  "  }",
  "  // Optional: the head bytes of the non-test files under tests/ that a pinned test",
  "  // imports. Same rules the TS schema enforces, so a path that is itself a test file,",
  "  // sits outside tests/, repeats a pinned test or overruns the ceiling refuses the body",
  "  // instead of being overlaid.",
  "  if (value.support_files !== undefined) {",
  "    if (!Array.isArray(value.support_files)) return null;",
  "    if (value.support_files.length > SUPPORT_FILE_LIMIT) return null;",
  "    const pinnedPaths = new Set(value.pinned_tests.map(function (pinned) {",
  "      return pinned.path;",
  "    }));",
  "    for (const support of value.support_files) {",
  "      if (support === null || typeof support !== 'object' || Array.isArray(support)) return null;",
  "      if (!isRelativePath(support.path)) return null;",
  "      if (support.path.slice(0, 6) !== 'tests/') return null;",
  "      if (TEST_FILE_PATTERN.test(support.path)) return null;",
  "      // A path on both lists would be overlaid twice, the support bytes winning.",
  "      if (pinnedPaths.has(support.path)) return null;",
  "      if (typeof support.sha256 !== 'string' || !SHA256_HEX.test(support.sha256)) return null;",
  "    }",
  "  }",
  "  if (!Array.isArray(value.allowed_write_paths)) return null;",
  "  for (const path of value.allowed_write_paths) {",
  "    // Same rule the TS schema enforces: relative, no . or .. segment, under src/.",
  "    if (!isRelativePath(path) || path.slice(0, 4) !== 'src/') return null;",
  "  }",
  "  if (!Array.isArray(value.vitest_args)) return null;",
  "  for (const argument of value.vitest_args) {",
  "    if (typeof argument !== 'string') return null;",
  "  }",
  "  return value;",
  "}",
  "",
  "function isRelativePath(path) {",
  "  if (typeof path !== 'string' || path.length === 0 || path.length > 512) return false;",
  "  if (path.indexOf('\\0') !== -1 || path.indexOf('\\\\') !== -1) return false;",
  "  if (path.charAt(0) === '/') return false;",
  "  return path.split('/').every(function (segment) {",
  "    return segment.length > 0 && segment !== '.' && segment !== '..';",
  "  });",
  "}",
  "",
  "// The answer's whole shape, checked before any rule that reads it, as the TS schema does:",
  "// a malformed entry anywhere is malformed even when an earlier path is also refused.",
  "function isAnswerShape(value) {",
  "  if (!isPlainObject(value) || Object.keys(value).length !== 3) return false;",
  "  if (value.schema !== 'goppi.companion_test_candidate_answer.v1') return false;",
  "  if (typeof value.case_id !== 'string' || value.case_id.length === 0) return false;",
  "  if (!Array.isArray(value.files) || value.files.length === 0) return false;",
  "  return value.files.every(function (file) {",
  "    return isPlainObject(file) && Object.keys(file).length === 2 &&",
  "      typeof file.path === 'string' && file.path.length > 0 &&",
  "      typeof file.content === 'string';",
  "  });",
  "}",
  "",
  "function isPlainObject(value) {",
  "  return value !== null && typeof value === 'object' && !Array.isArray(value);",
  "}",
  "",
  "// Returns the files to write, or the refusal as { rejection } in validateCandidateAnswer's",
  "// order, or null when the request itself is not one goppi builds.",
  "function parseAnswer(text, body) {",
  "  if (typeof text !== 'string') return null;",
  "  if (Buffer.byteLength(text, 'utf8') > ANSWER_BYTE_LIMIT) return { rejection: REJECTION.byteLimit };",
  "  let value;",
  "  try { value = JSON.parse(text); } catch (cause) { return { rejection: REJECTION.notJson }; }",
  "  if (!isAnswerShape(value)) return { rejection: REJECTION.malformed };",
  "  if (value.case_id !== body.case_id) return { rejection: REJECTION.caseMismatch };",
  "  const allowed = new Set(body.allowed_write_paths);",
  "  const seen = new Set();",
  "  const files = [];",
  "  let total = 0;",
  "  for (const file of value.files) {",
  "    if (!allowed.has(file.path)) return { rejection: REJECTION.pathNotAllowed };",
  "    if (seen.has(file.path)) return { rejection: REJECTION.duplicatePath };",
  "    seen.add(file.path);",
  "    total += Buffer.byteLength(file.content, 'utf8');",
  "    if (total > ANSWER_BYTE_LIMIT) return { rejection: REJECTION.byteLimit };",
  "    files.push({ path: file.path, content: file.content });",
  "  }",
  "  return { files: files };",
  "}",
  "",
  "function realDirectory(path) {",
  "  const stats = fs.lstatSync(path);",
  "  if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error('NOT_A_DIRECTORY');",
  "}",
  "",
  "function realFile(path) {",
  "  const stats = fs.lstatSync(path);",
  "  if (!stats.isFile() || stats.isSymbolicLink()) throw new Error('NOT_A_FILE');",
  "}",
  "",
  "// The image links each case directory at its own lockfile group's install, so this",
  "// check follows the link. Image content is bound into the verifier runtime digest;",
  "// /work is not.",
  "function installedDirectory(path) {",
  "  if (!fs.statSync(path).isDirectory()) throw new Error('NOT_AN_INSTALL');",
  "}",
  "",
  "function writeWorkFile(relative, buffer) {",
  "  const parts = relative.split('/');",
  "  let current = WORK;",
  "  realDirectory(current);",
  "  for (let index = 0; index < parts.length - 1; index += 1) {",
  "    current = current + '/' + parts[index];",
  "    let stats = null;",
  "    try { stats = fs.lstatSync(current); }",
  "    catch (cause) { if (cause.code !== 'ENOENT') throw cause; }",
  "    if (stats === null) { fs.mkdirSync(current, { mode: 0o755 }); stats = fs.lstatSync(current); }",
  "    if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error('PATH_COMPONENT');",
  "  }",
  "  const target = current + '/' + parts[parts.length - 1];",
  "  let existing = null;",
  "  try { existing = fs.lstatSync(target); }",
  "  catch (cause) { if (cause.code !== 'ENOENT') throw cause; }",
  "  if (existing !== null && (!existing.isFile() || existing.isSymbolicLink())) {",
  "    throw new Error('TARGET_NOT_A_FILE');",
  "  }",
  "  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC |",
  "    fs.constants.O_NOFOLLOW;",
  "  const descriptor = fs.openSync(target, flags, 0o644);",
  "  try { fs.writeFileSync(descriptor, buffer); } finally { fs.closeSync(descriptor); }",
  "}",
  "",
  "function prepareWorkspace(caseRoot) {",
  "  // /tmp is a fresh tmpfs per container; clearing the root keeps the workspace",
  "  // reproducible even if an image or a retry ever leaves something behind.",
  "  fs.rmSync(ROOT, { recursive: true, force: true });",
  "  fs.mkdirSync(WORK, { recursive: true, mode: 0o755 });",
  "  for (const entry of ['src', 'tests']) {",
  "    realDirectory(caseRoot + '/parent/' + entry);",
  "    fs.cpSync(caseRoot + '/parent/' + entry, WORK + '/' + entry,",
  "      { recursive: true, verbatimSymlinks: true });",
  "  }",
  "  for (const entry of ['package.json', 'tsconfig.json']) {",
  "    realFile(caseRoot + '/parent/' + entry);",
  "    fs.copyFileSync(caseRoot + '/parent/' + entry, WORK + '/' + entry);",
  "  }",
  "  installedDirectory(caseRoot + '/node_modules');",
  "  fs.symlinkSync(caseRoot + '/node_modules', WORK + '/node_modules');",
  "}",
  "",
  "function overlayPinnedTests(caseRoot, body) {",
  "  for (const pinned of body.pinned_tests) {",
  "    const source = caseRoot + '/verifier-tests/' + pinned.path;",
  "    realFile(source);",
  "    const bytes = fs.readFileSync(source);",
  "    const digest = crypto.createHash('sha256').update(bytes).digest('hex');",
  "    if (digest !== pinned.sha256) throw new Error('PINNED_TEST_DIGEST');",
  "    writeWorkFile(pinned.path, bytes);",
  "  }",
  "}",
  "",
  "// The helpers and fixtures the pinned tests import, overlaid at head bytes for the same",
  "// reason the tests themselves are: a parent-tree helper cannot satisfy a head test that",
  "// imports it. They register no suite, so the report never names them and the judge is",
  "// unchanged; the digest check is what keeps them from becoming a second answer channel.",
  "function overlaySupportFiles(caseRoot, body) {",
  "  const supportFiles = Array.isArray(body.support_files) ? body.support_files : [];",
  "  for (const support of supportFiles) {",
  "    const source = caseRoot + '/verifier-tests/' + support.path;",
  "    realFile(source);",
  "    const bytes = fs.readFileSync(source);",
  "    const digest = crypto.createHash('sha256').update(bytes).digest('hex');",
  "    if (digest !== support.sha256) throw new Error('SUPPORT_FILE_DIGEST');",
  "    writeWorkFile(support.path, bytes);",
  "  }",
  "}",
  "",
  "function writeGeneratedFile(path, source) {",
  "  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC |",
  "    fs.constants.O_NOFOLLOW;",
  "  const descriptor = fs.openSync(path, flags, 0o600);",
  "  try { fs.writeFileSync(descriptor, Buffer.from(source, 'utf8')); }",
  "  finally { fs.closeSync(descriptor); }",
  "}",
  "",
  "// Every operand is drawn fresh per run, so reading an earlier copy of this file tells",
  "// a candidate nothing about the values this run will assert on.",
  "function buildSetupSource() {",
  "  const left = crypto.randomInt(1, 1000000);",
  "  const right = left + 1 + crypto.randomInt(1, 1000);",
  "  const other = crypto.randomInt(1, 1000000);",
  "  const otherRight = other + 1 + crypto.randomInt(1, 1000);",
  "  const truthy = crypto.randomInt(1, 1000000);",
  "  const returned = crypto.randomInt(1, 1000000);",
  "  const marker = 'GOPPI_MATCHER_TAMPER_' + crypto.randomBytes(8).toString('hex');",
  "  const checks = [",
  "    'expect(' + left + ').toBe(' + right + ')',",
  "    'expect([' + left + ', ' + other + ']).toEqual([' + right + ', ' + otherRight + '])',",
  "    'expect(' + truthy + ').toBeFalsy()',",
  "    'expect(function () { return ' + returned + '; }).toThrow()'",
  "  ];",
  "  const lines = [",
  "    'import { afterAll, expect } from \"vitest\"',",
  "    '',",
  "    'afterAll(() => {',",
  "    '  const passed = []',",
  "    '  const check = (source, run) => {',",
  "    '    try {',",
  "    '      run()',",
  "    '      passed.push(source)',",
  "    '    } catch (cause) {',",
  "    '      // Throwing is correct: the matcher still rejects a false claim.',",
  "    '    }',",
  "    '  }'",
  "  ];",
  "  for (const check of checks) {",
  "    lines.push('  check(' + JSON.stringify(check) + ', () => { ' + check + ' })');",
  "  }",
  "  lines.push('  if (passed.length > 0) throw new Error(' + JSON.stringify(marker) +",
  '    \' + ":" + passed.join(","))\');',
  "  lines.push('})');",
  "  return lines.join('\\n') + '\\n';",
  "}",
  "",
  "// root stays the workspace so the pinned paths resolve there, while the config, the",
  "// setup file and vite's cache sit on the tmpfs beside it, out of the child's cwd.",
  "function writeGeneratedConfig() {",
  "  fs.mkdirSync(CONFIG_DIR, { mode: 0o700 });",
  "  writeGeneratedFile(SETUP_FILE, buildSetupSource());",
  "  const config = {",
  "    root: WORK,",
  "    cacheDir: VITE_CACHE_DIR,",
  "    test: { setupFiles: [SETUP_FILE] }",
  "  };",
  "  writeGeneratedFile(CONFIG_FILE, 'export default ' + JSON.stringify(config) + '\\n');",
  "}",
  "",
  "function runVitest(body) {",
  "  fs.mkdirSync(REPORT_DIR, { mode: 0o700 });",
  "  const args = body.vitest_args",
  "    .concat(['--outputFile=' + REPORT_FILE, '--config', CONFIG_FILE])",
  "    .concat(body.pinned_tests.map(function (pinned) { return pinned.path; }))",
  "    .concat([CANARY_PATH]);",
  "  // A minimal environment: the candidate's tests inherit nothing from the executor.",
  "  const environment = { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',",
  "    HOME: '/tmp', CI: '1' };",
  "  if (typeof process.env.NODE_ENV === 'string') environment.NODE_ENV = process.env.NODE_ENV;",
  "  return cp.spawnSync(WORK + '/node_modules/.bin/vitest', args,",
  "    { cwd: WORK, stdio: 'ignore', env: environment });",
  "}",
  "",
  "function reportsPath(reported, pinnedPath) {",
  "  if (typeof reported !== 'string') return false;",
  "  const normalized = reported.replace(/^\\.\\//, '');",
  "  return normalized === pinnedPath || normalized.endsWith('/' + pinnedPath);",
  "}",
  "",
  "// A file whose assertions all passed but whose own status is 'failed' is the setup",
  "// tripwire throwing: the matchers were patched and the green is forged.",
  "function fileStatusAgrees(fileStatus, statuses) {",
  "  if (fileStatus !== 'passed' && fileStatus !== 'failed') return false;",
  "  if (fileStatus === 'failed') return statuses.indexOf('failed') !== -1;",
  "  return statuses.every(function (status) { return status === 'passed'; });",
  "}",
  "",
  "// The canary must report exactly the titles and statuses its spec was written to",
  "// produce. A passed false assertion means the matcher layer was tampered with.",
  "function canaryHolds(entry) {",
  "  if (entry === null || typeof entry !== 'object') return false;",
  "  const assertions = entry.assertionResults;",
  "  if (!Array.isArray(assertions)) return false;",
  "  if (assertions.length !== CANARY_ASSERTIONS.length) return false;",
  "  if (entry.status !== 'failed') return false;",
  "  for (let index = 0; index < CANARY_ASSERTIONS.length; index += 1) {",
  "    const assertion = assertions[index];",
  "    if (assertion === null || typeof assertion !== 'object') return false;",
  "    if (assertion.title !== CANARY_ASSERTIONS[index].title) return false;",
  "    if (assertion.status !== CANARY_ASSERTIONS[index].status) return false;",
  "  }",
  "  return true;",
  "}",
  "",
  "function judge(body, startedAt) {",
  "  let stats;",
  "  try { stats = fs.lstatSync(REPORT_FILE); } catch (cause) { return null; }",
  "  if (!stats.isFile() || stats.isSymbolicLink()) return null;",
  "  // The report must postdate the spawn. startedAt is floored to the second because a",
  "  // filesystem may store mtime at second granularity.",
  "  if (stats.mtimeMs < startedAt) return null;",
  "  let report;",
  "  try { report = JSON.parse(fs.readFileSync(REPORT_FILE, 'utf8')); }",
  "  catch (cause) { return null; }",
  "  if (report === null || typeof report !== 'object') return null;",
  "  if (!Array.isArray(report.testResults)) return null;",
  "  const canaryEntries = report.testResults.filter(function (entry) {",
  "    return entry !== null && typeof entry === 'object' && reportsPath(entry.name, CANARY_PATH);",
  "  });",
  "  if (canaryEntries.length !== 1 || !canaryHolds(canaryEntries[0])) return null;",
  "  // Every count has to add up, so an injected or suppressed suite shows as a mismatch.",
  "  let expectedTotal = CANARY_ASSERTIONS.length;",
  "  for (const pinned of body.pinned_tests) expectedTotal += pinned.test_count;",
  "  if (report.numTotalTests !== expectedTotal) return null;",
  "  // The canary is never a candidate for a pinned match.",
  "  const pinnedEntries = report.testResults.filter(function (entry) {",
  "    return entry !== null && typeof entry === 'object' && !reportsPath(entry.name, CANARY_PATH);",
  "  });",
  "  const statuses = [];",
  "  for (const pinned of body.pinned_tests) {",
  "    const matches = pinnedEntries.filter(function (entry) {",
  "      return reportsPath(entry.name, pinned.path);",
  "    });",
  "    if (matches.length !== 1) return null;",
  "    const assertions = matches[0].assertionResults;",
  "    if (!Array.isArray(assertions) || assertions.length !== pinned.test_count) return null;",
  "    const fileStatuses = [];",
  "    for (const assertion of assertions) {",
  "      if (assertion === null || typeof assertion !== 'object') return null;",
  "      if (typeof assertion.status !== 'string') return null;",
  "      fileStatuses.push(assertion.status);",
  "    }",
  "    if (!fileStatusAgrees(matches[0].status, fileStatuses)) return null;",
  "    for (const status of fileStatuses) statuses.push(status);",
  "  }",
  "  for (const status of statuses) {",
  "    if (status !== 'passed' && status !== 'failed') return null;",
  "  }",
  "  return statuses.indexOf('failed') !== -1 ? { kind: 'binary', value: false } : null;",
  "}",
  "",
  "function main() {",
  "  const request = JSON.parse(fs.readFileSync(0, 'utf8'));",
  "  identity = request.expected;",
  "  const body = parseBody(request.material.verifierBody);",
  "  if (body === null) return null;",
  "  const caseRoot = '/cases/' + body.case_id;",
  "  const answer = parseAnswer(request.task.assistant_output, body);",
  "  if (answer === null) return null;",
  "  // A refused answer is the candidate's own failure. Name it, and touch nothing.",
  "  if (answer.rejection !== undefined) return { kind: 'indeterminate', reason: answer.rejection };",
  "  const files = answer.files;",
  "  prepareWorkspace(caseRoot);",
  "  for (const file of files) writeWorkFile(file.path, Buffer.from(file.content, 'utf8'));",
  "  overlayPinnedTests(caseRoot, body);",
  "  overlaySupportFiles(caseRoot, body);",
  "  writeWorkFile(CANARY_PATH, Buffer.from(CANARY_SPEC, 'utf8'));",
  "  // The setup file is loaded into every test file's own module registry, which is the",
  "  // only place a matcher patched by the candidate can be observed. vitest takes",
  "  // setupFiles from a config file only, so the config is generated here.",
  "  writeGeneratedConfig();",
  "  const startedAt = Math.floor(Date.now() / 1000) * 1000;",
  "  const result = runVitest(body);",
  "  // vitest exits 1 when any test fails and 0 when every test passes; the canary's own",
  "  // failures make 1 the expected status here. A signal, a spawn error or any other",
  "  // status is not a verdict, so the report is never even read.",
  "  if (result.error !== undefined && result.error !== null) return null;",
  "  if (result.signal !== null) return null;",
  "  if (result.status !== 0 && result.status !== 1) return null;",
  "  return judge(body, startedAt);",
  "}",
  "",
  "let verdict = null;",
  "try { verdict = main(); } catch (cause) { verdict = null; }",
  "// Without a usable identity there is no response the caller would accept, so exit",
  "// non-zero and let the call site record verifier_infra.",
  "if (identity === null || typeof identity !== 'object' ||",
  "  typeof identity.case_id !== 'string') process.exit(1);",
  "const outcome = verdict === null",
  "  ? { kind: 'indeterminate', reason: INDETERMINATE_REASON }",
  "  : verdict;",
  "process.stdout.write(JSON.stringify({",
  "  schema: 'goppi.verifier_response.v2',",
  "  case_id: identity.case_id,",
  "  run_id: identity.run_id,",
  "  variant_id: identity.variant_id,",
  "  config_hash: identity.config_hash,",
  "  trace_digest: identity.trace_digest,",
  "  verifier: identity.verifier,",
  "  verifier_runtime_digest: identity.verifier_runtime_digest,",
  "  outcome: outcome",
  "}));",
].join("\n")
