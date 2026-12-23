import { createHash } from "node:crypto"
import { runInNewContext } from "node:vm"
import { z } from "zod"
import { AGENT_ANSWER_REJECTION, UNRECOGNIZED_VERIFIER_REASON } from "../binding/outcome-detail.js"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import { createExactUtf8Decoder } from "../content-addressing/exact-utf8.js"
import { hasDuplicateJsonKey, MAX_VERIFIER_EXPECTED_BYTES } from "../contracts/strict-json-text.js"
import { calculateVerifierLogicDigest } from "../evalset/private-explore-contracts.js"
import { createDockerVerifierExecutionPlanV2, VerifierV2Error } from "./docker-protocol.js"

/**
 * The verifiers `goppi compare` generates for a case, one per kind. Each is a self-contained
 * program run as `node -e <program>` in the pinned `node:24` image with network `none`, speaking
 * `json_stdio_v2`: one `goppi.verifier_request.v2` on stdin, one `goppi.verifier_response.v2`
 * line on stdout. Everything here is pure string generation; nothing is executed or read.
 *
 * Two rules carry most of the safety:
 *
 * - User data never becomes code. A built-in kind's program is the same bytes for every case
 *   using that kind and envelope schema;
 *   the expected value, the regex and the normalization mode travel in the verifier body, which
 *   reaches the program on stdin as data. The one exception is `script`, whose user module is
 *   embedded as a JSON string literal and loaded as a separate module, so its bytes cannot close
 *   the literal or reach the adapter's scope.
 * - The approved body binds the user's grader. `application/compare` generates a
 *   `goppi.compare_expected.v1` body. Newly authored isolated JSON cases privately add a nonce
 *   in `goppi.compare_expected.v2`; for `script` the v1 body carries
 *   `script_sha256` of the `verify.mjs` bytes. The body is covered by `verifier_logic_digest`,
 *   so a changed script changes the evalset digest and needs a new approval. The script program
 *   carries the same digest, re-hashes its embedded module at run time and refuses a verdict
 *   unless both agree with the body, so an argv and a body from different scripts cannot run
 *   together. A built-in kind's grader is named by its verifier id `compare-<kind>-v1`; its code
 *   is not in the body. The v2 JSON program checks the private nonce's shape; the host binds the
 *   approved body and the exact generated program at stage admission and settlement.
 *
 * What the programs cannot promise, and who has to:
 *
 * - A `verify.mjs` runs in the adapter's process, so a hostile one can rewrite the response on
 *   its way out (an `Object.prototype.toJSON`, a patched stdout handle) and name any refusal
 *   reason, including ones outside the two a script may use. It cannot make the unit count as a
 *   pass through a refusal, since every refusal scores the arm false, and it cannot answer for
 *   another case, run or verifier, because the host rejects a response whose identity differs
 *   (`verifier_identity_mismatch`). Holding a compare script to `answer_not_json` and
 *   `answer_malformed` is therefore a host-side rule, and it is an S5 requirement: goppi must
 *   record any other refusal from a `compare-script-v1` unit as `verifier_infra`.
 * - Whether a regex unit gets a verdict at all can depend on machine speed. The match has a
 *   fixed time budget, so a slower machine may time out where a faster one finishes. Pass versus
 *   fail never depends on speed, but verdict versus `unrecognized_verifier_reason` can, for any
 *   pattern and a long enough answer; patterns whose matching cost grows faster than the answer,
 *   such as an unanchored `\d+ apples` against tens of thousands of digits, lose it soonest.
 *   `regexTimeoutRisk` sorts patterns into a small allowlist of restricted shapes (`low`) and the
 *   rest (`elevated`) so `goppi compare check` can warn before a paid run.
 */

export const COMPARE_VERIFIER_KINDS = Object.freeze([
  "exact",
  "contains",
  "regex",
  "json",
  "script",
] as const)
export type CompareVerifierKind = (typeof COMPARE_VERIFIER_KINDS)[number]
export type CompareVerifierId = `compare-${CompareVerifierKind}-v1`

export const COMPARE_VERIFIER_BODY_SCHEMA = "goppi.compare_expected.v1"
const PRIVATE_COMPARE_VERIFIER_BODY_SCHEMA = "goppi.compare_expected.v2"
const COMMITMENT_NONCE_PATTERN = /^[a-f0-9]{64}$/u

/** The case file `expected` was read from, recorded in the body as `expected_file`. */
export const COMPARE_EXPECTED_FILES = Object.freeze(["expected.txt", "expected.json"] as const)
export type CompareExpectedFile = (typeof COMPARE_EXPECTED_FILES)[number]
export const COMPARE_VERIFIER_EXECUTABLE = "/usr/local/bin/node"

/**
 * `trim` compares after turning CRLF and lone CR into LF, applying Unicode NFC and trimming
 * leading and trailing whitespace (`String.prototype.trim`, which includes U+FEFF). `none`
 * compares the strings exactly as they are. Only `exact` and `contains` take a mode.
 */
export const COMPARE_VERIFIER_NORMALIZE_MODES = Object.freeze(["trim", "none"] as const)
export type CompareVerifierNormalize = (typeof COMPARE_VERIFIER_NORMALIZE_MODES)[number]
export const COMPARE_VERIFIER_DEFAULT_NORMALIZE: CompareVerifierNormalize = "trim"

/**
 * The design's ceiling for `expected.txt` / `expected.json`, in UTF-8 bytes. It is nominal: the
 * expected text reaches the program inside the body, and the body inside the v2 request, so it is
 * JSON-escaped twice and shares the request's 1 MiB with the instruction (sent twice), the
 * identity and the answer. Generation also refuses an expected value that leaves no room for even
 * a one-character instruction and answer; whatever it leaves is the budget every answer to the
 * case shares, and goppi records an answer that overflows it as `answer_byte_limit`. For `json`
 * that budget is the answer's too, so a large expected document leaves room only for a small
 * answer.
 */
export const COMPARE_VERIFIER_EXPECTED_BYTE_LIMIT = MAX_VERIFIER_EXPECTED_BYTES

/** Matches the v2 protocol field ceiling, so the program refuses what the host never sends. */
export const COMPARE_VERIFIER_ANSWER_BYTE_LIMIT = 1_048_576

/**
 * Linux refuses a single argv string of 128 KiB or more (`MAX_ARG_STRLEN`, NUL included) with
 * `E2BIG`, before node starts. The program is one argv string, so this bounds `verify.mjs`.
 */
export const COMPARE_VERIFIER_PROGRAM_BYTE_LIMIT = 131_071

/**
 * `contains` checks every condition against the whole answer, so their number is bounded to
 * keep the worst case linear in the answer with a small constant.
 */
export const COMPARE_CONTAINS_CONDITION_LIMIT = 1_024

/**
 * How long one regex match may run before the program gives up on a verdict. V8's backtracking
 * engine is exponential on some patterns, so a user pattern and a hostile answer can together
 * run for hours. The match runs in a `vm` context whose timeout interrupts the regex, and a
 * timeout is reported as `unrecognized_verifier_reason`, never as a pass or a fail: pass versus
 * fail never depends on how fast the machine was. Whether the unit gets a verdict at all can, for
 * any pattern and a long enough answer; `regexTimeoutRisk` reports which patterns are in the
 * restricted `low` shapes. V8's linear-time engine would bound this by construction, but it rejects
 * the `u` flag and any counted repetition above about 16.
 */
export const COMPARE_REGEX_TIMEOUT_MS = 2_000

/**
 * The longest regex, in UTF-8 bytes, a case may use. V8 compiles a pattern only when it first
 * runs, and a syntactically valid pattern can still exceed the compiler's size or stack limits.
 * The byte ceiling bounds admitted pattern size and compilation work; it does not guarantee
 * compilation success or a fixed compile time on every platform.
 */
export const COMPARE_REGEX_PATTERN_BYTE_LIMIT = 8_192

/**
 * The answer refusals a generated program builds. Each is a value of the closed
 * `AGENT_ANSWER_REJECTION` set, so goppi scores it against the agent (`agent_answer`). A built-in
 * kind sends only these; the script adapter passes on only the first two from a cooperating
 * `verify.mjs`. A hostile `verify.mjs` shares the adapter's process and can rewrite the response
 * to name any reason, which only the host can refuse (see the module comment: an S5 requirement).
 * The rest of the closed set names companion-test envelope failures no compare kind produces.
 */
