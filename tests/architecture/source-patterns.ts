import type { RatchetFinding } from "./ratchet-ledger.js"

/**
 * Byte and call rules an import graph cannot express, checked on source text. An occurrence outside
 * a rule's owner is allowed only as the ratchet ledger source-pattern-allowlist.json lists it, with
 * its file's exact count: until design for an exception, or until the slice that removes it. The
 * list only shrinks: a new occurrence fails, an entry above its file's count fails until it is
 * lowered, and the registry pins its entries and occurrences, so even trading one occurrence for a
 * new entry changes a reviewed number. These checks read text, so a pattern written another way
 * passes them and is left to review; the captured-output value object refuses the implicit
 * conversions text cannot see.
 */
const OUTPUT_CAP =
  "(?:output_bytes|outputBytes|outputLimitBytes|[A-Z_]*(?:OUTPUT|STDOUT|STDERR)_(?:MAX_BYTES|LIMIT)[A-Z_]*)"
export const sourcePatternRules: Readonly<
  Record<string, Readonly<{ pattern: RegExp; owner?: string }>>
> = {
  // Text from bytes has one owner: the WHATWG UTF-8 decode in `fatal` mode, with the BOM kept.
  text_decoder: { pattern: /\bnew TextDecoder\(/g, owner: "content-addressing/exact-utf8.ts" },
  // `Buffer#toString` with UTF-8 replaces each invalid sequence with U+FFFD: lossy text.
  lossy_utf8_decoding: { pattern: /\.toString\(\s*["']utf-?8["']\s*\)/g },
  // An output cap bounds raw bytes; the UTF-8 length of text decoded from them is not their count.
  output_cap_from_text_length: {
    pattern: new RegExp(
      `Buffer\\.byteLength\\([^()]*\\)(?:\\s*\\+\\s*Buffer\\.byteLength\\([^()]*\\))*\\s*[<>]=?[^;{}]{0,160}?\\b${OUTPUT_CAP}\\b|\\b${OUTPUT_CAP}\\b\\s*[<>]=?\\s*Buffer\\.byteLength\\(`,
      "g",
    ),
  },
  // A child process `encoding` option makes Node decode its output the same lossy way.
  child_process_text_encoding: {
    pattern:
      /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync)\s*\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*?\bencoding\s*:(?!\s*["']buffer["'])/g,
  },
}

/** Each rule's occurrences by src file outside the rule's owner. */
export function sourcePatternFindings(
  sources: ReadonlyMap<string, string>,
): readonly RatchetFinding[] {
  return [...sources].flatMap(([file, text]) =>
    Object.entries(sourcePatternRules).flatMap(([rule, { pattern, owner }]) => {
      const count = file === owner ? 0 : (text.match(pattern) ?? []).length
      return count === 0 ? [] : [{ subject: file, rule, count }]
    }),
  )
}

const v4Owner = "runtime/docker-store.ts"

/**
 * The v4 judgments E3 and E4a-0 each wrote in several places now have one owner each in
 * `runtime/docker-store.ts`: whether a concluded run still needs its input check
 * (`inputCheckExpected`), which status that check records (`calibrationInputStatus`, for a first
 * run and a resumed one alike), and which stored output its receipt vouches for
 * (`readCalibrationOutput`). These checks fail on the usual way a copy is written back, and on an
 * owner or user that no longer names its function, so a match that finds nothing never passes.
 */
export function checkV4ConclusionOwners(sources: ReadonlyMap<string, string>): readonly string[] {
  const problems: string[] = []
  for (const [file, text] of sources) {
    if (file === v4Owner) continue
    // A missing input check judged against a termination reason, or a recovered run named.
    const flat = text.includes("calibrationInputCheck") ? text.replace(/\s+/gu, " ") : ""
    if (
      /calibrationInputCheck\s*[!=]==\s*null[^;{]{0,160}?termination_reason/u.test(flat) ||
      /termination_reason\s*[!=]==\s*"outcome_unknown_after_start"/u.test(flat)
    )
      problems.push(
        `${file}: decides whether a run waits for its input check; call inputCheckExpected`,
      )
    if (/\?\s*["'](?:marker_missing|input_unverified)["']/u.test(text))
      problems.push(`${file}: computes an input check's status; call calibrationInputStatus`)
    if (text.includes("25-calibration-output.json"))
      problems.push(`${file}: reads the stored v4 output record; call readCalibrationOutput`)
    // A reader of v4 output that judges the receipt's vouching itself.
    if (/readCalibrationOutput\(/u.test(text) && /\.output_available\b/u.test(text))
      problems.push(`${file}: judges output_available, which readCalibrationOutput checks`)
  }
  const owner = sources.get(v4Owner) ?? ""
  for (const name of ["inputCheckExpected", "calibrationInputStatus"])
    if (!owner.includes(`export function ${name}(`))
      problems.push(`${v4Owner}: exports no function ${name}`)
  for (const user of ["application/task-world/acceptance-run.ts", "runtime/docker-executor.ts"])
    if (!(sources.get(user) ?? "").includes("inputCheckExpected("))
      problems.push(`${user}: no longer calls inputCheckExpected`)
  // One recorder, used by the first owner and by a resumed run.
  const recorders = (sources.get("runtime/docker-executor.ts") ?? "").match(
    /calibrationInputStatus\(/gu,
  )
  if (recorders?.length !== 1)
    problems.push(
      `runtime/docker-executor.ts: calls calibrationInputStatus ${recorders?.length ?? 0} times, not once`,
    )
  return problems
}
