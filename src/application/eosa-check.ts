import { chmod, mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"

import {
  EOSA_CAPABILITIES_ARGUMENTS,
  EOSA_FINISHED_EXIT_CODE,
  EOSA_RECORD_HAS_NO_RESULT,
  EOSA_REFUSED_EXIT_CODE,
  EOSA_VERSION_ARGUMENTS,
  EOSA_VERSION_NOT_READ,
  type EosaResultCheck,
  eosaCheckArguments,
  eosaChecksFormat,
  eosaVersionFits,
  parseEosaRefusalReason,
  parseEosaResultCheck,
  parseEosaVersion,
} from "../contracts/eosa-result-check.js"
import { LocalAliasSchema } from "../contracts/local-alias.js"
import {
  atomicWriteCanonicalJson,
  ensurePrivateProjectDirectory,
  resolveProjectArtifactPath,
} from "../project/artifacts.js"
import { printableText } from "../project/display-text.js"
import {
  type EosaHost,
  type EosaProcessResult,
  findInstalledEosa,
  runInstalledEosa,
} from "../runtime/installed-eosa.js"
import { ComparisonResultSchema } from "./local-run-classification.js"
import { exportPairedRun, PairedRunExportError } from "./paired-run-handoff.js"

/** Why there is no check. Each cause has one line in `EOSA_NOT_CHECKED_FIXES`. */
export type EosaNotCheckedCause =
  | "eosa_not_found"
  | "eosa_location_not_trusted"
  | "eosa_not_started"
  | "eosa_version_differs"
  | "eosa_format_not_supported"
  | "eosa_timed_out"
  | "eosa_ended_by_signal"
  | "eosa_output_too_large"
  | "eosa_answer_unreadable"
  | "eosa_answer_for_other_record"
  | "eosa_record_has_no_result"
  | "eosa_refused"
  | "eosa_failed"
  | "cancelled"

type Text = Readonly<{ ko: string; en: string }>

// Not `uv tool upgrade`: that keeps the version a person once fixed with `eosa==...`.
// uv does not replace an eosa of pipx, so a person who used pipx needs the other command.
const UPDATE: Text = {
  ko: "`uv tool install eosa@latest`(pipx로 설치했으면 `pipx upgrade eosa`)로 업데이트",
  en: "with `uv tool install eosa@latest`, or with `pipx upgrade eosa` if you installed it with pipx",
}

export const EOSA_NOT_CHECKED_FIXES: Readonly<Record<EosaNotCheckedCause, Text>> = {
  eosa_not_found: {
    ko: "eosa를 찾지 못했어요. `uv tool install eosa@latest`로 설치한 뒤 다시 해 주세요.",
    en: "goppi did not find eosa. Install it with `uv tool install eosa@latest`, then try again.",
  },
  eosa_location_not_trusted: {
    ko: "찾은 eosa는 프로젝트 안에 있거나 다른 사람이 바꿀 수 있는 자리에 있어서 쓰지 않았어요. 디렉터리나 파일이 누구나 쓸 수 있는 권한이면 `chmod o-w <경로>`로 권한을 줄이고, 아니면 `uv tool install eosa@latest`로 설치해 주세요.",
    en: "goppi did not use the eosa that it found, because it is in a project or in a place that other users can change. If a directory or file is world-writable, tighten permissions with `chmod o-w <path>`; otherwise install it with `uv tool install eosa@latest`.",
  },
  eosa_not_started: {
    ko: "eosa를 시작하지 못했어요. 다른 프로그램을 닫고 다시 해 보고, 그래도 안 되면 `uv tool install --force eosa@latest`로 다시 설치해 주세요.",
    en: "eosa did not start. Close other programs and try again. If it still does not start, install it again with `uv tool install --force eosa@latest`.",
  },
  eosa_version_differs: {
    ko: "goppi와 eosa의 버전이 서로 맞지 않아요. 앞의 두 숫자가 같도록 둘 다 최신으로 설치해 주세요.",
    en: "The versions of goppi and eosa do not fit together. Install the latest version of both, so that the first two numbers are the same.",
  },
  eosa_format_not_supported: {
    ko: `설치된 eosa는 이 기록의 형식을 읽지 못해요. ${UPDATE.ko}해 주세요. 그래도 안 되면 goppi도 최신으로 설치하고 기록을 다시 내보내 주세요.`,
    en: `The installed eosa cannot read the format of this record. Update it ${UPDATE.en}. If that does not help, install the latest goppi and export the record again.`,
  },
  eosa_timed_out: {
    ko: "eosa가 정해진 시간 안에 끝나지 않았어요. 다른 일이 끝난 뒤 다시 해 주세요.",
    en: "eosa did not finish in time. Try again when the computer is less busy.",
  },
  eosa_ended_by_signal: {
    ko: "eosa가 도중에 강제로 끝났어요. 메모리가 모자라지 않은지 보고 다시 해 주세요.",
    en: "The system stopped eosa before it finished. Make sure that there is enough free memory, then try again.",
  },
  eosa_output_too_large: {
    ko: `eosa의 답이 너무 커서 읽지 않았어요. ${UPDATE.ko}한 뒤 다시 해 주세요.`,
    en: `The answer of eosa was too large to read. Update eosa ${UPDATE.en}. Then try again.`,
  },
  eosa_answer_unreadable: {
    ko: "eosa의 답을 읽을 수 없어요. goppi와 eosa를 둘 다 최신으로 설치해 주세요.",
    en: "goppi cannot read the answer of eosa. Install the latest version of goppi and eosa.",
  },
  eosa_answer_for_other_record: {
    ko: "eosa의 답이 방금 넘긴 기록의 것이 아니에요. 기록을 다시 내보낸 뒤 다시 해 주세요.",
    en: "The answer of eosa is not for the record that goppi gave it. Export the record again, then try again.",
  },
  eosa_record_has_no_result: {
    ko: "이 기록은 결론이 없는 종류라서 eosa가 검사할 결과가 없어요. goppi가 직접 실행한 비교의 기록을 내보내 주세요.",
    en: "This kind of record has no result, so eosa has nothing to check. Export the record of a comparison that goppi ran itself.",
  },
  eosa_refused: {
    ko: "eosa가 이 기록을 검사하지 못했어요. 함께 나온 까닭을 확인해 주세요.",
    en: "eosa could not check this record. Read the reason that it gave.",
  },
  eosa_failed: {
    ko: "eosa가 오류로 끝났어요. `uv tool install --force eosa@latest`로 다시 설치해 주세요.",
    en: "eosa ended with an error. Install it again with `uv tool install --force eosa@latest`.",
  },
  cancelled: {
    ko: "검사를 도중에 멈췄어요. 필요하면 다시 해 주세요.",
    en: "The check was cancelled. Start it again if you need it.",
  },
}

export type EosaCheckStep = "version" | "capabilities" | "check"

/**
 * `checked` says only that eosa finished and that its answer is about this record. Whether the record
 * passed is in `answer.conclusion`, and Goppi must not show a better conclusion than that one. If the
 * record is no longer the one that Goppi wrote, the answer is `failed` and its reasons say so.
 */
export type EosaCheckOutcome =
  | Readonly<{ kind: "checked"; executable: string; answer: EosaResultCheck }>
  | Readonly<{
      kind: "not_checked"
      cause: EosaNotCheckedCause
      fix: Text
      /** The step that ended the check, or null when no eosa was started. */
      step: EosaCheckStep | null
      /** The eosa that goppi used. An old one earlier on PATH can hide a new one, so show it. */
      executable: string | null
      /** One fact for a person: the path, the version, eosa's reason, the signal or the exit code. */
      detail: string | null
    }>

export type EosaCheckRequest = Readonly<{
  host: EosaHost
  goppiVersion: string
  /** The exchange as Goppi just wrote it. `files` holds the SHA-256 of each file except `manifest.json`. */
  exchange: Readonly<{
    directory: string
    /** The `schema` of `manifest.json`. */
    format: string
    manifestSha256: string
    files: ReadonlyMap<string, string>
  }>
  /** Called when a step has been silent for a while, so that a command can say what it waits for. */
  onWait?: (wait: Readonly<{ step: EosaCheckStep; text: Text }>) => void
  /** The caller must abort this when Goppi gets SIGINT, SIGTERM or SIGHUP: see `runInstalledEosa`. */
  signal: AbortSignal
  limits?: Partial<EosaCheckLimits>
}>

export type EosaCheckLimits = Readonly<{
  startMs: number
  checkMs: number
  noticeMs: number
  outputBytes: number
}>

/**
 * The first eosa command after an installation took about 15 seconds on a Mac, and
 * eosa's reader took 44 to 51 seconds for a 74 MB record.
 */
export const EOSA_CHECK_LIMITS: EosaCheckLimits = {
  startMs: 120_000,
  checkMs: 600_000,
  noticeMs: 2_000,
  outputBytes: 8 * 1024 * 1024,
}

const WAIT_TEXT: Readonly<Record<EosaCheckStep, Text>> = {
  version: {
    ko: "eosa를 시작하고 있어요. 설치한 뒤 처음에는 Mac에서 15초 넘게 걸릴 수 있어요.",
    en: "eosa is starting. The first start after an installation can take more than 15 seconds on a Mac.",
  },
  capabilities: {
    ko: "eosa가 이 기록을 읽을 수 있는지 확인하고 있어요.",
    en: "goppi is asking eosa if it can read this record.",
  },
  check: {
    ko: "eosa가 기록을 검사하고 있어요. 큰 기록은 1분 넘게 걸릴 수 있어요.",
    en: "eosa is checking the record. A large record can take more than one minute.",
  },
}

/** Asks the installed eosa to check one exchange. It writes nothing and throws for no eosa fault. */
export async function checkWithInstalledEosa(request: EosaCheckRequest): Promise<EosaCheckOutcome> {
  // eosa does not run in Goppi's working directory, so a relative path would name another place.
  if (!isAbsolute(request.exchange.directory))
    throw new TypeError("EOSA_EXCHANGE_DIRECTORY_NOT_ABSOLUTE")
  const location = findInstalledEosa({
    ...request.host,
    untrustedDirectories: [
      ...(request.host.untrustedDirectories ?? []),
      request.exchange.directory,
    ],
  })
  if (location.kind === "not_found") return notChecked("eosa_not_found", null)
  if (location.kind === "not_trusted") {
    if (location.writablePath !== undefined) {
      const target = printableText(location.writablePath)
      return {
        kind: "not_checked",
        cause: "eosa_location_not_trusted",
        fix: {
          ko: `찾은 eosa의 경로(${target})가 누구나 쓸 수 있는 권한이어서 쓰지 않았어요. \`chmod o-w ${target}\`(예: 디렉터리는 \`chmod 755\`)로 권한을 고친 뒤 다시 해 주세요.`,
          en: `goppi did not use the eosa that it found, because ${target} is world-writable. Tighten its permissions with \`chmod o-w ${target}\` (for example \`chmod 755\` on a directory), then try again.`,
        },
        executable: null,
        step: null,
        detail: printableText(location.path),
      }
    }
    return notChecked("eosa_location_not_trusted", null, location.path)
  }
  const outcome = await checkWith(location.executable, request)
  return { ...outcome, executable: location.executable }
}

async function checkWith(executable: string, request: EosaCheckRequest): Promise<EosaCheckOutcome> {
  const { exchange, host } = request
  const limits = { ...EOSA_CHECK_LIMITS, ...request.limits }

  const run = async (step: EosaCheckStep, argv: readonly string[]): Promise<Ended> => {
    const notice = setTimeout(() => {
      try {
        request.onWait?.({ step, text: WAIT_TEXT[step] })
      } catch {
        // A notice that cannot be shown does not change the check.
      }
    }, limits.noticeMs)
    try {
      return ended(
        step,
        await runInstalledEosa({
          executable,
          argv,
          home: host.home,
          timeoutMs: step === "check" ? limits.checkMs : limits.startMs,
          outputLimitBytes: limits.outputBytes,
          signal: request.signal,
        }),
      )
    } finally {
      clearTimeout(notice)
    }
  }

  const versionRun = await run("version", EOSA_VERSION_ARGUMENTS)
  if (versionRun.kind === "not_checked") return versionRun
  if (versionRun.exitCode !== EOSA_FINISHED_EXIT_CODE) return failed("version", versionRun)
  const version = parseEosaVersion(versionRun.stdout)
  if (version === null) return notChecked("eosa_answer_unreadable", "version")
  if (!eosaVersionFits(version, request.goppiVersion))
    return notChecked(
      "eosa_version_differs",
      "version",
      `goppi ${request.goppiVersion}, eosa ${version}`,
    )

  const listRun = await run("capabilities", EOSA_CAPABILITIES_ARGUMENTS)
  if (listRun.kind === "not_checked") return listRun
  // An eosa from before this list refuses the arguments, so it is too old for the format as well.
  if (listRun.exitCode === EOSA_REFUSED_EXIT_CODE)
    return notChecked("eosa_format_not_supported", "capabilities", `eosa ${version}`)
  if (listRun.exitCode !== EOSA_FINISHED_EXIT_CODE) return failed("capabilities", listRun)
  const supported = eosaChecksFormat(listRun.stdout, exchange.format)
  if (supported === null) return notChecked("eosa_answer_unreadable", "capabilities")
  if (!supported) return notChecked("eosa_format_not_supported", "capabilities", `eosa ${version}`)

  const checkRun = await run(
    "check",
    eosaCheckArguments(exchange.directory, exchange.manifestSha256),
  )
  if (checkRun.kind === "not_checked") return checkRun
  const refusal =
    checkRun.exitCode === EOSA_REFUSED_EXIT_CODE ? parseEosaRefusalReason(checkRun.stderr) : null
  if (refusal === EOSA_VERSION_NOT_READ)
    return notChecked("eosa_format_not_supported", "check", `eosa ${version}, ${refusal}`)
  if (refusal === EOSA_RECORD_HAS_NO_RESULT)
    return notChecked("eosa_record_has_no_result", "check", refusal)
  if (refusal !== null) return notChecked("eosa_refused", "check", refusal)
  if (checkRun.exitCode !== EOSA_FINISHED_EXIT_CODE) return failed("check", checkRun)
  const answer = parseEosaResultCheck(checkRun.stdout)
  // Another version in the answer means that the installed eosa changed during the check.
  if (answer === null || answer.checker.version !== version)
    return notChecked("eosa_answer_unreadable", "check")
  if (answer.manifest.reference === "different")
    // The manifest changed after Goppi wrote it. With the same hash, the answer contradicts itself.
    return answer.manifest.sha256 === exchange.manifestSha256
      ? notChecked("eosa_answer_unreadable", "check")
      : { kind: "checked", executable, answer }
  if (!isForExchange(answer, exchange)) return notChecked("eosa_answer_for_other_record", "check")
  return { kind: "checked", executable, answer }
}

/** The answer names the same manifest and exactly the files in it, each with the hash in it. */
function isForExchange(answer: EosaResultCheck, exchange: EosaCheckRequest["exchange"]): boolean {
  const named = new Map(answer.files.map(({ path, sha256 }) => [path, sha256]))
  return (
    answer.manifest.sha256 === exchange.manifestSha256 &&
    named.size === answer.files.length &&
    named.size === exchange.files.size &&
    [...exchange.files].every(([path, sha256]) => named.get(path) === sha256)
  )
}

type NotChecked = Extract<EosaCheckOutcome, { kind: "not_checked" }>
type Ended =
  | NotChecked
  | Readonly<{ kind: "ended"; exitCode: number; stdout: string; stderr: string }>

function ended(step: EosaCheckStep, result: EosaProcessResult): Ended {
  switch (result.kind) {
    case "completed": {
      const stdout = result.stdout.exactText()
      if (stdout === null) return notChecked("eosa_answer_unreadable", step)
      const stderr = result.stderr.exactText() ?? ""
      return { kind: "ended", exitCode: result.exitCode, stdout, stderr }
    }
    case "signaled":
      return notChecked("eosa_ended_by_signal", step, result.signal)
    case "timeout":
      return notChecked("eosa_timed_out", step)
    case "output_limit":
      return notChecked("eosa_output_too_large", step)
    case "aborted":
      return notChecked("cancelled", step)
    case "spawn_error":
      return notChecked("eosa_not_started", step, result.code)
  }
}

function failed(step: EosaCheckStep, run: Extract<Ended, { kind: "ended" }>): NotChecked {
  return notChecked("eosa_failed", step, `exit code ${run.exitCode}`)
}

function notChecked(
  cause: EosaNotCheckedCause,
  step: EosaCheckStep | null,
  detail: string | null = null,
): NotChecked {
  return {
    kind: "not_checked",
    cause,
    fix: EOSA_NOT_CHECKED_FIXES[cause],
    executable: null,
    step,
    detail: detail && printableText(detail),
  }
}

export type ComparisonResultValue =
  | "better"
  | "worse"
  | "not_worse"
  | "unchanged"
  | "inconclusive"
  | "not_available"

export type GoppiComparisonSummary = Readonly<{
  version: string
  result: ComparisonResultValue
  reason: string
  stage: "held_in" | "held_out"
  notices: readonly string[]
}>

function sortedUniqueNotices(notices: readonly string[]): string[] {
  return [...new Set(notices)].sort()
}

function noticeSetsEqual(a: readonly string[], b: readonly string[]): boolean {
  const left = sortedUniqueNotices(a)
  const right = sortedUniqueNotices(b)
  return left.length === right.length && left.every((value, index) => value === right[index])
}

const COMPARISON_RESULT_SEVERITY: Readonly<Record<string, number>> = {
  worse: 0,
  not_available: 1,
  inconclusive: 2,
  unchanged: 3,
  not_worse: 4,
  better: 5,
}

/** Picks the worse of two comparison results. Unknown values rank below accepted outcomes. */
export function worseComparisonResult(
  own: ComparisonResultValue,
  other: string | null | undefined,
): ComparisonResultValue {
  if (other === null || other === undefined) return own
  const ownRank = COMPARISON_RESULT_SEVERITY[own] ?? 1
  const otherRank = COMPARISON_RESULT_SEVERITY[other] ?? 1
  if (otherRank >= ownRank) return own
  const parsed = ComparisonResultSchema.safeParse(other)
  return parsed.success ? parsed.data : "not_available"
}

export type ReconciledEosaCheck = Readonly<{
  reconciledResult: ComparisonResultValue
  gateConclusion: "human_review_required" | "rejected"
  gateReason: string | null
  qualityExitCode: 3 | 4
  goppiMatched: boolean
  mismatchFields: readonly string[]
  eosaGoppiResult: string | null
  eosaRecomputedResult: string | null
}>

/**
 * Compares goppi's own calculated comparison summary against eosa's answer and keeps the worse
 * side whenever either rejects or disagrees. Only a passed check where eosa's `goppi` block agrees
 * with goppi's own version, result, reason and stage, `recomputed.notices` matches goppi's own
 * `notices`, and `conclusion === "human_review_required"` yields `human_review_required` (exit 4).
 */
export function reconcileEosaCheck(
  own: GoppiComparisonSummary,
  outcome: EosaCheckOutcome,
): ReconciledEosaCheck {
  if (outcome.kind === "not_checked") {
    return {
      reconciledResult: own.result,
      gateConclusion: "rejected",
      gateReason: outcome.cause,
      qualityExitCode: 3,
      goppiMatched: false,
      mismatchFields: [],
      eosaGoppiResult: null,
      eosaRecomputedResult: null,
    }
  }
  const { answer } = outcome
  const mismatchFields: string[] = []
  if (answer.goppi === null) {
    if (answer.status !== "failed") mismatchFields.push("goppi")
  } else {
    if (answer.goppi.version !== own.version) mismatchFields.push("version")
    if (answer.goppi.result !== own.result) mismatchFields.push("result")
    if (answer.goppi.reason !== own.reason) mismatchFields.push("reason")
    if (answer.goppi.stage !== own.stage) mismatchFields.push("stage")
  }
  if (answer.recomputed !== null && !noticeSetsEqual(own.notices, answer.recomputed.notices)) {
    mismatchFields.push("notices")
  }
  const hasFieldMismatch = mismatchFields.length > 0
  const goppiMatched = answer.goppi !== null && !hasFieldMismatch
  let reconciledResult = worseComparisonResult(own.result, answer.goppi?.result)
  reconciledResult = worseComparisonResult(reconciledResult, answer.recomputed?.result)
  const accepted =
    goppiMatched &&
    answer.status === "passed" &&
    answer.conclusion === "human_review_required" &&
    (reconciledResult === "better" || reconciledResult === "not_worse")
  if (accepted) {
    return {
      reconciledResult,
      gateConclusion: "human_review_required",
      gateReason: null,
      qualityExitCode: 4,
      goppiMatched: true,
      mismatchFields: [],
      eosaGoppiResult: answer.goppi?.result ?? null,
      eosaRecomputedResult: answer.recomputed?.result ?? null,
    }
  }
  return {
    reconciledResult,
    gateConclusion: "rejected",
    gateReason: hasFieldMismatch
      ? "goppi_result_mismatch"
      : (answer.conclusion_reason ?? "check_failed"),
    qualityExitCode: 3,
    goppiMatched,
    mismatchFields,
    eosaGoppiResult: answer.goppi?.result ?? null,
    eosaRecomputedResult: answer.recomputed?.result ?? null,
  }
}

export type V4EosaCheckRequest = Readonly<{
  projectRoot: string
  alias: string
  own: GoppiComparisonSummary
  host: EosaHost
  signal: AbortSignal
  onWait?: EosaCheckRequest["onWait"]
  limits?: Partial<EosaCheckLimits>
}>

export type V4EosaCheckReport = Readonly<{
  outcome: EosaCheckOutcome | Readonly<{ kind: "export_failed"; code: string }>
  reconciled: ReconciledEosaCheck
  jsonPath: string | null
}>

/**
 * Exports a completed native v3 comparison run as paired exchange v4 into a fresh private
 * directory outside `projectRoot`, runs `checkWithInstalledEosa`, saves eosa's JSON answer to
 * `.goppi/eosa-checks/<alias>.json`, and removes the temporary export/salt directory only after
 * the child eosa process has terminated.
 */
export async function runV4EosaCheck(request: V4EosaCheckRequest): Promise<V4EosaCheckReport> {
  const alias = LocalAliasSchema.parse(request.alias)
  const tempBase = await realpath(tmpdir())
  const scratch = await mkdtemp(join(tempBase, "goppi-eosa-v4-"))
  await chmod(scratch, 0o700)
  const exchangeDir = join(scratch, "exchange")
  const saltDir = join(scratch, "salt")
  try {
    let exported: Awaited<ReturnType<typeof exportPairedRun>>
    try {
      exported = await exportPairedRun({
        projectRoot: request.projectRoot,
        alias,
        outputRoot: exchangeDir,
        assignmentSaltOutput: saltDir,
        exchangeFormat: "v4",
      })
    } catch (cause) {
      const code = cause instanceof PairedRunExportError ? cause.code : "PAIRED_EXPORT_FAILED"
      return {
        outcome: { kind: "export_failed", code },
        reconciled: {
          reconciledResult: request.own.result,
          gateConclusion: "rejected",
          gateReason: code,
          qualityExitCode: 3,
          goppiMatched: false,
          mismatchFields: [],
          eosaGoppiResult: null,
          eosaRecomputedResult: null,
        },
        jsonPath: null,
      }
    }
    const outerManifest = JSON.parse(
      await readFile(join(exported.output, "manifest.json"), "utf8"),
    ) as {
      schema: string
      files: readonly { path: string; sha256: string }[]
    }
    const files = new Map(
      outerManifest.files.map((entry) => [
        entry.path,
        entry.sha256.startsWith("sha256:") ? entry.sha256.slice(7) : entry.sha256,
      ]),
    )
    const manifestSha256 = exported.manifest_digest.startsWith("sha256:")
      ? exported.manifest_digest.slice(7)
      : exported.manifest_digest
    const outcome = await checkWithInstalledEosa({
      host: {
        ...request.host,
        untrustedDirectories: [...(request.host.untrustedDirectories ?? []), request.projectRoot],
      },
      goppiVersion: request.own.version,
      exchange: {
        directory: exported.output,
        format: outerManifest.schema,
        manifestSha256,
        files,
      },
      signal: request.signal,
      ...(request.onWait === undefined ? {} : { onWait: request.onWait }),
      ...(request.limits === undefined ? {} : { limits: request.limits }),
    })
    let jsonPath: string | null = null
    if (outcome.kind === "checked") {
      await ensurePrivateProjectDirectory(request.projectRoot, ".goppi/eosa-checks")
      const target = await resolveProjectArtifactPath(
        request.projectRoot,
        `.goppi/eosa-checks/${alias}.json`,
      )
      await atomicWriteCanonicalJson({ target, value: outcome.answer })
      jsonPath = target
    }
    return {
      outcome,
      reconciled: reconcileEosaCheck(request.own, outcome),
      jsonPath,
    }
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined)
  }
}