export const COMPARE_VERIFIER_REJECTION = Object.freeze({
  notJson: AGENT_ANSWER_REJECTION.notJson,
  malformed: AGENT_ANSWER_REJECTION.malformed,
  byteLimit: AGENT_ANSWER_REJECTION.byteLimit,
} as const)

/**
 * Every other non-verdict: a request or body the program cannot trust, a self-check that failed,
 * a regex that timed out, a user script that threw, returned something else or never answered.
 * goppi records it as `verifier_infra` with this detail, which is the existing token for a
 * reason goppi does not otherwise document.
 */
export const COMPARE_VERIFIER_INFRA_REASON = UNRECOGNIZED_VERIFIER_REASON

const NormalizeSchema = z.enum(COMPARE_VERIFIER_NORMALIZE_MODES)

function kindSpecSchema<Kind extends CompareVerifierKind, Shape extends z.ZodRawShape>(
  kind: Kind,
  shape: Shape,
) {
  return z
    .object({ kind: z.literal(kind), expected: z.string(), ...shape })
    .strict()
    .readonly()
}

export const CompareVerifierProgramSpecSchema = z.discriminatedUnion("kind", [
  kindSpecSchema("exact", { normalize: NormalizeSchema }),
  kindSpecSchema("contains", { normalize: NormalizeSchema }),
  kindSpecSchema("regex", {}),
  kindSpecSchema("json", {
    commitment_nonce: z.string().regex(COMMITMENT_NONCE_PATTERN).optional(),
  }),
  kindSpecSchema("script", {
    expected_file: z.enum(COMPARE_EXPECTED_FILES),
    script: z.custom<Uint8Array>((value) => value instanceof Uint8Array),
  }),
])

/**
 * One case's generated verifier. `expected` is the raw text of the case's expected file:
 * `expected.txt` for `exact`, `contains` and `regex`, `expected.json` for `json`, and either for
 * `script`, which names it in `expected_file`. `script` is the exact bytes of `verify.mjs`. The
 * meaning per kind:
 *
 * - `exact`: pass when the normalized answer equals the normalized expected text.
 * - `contains`: each non-empty line of `expected` is a condition, normalized the same way as the
 *   answer; pass when the answer contains every condition.
 * - `regex`: `expected` is one JavaScript pattern, compiled with the `u` flag, with one trailing
 *   LF or CRLF ignored. Pass when it matches anywhere in the raw answer.
 * - `json`: an answer that is not JSON is refused as `answer_not_json`; JSON with a duplicate
 *   object key, or whose top-level type differs from the expected value's, as `answer_malformed`.
 *   Otherwise pass on deep equality: objects by key set regardless of order, arrays in order,
 *   strings and keys after NFC for new programs, numbers by exact decimal value (so `1`, `1.0` and
 *   `10e-1` are equal and two
 *   integers beyond 2^53 never collapse into one).
 * - `script`: `verify.mjs` default-exports `({ instruction, answer, expected }) => result`, sync
 *   or async. `true` or `false` is the verdict; `{ refuse: "answer_not_json" }` or
 *   `{ refuse: "answer_malformed" }` refuses the answer; anything else, a throw, or no result at
 *   all is `unrecognized_verifier_reason`. `expected` is the raw expected text. That is what the
 *   adapter reads from a script that returns its result; one that tampers with the process can
 *   still forge the refusal reason, though not a pass or another unit's identity.
 */
export type CompareVerifierProgramSpec = z.infer<typeof CompareVerifierProgramSpecSchema>

export type CompareVerifierProgram = Readonly<{
  verifierId: CompareVerifierId
  outcome: "binary"
  protocol: "json_stdio_v2"
  executable: typeof COMPARE_VERIFIER_EXECUTABLE
  argv: readonly ["-e", string]
  /**
   * Canonical JSON of the generated compare envelope. The public generator writes v1;
   * isolated JSON authoring privately upgrades it to v2 before approval.
   */
  body: string
  /** `sha256:<hex>` of the `verify.mjs` bytes for `script`, `null` for the other kinds. */
  scriptSha256: string | null
}>

/**
 * Why a spec cannot be generated. Every case goes through the same validation, so these are the
 * complete list of what the verifier layer refuses:
 *
 * - `SPEC_INVALID`: not a `CompareVerifierProgramSpec` (unknown kind, missing or extra field,
 *   unknown normalization mode, a script that is not bytes, an `expected_file` on a built-in kind).
 * - `EXPECTED_EMPTY`: the expected text is empty, `exact` normalizes it to nothing, `contains`
 *   has no non-blank line, or `regex` is only a line break.
 * - `EXPECTED_NOT_WELL_FORMED`: the expected text holds a lone surrogate.
 * - `EXPECTED_TOO_LARGE`: over `COMPARE_VERIFIER_EXPECTED_BYTE_LIMIT` UTF-8 bytes, or so large
 *   once escaped into the v2 request that not even a one-character instruction and answer fit.
 * - `CONTAINS_TOO_MANY_CONDITIONS`: over `COMPARE_CONTAINS_CONDITION_LIMIT` distinct conditions.
 * - `REGEX_NOT_ONE_LINE`: a CR or LF remains after the one trailing LF or CRLF is dropped, so a
 *   second line, a trailing blank line or a lone CR is refused.
 * - `REGEX_TOO_LONG`: over `COMPARE_REGEX_PATTERN_BYTE_LIMIT` UTF-8 bytes.
 * - `REGEX_INVALID`: not a valid JavaScript pattern under the `u` flag, or one V8 cannot compile
 *   or cannot run against the empty answer within `COMPARE_REGEX_TIMEOUT_MS`.
 * - `JSON_INVALID` / `JSON_DUPLICATE_KEY`: `expected.json` does not parse, or repeats a key after NFC.
 * - `SCRIPT_EMPTY` / `SCRIPT_NOT_UTF8`: `verify.mjs` is empty or not UTF-8.
 * - `PROGRAM_TOO_LARGE`: the generated program, after escaping `verify.mjs`, exceeds
 *   `COMPARE_VERIFIER_PROGRAM_BYTE_LIMIT`.
 */
export type CompareVerifierSpecErrorCode =
  | "SPEC_INVALID"
  | "EXPECTED_EMPTY"
  | "EXPECTED_NOT_WELL_FORMED"
  | "EXPECTED_TOO_LARGE"
  | "CONTAINS_TOO_MANY_CONDITIONS"
  | "REGEX_NOT_ONE_LINE"
  | "REGEX_TOO_LONG"
  | "REGEX_INVALID"
  | "JSON_INVALID"
  | "JSON_DUPLICATE_KEY"
  | "SCRIPT_EMPTY"
  | "SCRIPT_NOT_UTF8"
  | "PROGRAM_TOO_LARGE"

export class CompareVerifierSpecError extends Error {
  readonly code: CompareVerifierSpecErrorCode

  constructor(code: CompareVerifierSpecErrorCode) {
    super(code)
    this.name = "CompareVerifierSpecError"
    this.code = code
  }
}

/**
 * The validation entry point for `goppi compare check`: the code `createCompareVerifierProgram`
 * would throw for this spec, or `null` when it generates. It runs the generator itself, so the two
 * cannot disagree, and it never throws: an input that fails in some other way, such as a detached
 * buffer, a throwing getter or a revoked proxy, is `SPEC_INVALID`.
 */
export function compareVerifierSpecError(input: unknown): CompareVerifierSpecErrorCode | null {
  try {
    createCompareVerifierProgram(input as CompareVerifierProgramSpec)
    return null
  } catch (error) {
    return error instanceof CompareVerifierSpecError ? error.code : "SPEC_INVALID"
  }
}

export function compareVerifierId(kind: CompareVerifierKind): CompareVerifierId {
  return `compare-${kind}-v1`
}

/**
 * The UTF-8 size of the program `verify.mjs` would be generated into. Compare it with
 * `COMPARE_VERIFIER_PROGRAM_BYTE_LIMIT` to refuse a script before any case is read: the embedded
 * copy is a JSON string literal, so a quote, a backslash or a line feed costs two bytes and a
 * control character six, and only the generated program itself knows the exact size. Throws
 * `CompareVerifierSpecError` for a script that is empty or not UTF-8.
 */
export function compareVerifierScriptProgramBytes(script: Uint8Array): number {
  return Buffer.byteLength(scriptProgram(script).program, "utf8")
}

/**
 * The largest `verify.mjs` that can fit, reached only by a script with nothing to escape; any
 * escaping lowers it. Derived from the adapter generated for an empty module, so it moves with
 * the adapter.
 */
export function maxCompareVerifierScriptBytes(): number {
  const emptyModule = buildProgram({
    kind: "script",
    module: "",
    scriptSha256: `sha256:${sha256Hex("")}`,
  })
  return COMPARE_VERIFIER_PROGRAM_BYTE_LIMIT - Buffer.byteLength(emptyModule, "utf8")
}

/**
 * Validates a spec and generates its verifier. The same spec always yields the same bytes. A spec
 * that no answer could ever be judged against is refused here, before approval, rather than
 * turning every unit of the case into `verifier_infra` during a paid run.
 */
export function createCompareVerifierProgram(
  input: CompareVerifierProgramSpec,
): CompareVerifierProgram {
  return createProgram(input, false)
}

/** Reconstructs the exact pre-NFC JSON program for an already sealed plan. */
export function createHistoricalCompareJsonVerifierProgram(
  input: Extract<CompareVerifierProgramSpec, { kind: "json" }>,
): CompareVerifierProgram {
  return createProgram(input, true)
}

function createProgram(
  input: CompareVerifierProgramSpec,
  legacyJson: boolean,
): CompareVerifierProgram {
  const spec = parseSpec(input)
  assertExpected(spec, legacyJson)
  const { program, scriptSha256 } =
    spec.kind === "script"
      ? scriptProgram(spec.script)
      : {
          program:
            spec.kind === "json" && legacyJson
              ? buildProgram({
                  kind: "json",
                  legacyJson: true,
                  ...(spec.commitment_nonce === undefined ? {} : { privateCommitment: true }),
                })
              : spec.kind === "json" && spec.commitment_nonce !== undefined
                ? buildProgram({ kind: "json", privateCommitment: true })
                : buildProgram({ kind: spec.kind }),
          scriptSha256: null,
        }
  if (Buffer.byteLength(program, "utf8") > COMPARE_VERIFIER_PROGRAM_BYTE_LIMIT) {
    throw new CompareVerifierSpecError("PROGRAM_TOO_LARGE")
  }
  const body = envelope(spec, scriptSha256)
  assertBodyFitsRequest(compareVerifierId(spec.kind), body)
  return Object.freeze({
    verifierId: compareVerifierId(spec.kind),
    outcome: "binary",
    protocol: "json_stdio_v2",
    executable: COMPARE_VERIFIER_EXECUTABLE,
    argv: Object.freeze(["-e", program] as const),
    body,
    scriptSha256,
  })
}

/**
 * The schema's own parse, with anything that throws on the way (a getter, a proxy) refused as
 * `SPEC_INVALID` like any other input that is not a spec.
 */
function parseSpec(input: unknown): CompareVerifierProgramSpec {
  let parsed: ReturnType<typeof CompareVerifierProgramSpecSchema.safeParse>
  try {
    parsed = CompareVerifierProgramSpecSchema.safeParse(input)
  } catch {
    throw new CompareVerifierSpecError("SPEC_INVALID")
  }
  if (!parsed.success) throw new CompareVerifierSpecError("SPEC_INVALID")
  return parsed.data
}

const MINIMAL_DIGEST = `sha256:${"0".repeat(64)}`

/**
 * Refuses a body that could never be verified: the v2 request goppi would send for the most
 * favourable unit, with one-character ids, instruction and answer, is built with the host's own
 * plan function and must fit its stdin limit.
 */
function assertBodyFitsRequest(verifierId: CompareVerifierId, body: string): void {
  const verifierDigest = calculateVerifierLogicDigest({
    verifier_id: verifierId,
    outcome: "binary",
    protocol: "json_stdio_v2",
    verifier_body: body,
  })
  const manifest = Object.fromEntries(
    [
      "system_prompt",
      "tool_descriptions",
      "tool_implementations",
      "middleware",
      "skills",
      "subagents",
      "memory",
    ].map((key) => [key, MINIMAL_DIGEST]),
  )
  try {
    createDockerVerifierExecutionPlanV2({
      argv: ["-e", ""],
      expected: {
        schema: "goppi.verifier_outcome.v1",
        case_id: "a",
        run_id: "a",
        variant_id: "a",
        split: "held_in",
        agent: { version: MINIMAL_DIGEST, manifest },
        config_hash: MINIMAL_DIGEST,
        verifier: { verifier_id: verifierId, verifier_digest: verifierDigest },
        trace_digest: MINIMAL_DIGEST,
        evalset_digest: MINIMAL_DIGEST,
        split_policy_digest: MINIMAL_DIGEST,
        assignment_digest: MINIMAL_DIGEST,
        outcome: { kind: "unknown", reason: "size check" },
        verifier_runtime_digest: MINIMAL_DIGEST,
      } as Parameters<typeof createDockerVerifierExecutionPlanV2>[0]["expected"],
      verifierOutcome: "binary",
      observation: {
        schema: "goppi.runner_verification_observation.v1",
        case_id: "a",
        run_id: "a",
        variant_id: "a",
        instruction: "x",
        assistant_output: "x",
        trace_digest: MINIMAL_DIGEST,
      },
      material: { instruction: "x", verifierBody: body },
    })
  } catch (error) {
    if (error instanceof VerifierV2Error && error.code === "VERIFIER_INPUT_LIMIT") {
      throw new CompareVerifierSpecError("EXPECTED_TOO_LARGE")
    }
    throw error
  }
}

function assertExpected(spec: CompareVerifierProgramSpec, legacyJson = false): void {
  const { expected } = spec
  if (expected.length === 0) throw new CompareVerifierSpecError("EXPECTED_EMPTY")
  if (!expected.isWellFormed()) throw new CompareVerifierSpecError("EXPECTED_NOT_WELL_FORMED")
  if (Buffer.byteLength(expected, "utf8") > COMPARE_VERIFIER_EXPECTED_BYTE_LIMIT) {
    throw new CompareVerifierSpecError("EXPECTED_TOO_LARGE")
  }
  switch (spec.kind) {
    case "exact":
      // An expected value that normalizes to nothing would pass the empty answer.
      if (normalizeText(expected, spec.normalize).length === 0) {
        throw new CompareVerifierSpecError("EXPECTED_EMPTY")
      }
      return
    case "contains": {
      const count = containsConditions(expected, spec.normalize).length
      if (count === 0) throw new CompareVerifierSpecError("EXPECTED_EMPTY")
      if (count > COMPARE_CONTAINS_CONDITION_LIMIT) {
        throw new CompareVerifierSpecError("CONTAINS_TOO_MANY_CONDITIONS")
      }
      return
    }
    case "regex": {
      const pattern = regexPattern(expected)
      if (pattern.length === 0) throw new CompareVerifierSpecError("EXPECTED_EMPTY")
      if (/[\r\n]/u.test(pattern)) throw new CompareVerifierSpecError("REGEX_NOT_ONE_LINE")
      if (Buffer.byteLength(pattern, "utf8") > COMPARE_REGEX_PATTERN_BYTE_LIMIT) {
        throw new CompareVerifierSpecError("REGEX_TOO_LONG")
      }
      assertRegexRuns(pattern)
      return
    }
    case "json":
      try {
        JSON.parse(expected)
      } catch {
        throw new CompareVerifierSpecError("JSON_INVALID")
      }
      // JSON.parse keeps the last key. NFC-equivalent keys must not overwrite each other.
      if (
        hasDuplicateJsonKey(expected, legacyJson ? (key) => key : (key) => key.normalize("NFC"))
      ) {
        throw new CompareVerifierSpecError("JSON_DUPLICATE_KEY")
      }
      return
    case "script":
      return
  }
}

/**
 * V8 checks a pattern's syntax when the RegExp is built but compiles it only when it first runs,
 * and compilation can fail on its own ("Regular expression too large", a compiler stack overflow).
 * Running it once against the empty string forces that compilation here instead of in every unit.
 * It runs the way the program does, in a fresh context under the same timeout, so even a pattern
 * that backtracks on the empty string cannot hold the host.
 */
function assertRegexRuns(pattern: string): void {
  try {
    runInNewContext(
      "new RegExp(pattern, 'u').test('')",
      { pattern },
      {
        timeout: COMPARE_REGEX_TIMEOUT_MS,
      },
    )
  } catch {
    throw new CompareVerifierSpecError("REGEX_INVALID")
  }
}

type BuiltInKind = Exclude<CompareVerifierKind, "script">

/** The one expected file each built-in kind reads; `script` names its own in the spec. */
const BUILT_IN_EXPECTED_FILE = Object.freeze({
  exact: "expected.txt",
  contains: "expected.txt",
  regex: "expected.txt",
  json: "expected.json",
} as const satisfies Record<BuiltInKind, CompareExpectedFile>)

/**
 * The public v1 body, or private v2 body for a nonce-bound JSON scorer. `bodyKeys` and
 * `expectedFilesFor` give the generated program the same shape to check it against.
 */
function envelope(spec: CompareVerifierProgramSpec, scriptSha256: string | null): string {
  const privateCommitment = spec.kind === "json" ? spec.commitment_nonce : undefined
  return canonicalJson({
    schema:
      privateCommitment === undefined
        ? COMPARE_VERIFIER_BODY_SCHEMA
        : PRIVATE_COMPARE_VERIFIER_BODY_SCHEMA,
    kind: spec.kind,
    ...("normalize" in spec ? { normalize: spec.normalize } : {}),
    ...(scriptSha256 === null ? {} : { script_sha256: scriptSha256 }),
    expected_file: spec.kind === "script" ? spec.expected_file : BUILT_IN_EXPECTED_FILE[spec.kind],
    expected: spec.expected,
    ...(privateCommitment === undefined ? {} : { commitment_nonce: privateCommitment }),
  })
}

/** The expected files the program accepts in the body for a kind. */
function expectedFilesFor(kind: CompareVerifierKind): readonly CompareExpectedFile[] {
  return kind === "script" ? COMPARE_EXPECTED_FILES : [BUILT_IN_EXPECTED_FILE[kind]]
}

/** The keys of a kind's body, sorted as the program compares them. */
function bodyKeys(kind: CompareVerifierKind, privateCommitment = false): readonly string[] {
  const keys = ["schema", "kind", "expected_file", "expected"]
  if (kind === "exact" || kind === "contains") keys.push("normalize")
  if (kind === "script") keys.push("script_sha256")
  if (privateCommitment) keys.push("commitment_nonce")
  return keys.sort()
}

function scriptProgram(script: Uint8Array): Readonly<{ program: string; scriptSha256: string }> {
  // A private copy, so the bytes hashed are the bytes embedded even if the caller's buffer changes.
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(script)
  } catch {
    // A detached buffer, or a proxy that only looks like bytes.
    throw new CompareVerifierSpecError("SPEC_INVALID")
  }
  const scriptSha256 = `sha256:${sha256Hex(bytes)}`
  return {
    program: buildProgram({ kind: "script", module: decodeScript(bytes), scriptSha256 }),
    scriptSha256,
  }
}

function decodeScript(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) throw new CompareVerifierSpecError("SCRIPT_EMPTY")
  try {
    // ignoreBOM keeps a leading BOM in the text, so re-encoding gives back the exact bytes.
    return createExactUtf8Decoder().decode(bytes)
  } catch {
    throw new CompareVerifierSpecError("SCRIPT_NOT_UTF8")
  }
}

function sha256Hex(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex")
}

// The three helpers below mirror the program's `normalizeText`, `containsConditions` and
// `regexPattern` exactly; generation uses them only to refuse a spec that cannot be judged.

function normalizeText(text: string, mode: CompareVerifierNormalize): string {
  if (mode === "none") return text
  return text.replace(/\r\n?/gu, "\n").normalize("NFC").trim()
}

function containsConditions(expected: string, mode: CompareVerifierNormalize): readonly string[] {
  const seen = new Set<string>()
  for (const line of expected.split(/\r\n|\r|\n/u)) {
    const condition = normalizeText(line, mode)
    if (condition.length > 0) seen.add(condition)
  }
  return [...seen]
}

/** Drops one trailing LF or CRLF, exactly as `application/compare` does when it compiles. */
function regexPattern(expected: string): string {
  if (expected.endsWith("\r\n")) return expected.slice(0, -2)
  if (expected.endsWith("\n")) return expected.slice(0, -1)
  return expected
}

export type RegexTimeoutRiskReason =
  /** A lookahead or lookbehind, `(?=`, `(?!`, `(?<=` or `(?<!`. */
  | "lookaround"
  | "backreference"
  /** Groups nested deeper than `REGEX_LOW_GROUP_DEPTH`. */
  | "deep_nesting"
  /** More than `REGEX_LOW_ALTERNATIVES` alternatives in the whole pattern. */
  | "many_alternatives"
  /** A counted quantifier `{n}`, `{n,}` or `{n,m}` with a bound above `REGEX_LOW_COUNT`. */
  | "large_count"
  /** A group under any quantifier but `?`, `{1}` or `{0,1}` that holds a repetition. */
  | "nested_repetition"
  /** A group under any quantifier but `?`, `{1}` or `{0,1}` that holds an alternation. */
  | "alternation_under_repetition"
  /** Two or more variable repetitions (`*`, `+`, `?`, `{n,}`, `{n,m}`). */
  | "multiple_repetitions"
  /**
   * One start of the search can inspect more than `START_WORK_LIMIT` characters, outside the one
   * shape allowed to exceed it: an anchored pattern whose only variable part is `*`, `+` or `{n,}`
   * on a single character, with at most `START_WORK_LIMIT` characters of fixed work around it.
   */
  | "costly_start"
  /** Syntax the walk does not model. It fails closed rather than guessing. */
  | "unrecognized_syntax"

export type RegexTimeoutRisk = Readonly<{
  risk: "low" | "elevated"
  reasons: readonly RegexTimeoutRiskReason[]
}>

/** The deepest group nesting a `low` pattern may have. */
const REGEX_LOW_GROUP_DEPTH = 4
/** The most alternatives, over every alternation in the pattern, a `low` pattern may have. */
const REGEX_LOW_ALTERNATIVES = 16
/** The largest bound a counted quantifier in a `low` pattern may have. */
const REGEX_LOW_COUNT = 64

/**
 * The most characters one start of a `low` pattern may inspect. The work of siblings adds up,
 * alternatives included, and a repetition multiplies its atom; an unbounded repetition is
 * unbounded work. See `regexTimeoutRisk` for the restricted-shape allowlist.
 */
const START_WORK_LIMIT = 64

/**
 * A check-time warning for a `regex` case: `low` or `elevated`.
 *
 * `low` is an allowlist of restricted shapes, not a proof. A pattern is `low`
 * only when all of these hold: no lookaround and no backreference; groups nested at most
 * `REGEX_LOW_GROUP_DEPTH` deep; at most `REGEX_LOW_ALTERNATIVES` alternatives in total; no group
 * under a quantifier other than `?`, `{1}` or `{0,1}` holds a repetition or an alternation; every counted quantifier
 * bound at most `REGEX_LOW_COUNT`; at most one variable repetition; and one start of the search
 * inspects at most `START_WORK_LIMIT` characters, except for an anchored (`^`) pattern whose only
 * variable part is `*`, `+` or `{n,}` on a single character (a literal, `.`, a class or a class
 * escape) with at most `START_WORK_LIMIT` characters of fixed work, `n` included. Anything the
 * walk does not model is `elevated`.
 *
 * The allowlist restricts structural work but does not guarantee a match within
 * `COMPARE_REGEX_TIMEOUT_MS`. Answer length, scheduling and machine speed can still cause
 * a `low` pattern to lose its verdict to the timeout.
 *
 * `elevated` means the pattern may lose its verdict to the `COMPARE_REGEX_TIMEOUT_MS` timeout on
 * a long answer: every unit it cannot finish is `unrecognized_verifier_reason`. Many `elevated`
 * patterns are fast in practice.
 *
 * `expected` is the case's `expected.txt` text; it throws `CompareVerifierSpecError` for text the
 * generator refuses.
 */
export function regexTimeoutRisk(expected: string): RegexTimeoutRisk {
  const refused = compareVerifierSpecError({ kind: "regex", expected })
  if (refused !== null) throw new CompareVerifierSpecError(refused)
  const scan = scanPatternStructure(regexPattern(expected))
  if (scan === null) return riskOf(["unrecognized_syntax"])
  const reasons: RegexTimeoutRiskReason[] = []
  if (scan.lookaround) reasons.push("lookaround")
  if (scan.backreference) reasons.push("backreference")
  if (scan.depth > REGEX_LOW_GROUP_DEPTH) reasons.push("deep_nesting")
  if (scan.alternatives > REGEX_LOW_ALTERNATIVES) reasons.push("many_alternatives")
  if (scan.largestCount > REGEX_LOW_COUNT) reasons.push("large_count")
  if (scan.nested) reasons.push("nested_repetition")
  if (scan.alternationUnderRepetition) reasons.push("alternation_under_repetition")
  if (scan.variable >= 2) reasons.push("multiple_repetitions")
  const withinWork = scan.work <= START_WORK_LIMIT
  const anchoredStar =
    scan.anchored &&
    scan.variable === 1 &&
    scan.singleCharacterStar &&
    scan.fixedWork <= START_WORK_LIMIT
  if (scan.variable <= 1 && !withinWork && !anchoredStar) reasons.push("costly_start")
  return riskOf(reasons)
}

function riskOf(reasons: readonly RegexTimeoutRiskReason[]): RegexTimeoutRisk {
  return Object.freeze({
    risk: reasons.length === 0 ? "low" : "elevated",
    reasons: Object.freeze([...reasons]),
  })
}

/** The quantifiable thing a quantifier would apply to: its work, and its group if it is one. */
type PatternAtom = Readonly<{
  work: number
  fixedWork: number
  group: PatternFrame | null
}>

type PatternFrame = {
  /** Work of the alternatives already closed by `|`, summed. */
  closedWork: number
  closedFixedWork: number
  /** Work of the alternative being read. */
  work: number
  /** The same, with each variable repetition counted at its minimum. */
  fixedWork: number
  bars: number
  quantified: boolean
  alternation: boolean
  last: PatternAtom | null
}

type PatternStructure = Readonly<{
  anchored: boolean
  lookaround: boolean
  backreference: boolean
  depth: number
  alternatives: number
  largestCount: number
  nested: boolean
  alternationUnderRepetition: boolean
  variable: number
  /** Whether the one variable repetition, if any, is `*`, `+` or `{n,}` on a single character. */
  singleCharacterStar: boolean
  /** The most characters one start can inspect; `Infinity` for unbounded repetition. */
  work: number
  /** The same with every variable repetition at its minimum. */
  fixedWork: number
}>

/**
 * A structural walk over a pattern that already compiles under the `u` flag. It returns `null`
 * for anything it does not model, so the caller fails closed.
 */
function scanPatternStructure(pattern: string): PatternStructure | null {
  const newFrame = (): PatternFrame => ({
    closedWork: 0,
    closedFixedWork: 0,
    work: 0,
    fixedWork: 0,
    bars: 0,
    quantified: false,
    alternation: false,
    last: null,
  })
  const frames: PatternFrame[] = [newFrame()]
  const current = () => frames[frames.length - 1] as PatternFrame
  const addAtom = (atom: PatternAtom) => {
    const frame = current()
    frame.work += atom.work
    frame.fixedWork += atom.fixedWork
    frame.last = atom
  }
  let lookaround = false
  let backreference = false
  let depth = 0
  let alternatives = 0
  let largestCount = 0
  let nested = false
  let alternationUnderRepetition = false
  let variable = 0
  let singleCharacterStar = false
  let index = 0
  while (index < pattern.length) {
    const char = pattern[index] as string
    if (char === "\\") {
      const escaped = escapeEnd(pattern, index)
      if (escaped === null) return null
      if (escaped.backreference) backreference = true
      const work = escaped.backreference ? Number.POSITIVE_INFINITY : 1
      addAtom({ work, fixedWork: work, group: null })
      index = escaped.end
      continue
    }
    if (char === "[") {
      const end = classEnd(pattern, index)
      if (end === null) return null
      addAtom({ work: 1, fixedWork: 1, group: null })
      index = end
      continue
    }
    if (char === "(") {
      const body = groupBodyStart(pattern, index)
      if (body === null) return null
      if (isLookaround(pattern, index)) lookaround = true
      frames.push(newFrame())
      depth = Math.max(depth, frames.length - 1)
      index = body
      continue
    }
    if (char === ")") {
      if (frames.length === 1) return null
      const closed = frames.pop() as PatternFrame
      if (closed.bars > 0) alternatives += closed.bars + 1
      const parent = current()
      parent.quantified ||= closed.quantified
      parent.alternation ||= closed.alternation
      addAtom({
        work: closed.closedWork + closed.work,
        fixedWork: closed.closedFixedWork + closed.fixedWork,
        group: closed,
      })
      index += 1
      continue
    }
    if (char === "|") {
      const frame = current()
      frame.closedWork += frame.work
      frame.closedFixedWork += frame.fixedWork
      frame.work = 0
      frame.fixedWork = 0
      frame.bars += 1
      frame.alternation = true
      frame.last = null
      index += 1
      continue
    }
    if (char === "^" || char === "$") {
      current().last = null
      index += 1
      continue
    }
    if (char === "*" || char === "+" || char === "?" || char === "{") {
      const quantifier = readQuantifier(pattern, index)
      const frame = current()
      const atom = frame.last
      if (quantifier === null || atom === null) return null
      if (char === "{") {
        largestCount = Math.max(largestCount, quantifier.min, quantifier.writtenMax)
      }
      const isVariable = quantifier.min !== quantifier.max
      if (isVariable) {
        variable += 1
        singleCharacterStar =
          quantifier.max === Number.POSITIVE_INFINITY && atom.group === null && atom.work === 1
      }
      const group = atom.group
      // Only `?`, `{1}` and `{0,1}` may wrap a group that holds repetition or alternation.
      if (group !== null && quantifier.max !== 1) {
        if (group.quantified) nested = true
        if (group.alternation) alternationUnderRepetition = true
      }
      frame.work += repeatedWork(atom.work, quantifier.max) - atom.work
      frame.fixedWork += repeatedWork(atom.fixedWork, quantifier.min) - atom.fixedWork
      frame.quantified = true
      frame.last = null
      index = quantifier.end
      continue
    }
    // Any other character is one literal atom; a surrogate pair is one character under `u`.
    const code = pattern.charCodeAt(index)
    const pair = code >= 0xd800 && code <= 0xdbff && index + 1 < pattern.length
    addAtom({ work: 1, fixedWork: 1, group: null })
    index += pair ? 2 : 1
  }
  if (frames.length !== 1) return null
  const top = current()
  if (top.bars > 0) alternatives += top.bars + 1
  return {
    anchored: pattern.startsWith("^") && top.bars === 0,
    lookaround,
    backreference,
    depth,
    alternatives,
    largestCount,
    nested,
    alternationUnderRepetition,
    variable,
    singleCharacterStar,
    work: top.closedWork + top.work,
    fixedWork: top.closedFixedWork + top.fixedWork,
  }
}

function isLookaround(pattern: string, open: number): boolean {
  if (pattern[open + 1] !== "?") return false
  const kind = pattern[open + 2]
  if (kind === "=" || kind === "!") return true
  return kind === "<" && (pattern[open + 3] === "=" || pattern[open + 3] === "!")
}

function repeatedWork(work: number, times: number): number {
  return work === 0 || times === 0 ? 0 : work * times
}

/** The end of the escape at `start`, and whether it is a backreference; `null` if malformed. */
function escapeEnd(
  pattern: string,
  start: number,
): Readonly<{ end: number; backreference: boolean }> | null {
  const next = pattern[start + 1]
  if (next === undefined) return null
  if (next >= "1" && next <= "9") {
    let end = start + 2
    while (
      end < pattern.length &&
      (pattern[end] as string) >= "0" &&
      (pattern[end] as string) <= "9"
    ) {
      end += 1
    }
    return { end, backreference: true }
  }
  if (next === "k") {
    if (pattern[start + 2] !== "<") return null
    const close = pattern.indexOf(">", start + 3)
    return close === -1 ? null : { end: close + 1, backreference: true }
  }
  if ((next === "p" || next === "P" || next === "u") && pattern[start + 2] === "{") {
    const close = pattern.indexOf("}", start + 3)
    return close === -1 ? null : { end: close + 1, backreference: false }
  }
  if (next === "u") return { end: start + 6, backreference: false }
  if (next === "x") return { end: start + 4, backreference: false }
  if (next === "c") return { end: start + 3, backreference: false }
  const code = next.charCodeAt(0)
  const pair = code >= 0xd800 && code <= 0xdbff
  return { end: start + (pair ? 3 : 2), backreference: false }
}

/** Past the `]` closing the class at `start`, or `null`. Under `u` a class does not nest. */
function classEnd(pattern: string, start: number): number | null {
  let index = start + 1
  while (index < pattern.length) {
    if (pattern[index] === "]") return index + 1
    index += pattern[index] === "\\" ? 2 : 1
  }
  return null
}

/**
 * Past `(`, `(?:`, `(?=`, `(?!`, `(?<=`, `(?<!`, `(?<name>` or a modifier group such as
 * `(?i-s:`; `null` for any other form.
 */
function groupBodyStart(pattern: string, open: number): number | null {
  if (pattern[open + 1] !== "?") return open + 1
  const kind = pattern[open + 2]
  if (kind === ":" || kind === "=" || kind === "!") return open + 3
  if (kind === "<") {
    const next = pattern[open + 3]
    if (next === "=" || next === "!") return open + 4
    const close = pattern.indexOf(">", open + 3)
    return close === -1 ? null : close + 1
  }
  const modifiers = /^[ims]*(?:-[ims]+)?:/u.exec(pattern.slice(open + 2, open + 12))
  return modifiers === null ? null : open + 2 + modifiers[0].length
}

/**
 * The quantifier at `index` with its bounds, or `null` if it is not one. `{n,m}` is read to its
 * closing brace however long it is, and a count too large to matter is treated as unbounded.
 * `writtenMax` is the largest number written in a counted quantifier, 0 for `*`, `+` and `?`.
 * A lazy `?` suffix is consumed.
 */
function readQuantifier(
  pattern: string,
  index: number,
): Readonly<{ min: number; max: number; writtenMax: number; end: number }> | null {
  const char = pattern[index]
  let bounds: Readonly<{ min: number; max: number; writtenMax: number; end: number }> | null = null
  if (char === "*")
    bounds = { min: 0, max: Number.POSITIVE_INFINITY, writtenMax: 0, end: index + 1 }
  if (char === "+")
    bounds = { min: 1, max: Number.POSITIVE_INFINITY, writtenMax: 0, end: index + 1 }
  if (char === "?") bounds = { min: 0, max: 1, writtenMax: 0, end: index + 1 }
  if (char === "{") {
    const first = readCount(pattern, index + 1)
    if (first === null) return null
    if (pattern[first.end] === "}") {
      bounds = { min: first.value, max: first.value, writtenMax: first.value, end: first.end + 1 }
    } else if (pattern[first.end] === ",") {
      if (pattern[first.end + 1] === "}") {
        bounds = {
          min: first.value,
          max: Number.POSITIVE_INFINITY,
          writtenMax: first.value,
          end: first.end + 2,
        }
      } else {
        const second = readCount(pattern, first.end + 1)
        if (second === null || pattern[second.end] !== "}") return null
        bounds = {
          min: first.value,
          max: second.value,
          writtenMax: second.value,
          end: second.end + 1,
        }
      }
    } else {
      return null
    }
  }
  if (bounds === null) return null
  return pattern[bounds.end] === "?" ? { ...bounds, end: bounds.end + 1 } : bounds
}

/** A run of digits; leading zeros are ignored, and more than 9 significant digits is unbounded. */
function readCount(
  pattern: string,
  start: number,
): Readonly<{ value: number; end: number }> | null {
  let end = start
  while (
    end < pattern.length &&
    (pattern[end] as string) >= "0" &&
    (pattern[end] as string) <= "9"
  ) {
    end += 1
  }
  if (end === start) return null
  const digits = pattern.slice(start, end).replace(/^0+/u, "")
  const value = digits.length > 9 ? Number.POSITIVE_INFINITY : Number(digits === "" ? "0" : digits)
  return { value, end }
}

/** A built-in kind's program depends on the kind alone; `script` also embeds its module. */
type ProgramSource =
  | Readonly<{ kind: BuiltInKind }>
  | Readonly<{ kind: "json"; privateCommitment: true }>
  | Readonly<{ kind: "json"; legacyJson: true; privateCommitment?: true }>
  | Readonly<{ kind: "script"; module: string; scriptSha256: string }>

/** What sets one kind's program apart from the code every kind shares. */
type KindCode = Readonly<{
  /** `require` lines after `node:fs`. */
  modules: readonly string[]
  /** Constants after the answer byte limit. */
  constants: readonly string[]
  /** Everything after the shared request handling. */
  code: readonly string[]
}>

/**
 * The program, assembled from fixed parts. The only values interpolated are goppi's own
 * constants, each through `JSON.stringify`, and for `script` the user's module text and its
 * digest, also through `JSON.stringify`, which always yields one well-formed string literal.
 */
function buildProgram(source: ProgramSource): string {
  const own = kindCode(source)
  const privateCommitment = "privateCommitment" in source
  return [
    header(source.kind, own, privateCommitment),
    privateCommitment ? SHARED_CODE_V2 : SHARED_CODE,
    ...own.code,
  ].join("\n")
}

/** The modules the program loads and goppi's own constants it reads. */
function header(kind: CompareVerifierKind, own: KindCode, privateCommitment = false): string {
  return [
    "'use strict';",
    "const fs = require('node:fs');",
    ...own.modules,
    `const KIND = ${JSON.stringify(kind)};`,
    `const VERIFIER_ID = ${JSON.stringify(compareVerifierId(kind))};`,
    `const BODY_SCHEMA = ${JSON.stringify(
      privateCommitment ? PRIVATE_COMPARE_VERIFIER_BODY_SCHEMA : COMPARE_VERIFIER_BODY_SCHEMA,
    )};`,
    `const BODY_KEYS = ${JSON.stringify(bodyKeys(kind, privateCommitment))};`,
    `const EXPECTED_FILES = ${JSON.stringify(expectedFilesFor(kind))};`,
    `const NORMALIZE_MODES = ${JSON.stringify(COMPARE_VERIFIER_NORMALIZE_MODES)};`,
    `const ANSWER_BYTE_LIMIT = ${COMPARE_VERIFIER_ANSWER_BYTE_LIMIT};`,
    ...own.constants,
    `const REJECTION = ${JSON.stringify(COMPARE_VERIFIER_REJECTION)};`,
    `const INFRA_REASON = ${JSON.stringify(COMPARE_VERIFIER_INFRA_REASON)};`,
  ].join("\n")
}

function kindCode(source: ProgramSource): KindCode {
  switch (source.kind) {
    case "exact":
      return { modules: [], constants: [], code: [NORMALIZE_TEXT, EXACT_JUDGE, SYNC_RUN] }
    case "contains":
      return {
        modules: [],
        constants: [`const CONDITION_LIMIT = ${COMPARE_CONTAINS_CONDITION_LIMIT};`],
        code: [NORMALIZE_TEXT, CONTAINS_JUDGE, SYNC_RUN],
      }
    case "regex":
      return {
        modules: ["const vm = require('node:vm');"],
        constants: [
          `const REGEX_TIMEOUT_MS = ${COMPARE_REGEX_TIMEOUT_MS};`,
          `const PATTERN_BYTE_LIMIT = ${COMPARE_REGEX_PATTERN_BYTE_LIMIT};`,
        ],
        code: [REGEX_JUDGE, SYNC_RUN],
      }
    case "json":
      return {
        modules: [],
        constants: [],
        code: ["legacyJson" in source ? JSON_JUDGE_LEGACY : JSON_JUDGE, SYNC_RUN],
      }
    case "script":
      return {
        modules: ["const crypto = require('node:crypto');"],
        constants: [],
        code: [
          `const USER_SCRIPT = ${JSON.stringify(source.module)};`,
          `const SCRIPT_SHA256 = ${JSON.stringify(source.scriptSha256)};`,
          SCRIPT_ADAPTER,
        ],
      }
  }
}

function blankLineSeparated(...parts: readonly string[]): string {
  return parts.join("\n\n")
}

/**
 * The response and the identity it echoes. `respond` is the only writer, answers at most once and
 * takes every identity field from the request.
 */
const RESPONSE_CHANNEL = `// Taken before anything else runs, so later code cannot reroute or reshape the response.
const writeStdout = process.stdout.write.bind(process.stdout);
const stringify = JSON.stringify;
let identity = null;
let responded = false;`

const IDENTITY_ECHO = `// The response repeats the request's identity field by field. Nothing in it is ever read from
// the answer or the body, so an answer cannot name a different case, run or verifier.
function readIdentity(expected) {
  if (!isPlainObject(expected) || !isPlainObject(expected.verifier)) return null;
  const echoed = {
    case_id: expected.case_id,
    run_id: expected.run_id,
    variant_id: expected.variant_id,
    config_hash: expected.config_hash,
    trace_digest: expected.trace_digest,
    verifier: {
      verifier_id: expected.verifier.verifier_id,
      verifier_digest: expected.verifier.verifier_digest
    },
    verifier_runtime_digest: expected.verifier_runtime_digest
  };
  const values = [echoed.case_id, echoed.run_id, echoed.variant_id, echoed.config_hash,
    echoed.trace_digest, echoed.verifier.verifier_id, echoed.verifier.verifier_digest,
    echoed.verifier_runtime_digest];
  return values.every(isNonEmptyString) ? echoed : null;
}

// Exactly one response per process. Without an identity the caller would reject any response,
// so the program exits non-zero and the call site records verifier_infra.
function respond(outcome) {
  if (responded) return;
  responded = true;
  if (identity === null) { process.exitCode = 1; return; }
  writeStdout(stringify({
    schema: 'goppi.verifier_response.v2',
    case_id: identity.case_id,
    run_id: identity.run_id,
    variant_id: identity.variant_id,
    config_hash: identity.config_hash,
    trace_digest: identity.trace_digest,
    verifier: identity.verifier,
    verifier_runtime_digest: identity.verifier_runtime_digest,
    outcome: outcome
  }));
}`

const VALUE_CHECKS = `function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}`

/** The only outcome builders; every reason comes from `INFRA_REASON` or `REJECTION`. */
const OUTCOMES = `function infra() { return { kind: 'indeterminate', reason: INFRA_REASON }; }
function refuse(reason) { return { kind: 'indeterminate', reason: reason }; }
function verdict(value) { return { kind: 'binary', value: value === true }; }`

const ENVELOPE = `// The goppi.compare_expected.v1 envelope, in canonical form: exactly the keys this kind's body
// has, this schema and kind, an expected file this kind reads, and the raw expected text.
function parseBody(text) {
  let body;
  try { body = JSON.parse(text); } catch (cause) { return null; }
  if (!isPlainObject(body)) return null;
  const keys = Object.keys(body).sort();
  if (keys.length !== BODY_KEYS.length) return null;
  for (let index = 0; index < keys.length; index += 1) {
    if (keys[index] !== BODY_KEYS[index]) return null;
  }
  // Every value is a string, and the text must be exactly its canonical form: sorted keys, no
  // whitespace, each key once. JSON.parse keeps the last of two equal keys, so a body that repeats
  // one reads differently to different parsers and is refused rather than resolved.
  let canonical = '{';
  for (let index = 0; index < keys.length; index += 1) {
    const value = body[keys[index]];
    if (typeof value !== 'string') return null;
    canonical += (index === 0 ? '' : ',') + stringify(keys[index]) + ':' + stringify(value);
  }
  if (canonical + '}' !== text) return null;
  if (body.schema !== BODY_SCHEMA || body.kind !== KIND) return null;
  if (EXPECTED_FILES.indexOf(body.expected_file) === -1) return null;
  if (!isNonEmptyString(body.expected)) return null;
  if (body.normalize !== undefined && NORMALIZE_MODES.indexOf(body.normalize) === -1) return null;
  return body;
}`

const ENVELOPE_V2 = `// The goppi.compare_expected.v2 envelope, in canonical form: exactly the JSON scorer keys,
// including a private 256-bit commitment nonce, and the raw expected text.
function parseBody(text) {
  let body;
  try { body = JSON.parse(text); } catch (cause) { return null; }
  if (!isPlainObject(body)) return null;
  const keys = Object.keys(body).sort();
  if (keys.length !== BODY_KEYS.length) return null;
  for (let index = 0; index < keys.length; index += 1) {
    if (keys[index] !== BODY_KEYS[index]) return null;
  }
  let canonical = '{';
  for (let index = 0; index < keys.length; index += 1) {
    const value = body[keys[index]];
    if (typeof value !== 'string') return null;
    canonical += (index === 0 ? '' : ',') + stringify(keys[index]) + ':' + stringify(value);
  }
  if (canonical + '}' !== text) return null;
  if (body.schema !== BODY_SCHEMA || body.kind !== KIND) return null;
  if (EXPECTED_FILES.indexOf(body.expected_file) === -1) return null;
  if (!isNonEmptyString(body.expected)) return null;
  if (!/^[a-f0-9]{64}$/.test(body.commitment_nonce)) return null;
  return body;
}`

const REQUEST = `// Returns null for anything goppi would not have sent. identity is set first, so even a request
// refused here is answered for the case it names.
function readRequest() {
  const request = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (!isPlainObject(request)) return null;
  identity = readIdentity(request.expected);
  if (identity === null) return null;
  if (request.schema !== 'goppi.verifier_request.v2') return null;
  if (identity.verifier.verifier_id !== VERIFIER_ID) return null;
  if (!isPlainObject(request.task) || !isPlainObject(request.material)) return null;
  const answer = request.task.assistant_output;
  const instruction = request.task.instruction;
  if (typeof answer !== 'string' || typeof instruction !== 'string') return null;
  const body = parseBody(request.material.verifierBody);
  if (body === null) return null;
  return { instruction: instruction, answer: answer, body: body };
}`

/**
 * The exit guarantees. A process that exits on its own still answers; a synchronous kind answers
 * whatever `main` returns or throws; the script adapter exits as soon as it has answered.
 */
const ANSWER_AT_EXIT = `// A process that reaches exit without a verdict still answers, as a non-verdict.
process.on('exit', function () { respond(infra()); });`

const SYNC_EXIT = `let outcome;
try { outcome = main(); } catch (cause) { outcome = infra(); }
respond(outcome);`

const SCRIPT_EXIT = `// Exit as soon as the response is written: a timer or handle verify.mjs left open must not hold
// a finished verdict hostage until the workload timeout. Pipe writes are synchronous on Linux.
function finish(outcome) {
  respond(outcome);
  process.exit();
}

main().then(finish, function () { finish(infra()); });`

/** The code every kind shares, in program order. */
const SHARED_CODE = blankLineSeparated(
  RESPONSE_CHANNEL,
  VALUE_CHECKS,
  OUTCOMES,
  IDENTITY_ECHO,
  ANSWER_AT_EXIT,
  ENVELOPE,
  REQUEST,
)

const SHARED_CODE_V2 = blankLineSeparated(
  RESPONSE_CHANNEL,
  VALUE_CHECKS,
  OUTCOMES,
  IDENTITY_ECHO,
  ANSWER_AT_EXIT,
  ENVELOPE_V2,
  REQUEST,
)

/** The start of every kind's `main`: a request goppi sent, with an answer inside the limit. */
const ADMIT_REQUEST = `  const request = readRequest();
  if (request === null) return infra();
  if (Buffer.byteLength(request.answer, 'utf8') > ANSWER_BYTE_LIMIT) {
    return refuse(REJECTION.byteLimit);
  }`

/** A built-in kind's `main`: its `judge` decides the outcome from the answer and the body. */
const SYNC_MAIN = `function main() {
${ADMIT_REQUEST}
  return judge(request.answer, request.body);
}`

const SYNC_RUN = blankLineSeparated(SYNC_MAIN, SYNC_EXIT)

/** Each built-in kind's `judge`. `exact` and `contains` share `normalizeText`. */
const NORMALIZE_TEXT = String.raw`function normalizeText(text, mode) {
  if (mode === 'none') return text;
  return text.replace(/\r\n?/g, '\n').normalize('NFC').trim();
}`

const EXACT_JUDGE = `function judge(answer, body) {
  const expected = normalizeText(body.expected, body.normalize);
  if (expected.length === 0) return infra();
  return verdict(normalizeText(answer, body.normalize) === expected);
}`

const CONTAINS_JUDGE = String.raw`function containsConditions(expected, mode) {
  const seen = new Set();
  const list = [];
  for (const line of expected.split(/\r\n|\r|\n/)) {
    const condition = normalizeText(line, mode);
    if (condition.length === 0 || seen.has(condition)) continue;
    seen.add(condition);
    list.push(condition);
  }
  return list;
}

function judge(answer, body) {
  const conditions = containsConditions(body.expected, body.normalize);
  if (conditions.length === 0 || conditions.length > CONDITION_LIMIT) return infra();
  const text = normalizeText(answer, body.normalize);
  return verdict(conditions.every(function (condition) { return text.includes(condition); }));
}`

const REGEX_JUDGE = String.raw`function regexPattern(expected) {
  if (expected.endsWith('\r\n')) return expected.slice(0, -2);
  if (expected.endsWith('\n')) return expected.slice(0, -1);
  return expected;
}

// The match runs in its own context under a timeout that interrupts a backtracking regex. Only
// a boolean from a match that finished is a verdict; a timeout or a bad pattern is not.
function judge(answer, body) {
  const pattern = regexPattern(body.expected);
  if (pattern.length === 0 || /[\r\n]/.test(pattern)) return infra();
  if (Buffer.byteLength(pattern, 'utf8') > PATTERN_BYTE_LIMIT) return infra();
  const context = vm.createContext({ pattern: pattern, answer: answer });
  let matched;
  try {
    matched = vm.runInContext("new RegExp(pattern, 'u').test(answer)", context,
      { timeout: REGEX_TIMEOUT_MS });
  } catch (cause) {
    return infra();
  }
  return typeof matched === 'boolean' ? verdict(matched) : infra();
}`

const JSON_JUDGE = String.raw`// The answer is scanned into a tree of its own, never used as parsed by JSON.parse: numbers keep
// their exact decimal value, a duplicate key is visible, keys live in a Map so __proto__ is just
// a key, and every walk is iterative so nesting depth cannot overflow the stack. The scanner only
// ever sees text JSON.parse has already accepted, so it only has to find token boundaries.
const DUPLICATE_KEY = { duplicate: true };
const NUMBER_TOKEN = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
const NUMBER_PARTS = /^(-?)([0-9]+)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/;

function skipWhitespace(text, index) {
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) break;
    index += 1;
  }
  return index;
}

function stringEnd(text, start) {
  let cursor = start + 1;
  while (cursor < text.length && text.charCodeAt(cursor) !== 0x22) {
    cursor += text.charCodeAt(cursor) === 0x5c ? 2 : 1;
  }
  if (cursor >= text.length) throw new Error('JSON_SCAN');
  return cursor + 1;
}

// Sign, significant digits and exponent, with leading and trailing zeros moved into the
// exponent: equal strings exactly when the decimal values are equal. Loops rather than regexes
// strip the zeros, because /0+$/ backtracks quadratically over a long run of zeros.
function canonicalNumber(lexeme) {
  const parts = NUMBER_PARTS.exec(lexeme);
  if (parts === null) throw new Error('JSON_SCAN');
  const fraction = parts[3] === undefined ? '' : parts[3];
  const digits = parts[2] + fraction;
  let start = 0;
  while (start < digits.length && digits.charCodeAt(start) === 0x30) start += 1;
  let end = digits.length;
  while (end > start && digits.charCodeAt(end - 1) === 0x30) end -= 1;
  if (start === end) return '0';
  const exponent = BigInt(parts[4] === undefined ? '0' : parts[4]) -
    BigInt(fraction.length) + BigInt(digits.length - end);
  return parts[1] + digits.slice(start, end) + 'e' + exponent.toString();
}

function readScalar(text, index) {
  const char = text[index];
  if (char === '"') {
    const end = stringEnd(text, index);
    return { value: { type: 'string', value: JSON.parse(text.slice(index, end)).normalize('NFC') }, end: end };
  }
  if (text.startsWith('true', index)) return { value: { type: 'boolean', value: true }, end: index + 4 };
  if (text.startsWith('false', index)) return { value: { type: 'boolean', value: false }, end: index + 5 };
  if (text.startsWith('null', index)) return { value: { type: 'null', value: null }, end: index + 4 };
  NUMBER_TOKEN.lastIndex = index;
  const match = NUMBER_TOKEN.exec(text);
  if (match === null) throw new Error('JSON_SCAN');
  return { value: { type: 'number', value: canonicalNumber(match[0]) }, end: NUMBER_TOKEN.lastIndex };
}

function readKey(text, index, frame) {
  const end = stringEnd(text, index);
  frame.key = JSON.parse(text.slice(index, end)).normalize('NFC');
  const colon = skipWhitespace(text, end);
  if (text[colon] !== ':') throw new Error('JSON_SCAN');
  return colon + 1;
}

function scanJson(text) {
  const stack = [];
  let index = 0;
  for (;;) {
    index = skipWhitespace(text, index);
    let value;
    const char = text[index];
    if (char === '{' || char === '[') {
      const node = char === '{'
        ? { type: 'object', members: new Map() }
        : { type: 'array', items: [] };
      index = skipWhitespace(text, index + 1);
      if (text[index] === (char === '{' ? '}' : ']')) {
        index += 1;
        value = node;
      } else {
        const frame = { node: node, key: null };
        if (node.type === 'object') index = readKey(text, index, frame);
        stack.push(frame);
        continue;
      }
    } else {
      const scalar = readScalar(text, index);
      value = scalar.value;
      index = scalar.end;
    }
    for (;;) {
      if (stack.length === 0) return value;
      const frame = stack[stack.length - 1];
      if (frame.node.type === 'array') {
        frame.node.items.push(value);
      } else {
        if (frame.node.members.has(frame.key)) return DUPLICATE_KEY;
        frame.node.members.set(frame.key, value);
      }
      index = skipWhitespace(text, index);
      const separator = text[index];
      index += 1;
      if (separator === ',') {
        if (frame.node.type === 'object') index = readKey(text, skipWhitespace(text, index), frame);
        break;
      }
      if (separator !== (frame.node.type === 'object' ? '}' : ']')) throw new Error('JSON_SCAN');
      value = frame.node;
      stack.pop();
    }
  }
}

function sameValue(left, right) {
  const pending = [[left, right]];
  while (pending.length > 0) {
    const pair = pending.pop();
    const a = pair[0];
    const b = pair[1];
    if (a.type !== b.type) return false;
    if (a.type === 'object') {
      if (a.members.size !== b.members.size) return false;
      for (const entry of a.members) {
        if (!b.members.has(entry[0])) return false;
        pending.push([entry[1], b.members.get(entry[0])]);
      }
    } else if (a.type === 'array') {
      if (a.items.length !== b.items.length) return false;
      for (let index = 0; index < a.items.length; index += 1) {
        pending.push([a.items[index], b.items[index]]);
      }
    } else if (a.value !== b.value) {
      return false;
    }
  }
  return true;
}

function judge(answer, body) {
  let expected;
  try {
    JSON.parse(body.expected);
    expected = scanJson(body.expected);
  } catch (cause) {
    return infra();
  }
  if (expected === DUPLICATE_KEY) return infra();
  try {
    JSON.parse(answer);
  } catch (cause) {
    return cause instanceof SyntaxError ? refuse(REJECTION.notJson) : infra();
  }
  const actual = scanJson(answer);
  if (actual === DUPLICATE_KEY || actual.type !== expected.type) return refuse(REJECTION.malformed);
  return verdict(sameValue(expected, actual));
}`

// Retain the pre-NFC program bytes for already sealed v1 and v2 plans.
const JSON_JUDGE_LEGACY = JSON_JUDGE.replaceAll(".normalize('NFC')", "")

/**
 * The script adapter: checks that the approved body, this program and the embedded module name
 * the same `verify.mjs`, loads the module, and reads its result.
 */
const SCRIPT_RESULT = `// Only a strict boolean or a plain { refuse } naming one of the two refusals a script may use is
// read as a result. A getter, a proxy or an extra key is not a result.
function readResult(result) {
  if (result === true || result === false) return verdict(result);
  if (!isPlainObject(result)) return infra();
  const prototype = Object.getPrototypeOf(result);
  if (prototype !== Object.prototype && prototype !== null) return infra();
  const keys = Reflect.ownKeys(result);
  if (keys.length !== 1 || keys[0] !== 'refuse') return infra();
  const descriptor = Object.getOwnPropertyDescriptor(result, 'refuse');
  if (descriptor === undefined || !('value' in descriptor)) return infra();
  if (descriptor.value === REJECTION.notJson || descriptor.value === REJECTION.malformed) {
    return refuse(descriptor.value);
  }
  return infra();
}`

const SCRIPT_MAIN = `function sha256(text) {
  return 'sha256:' + crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

async function main() {
${ADMIT_REQUEST}
  // The approved body, the digest this program was built with and the module it carries must
  // all name the same verify.mjs.
  if (request.body.script_sha256 !== SCRIPT_SHA256 || sha256(USER_SCRIPT) !== SCRIPT_SHA256) {
    return infra();
  }
  // What verify.mjs prints goes to stderr, so a log line cannot become a second response line.
  process.stdout.write = process.stderr.write.bind(process.stderr);
  const loaded = await import('data:text/javascript;base64,' +
    Buffer.from(USER_SCRIPT, 'utf8').toString('base64'));
  if (typeof loaded.default !== 'function') return infra();
  const input = Object.freeze({
    instruction: request.instruction,
    answer: request.answer,
    expected: request.body.expected
  });
  return readResult(await loaded.default(input));
}`

const SCRIPT_ADAPTER = blankLineSeparated(SCRIPT_RESULT, SCRIPT_MAIN, SCRIPT_EXIT)
