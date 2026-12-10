import { readFileSync } from "node:fs"
import { join } from "node:path"

/**
 * Assigns test files to Vitest shards by their recorded times rather than by path hash, so which
 * files share a shard no longer depends on where their hashes fall (docs/LOCAL_CI.md). Used by the
 * configured sequencer (`scripts/vitest-duration-sequencer.ts`) and by the balance check
 * (`tests/quality/vitest-shard-plan.node.mjs`), so both reckon with the same assignment.
 *
 * Imports no Vitest or product module: it computes from paths and seconds only.
 */
export const DURATIONS_PATH = "tests/vitest-file-durations.json"
export const DURATIONS_SCHEMA_V1 = "goppi.vitest_file_durations.v1"
export const DURATIONS_SCHEMA = "goppi.vitest_file_durations.v2"
/**
 * Seconds each test file costs beyond its recorded time, a worker starting and importing it, as
 * Azure runners measured it (docs/LOCAL_CI.md). The plan charges it to every file, as the balance
 * check does, so files recorded at 0 s spread over the shards instead of joining the first.
 */
export const FILE_START_SECONDS = 0.17

/**
 * The durations file under `root`: `seconds` per repository-relative test path, the `reference`
 * speed they are at, and the paths whose seconds are `estimated` rather than measured, such as
 * the parts of a split file before a run times them. Empty when the file is absent, so every file
 * then weighs the same; a present but malformed file is refused.
 */
export function readDurationsRecord(root) {
  const path = join(root, DURATIONS_PATH)
  let text
  try {
    text = readFileSync(path, "utf8")
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
      return { reference: undefined, estimated: new Set(), seconds: new Map() }
    throw cause
  }
  const value = JSON.parse(text)
  const isLegacy = value?.schema === DURATIONS_SCHEMA_V1
  const isCurrent = value?.schema === DURATIONS_SCHEMA
  if (
    value === null ||
    typeof value !== "object" ||
    (!isLegacy && !isCurrent) ||
    value.seconds === null ||
    typeof value.seconds !== "object" ||
    Array.isArray(value.seconds)
  )
    throw new Error(
      `${DURATIONS_PATH} is not a ${DURATIONS_SCHEMA_V1} or ${DURATIONS_SCHEMA} record`,
    )
  const seconds = new Map()
  for (const [file, time] of Object.entries(value.seconds)) {
    if (typeof time !== "number" || !Number.isFinite(time) || time < 0)
      throw new Error(`${DURATIONS_PATH} gives ${file} no valid time`)
    seconds.set(file, time)
  }
  if (isLegacy && Object.hasOwn(value, "estimated"))
    throw new Error(`${DURATIONS_PATH} v1 records cannot contain estimated paths`)
  const estimated = isCurrent && Object.hasOwn(value, "estimated") ? value.estimated : []
  if (
    !Array.isArray(estimated) ||
    estimated.some(
      (file, index) =>
        typeof file !== "string" ||
        !seconds.has(file) ||
        (index > 0 && estimated[index - 1] >= file),
    )
  )
    throw new Error(`${DURATIONS_PATH} estimated must list recorded paths, sorted and once each`)
  const reference = typeof value.reference === "string" ? value.reference : undefined
  return { reference, estimated: new Set(estimated), seconds }
}

/** Seconds per repository-relative test path from the durations file; see readDurationsRecord. */
export function readRecordedDurations(root) {
  return readDurationsRecord(root).seconds
}

/**
 * The record Vitest JSON reports refresh (scripts/update-vitest-durations.mjs). Each report's
 * times are divided by its runner's factor, the median over its files above 5 s with a measured
 * recorded time (not `estimated`) of measured over recorded, 1 with fewer than 3 such files; an
 * estimate would bend the factor of a shard with few files. A file several reports ran takes the
 * median of its scaled times and is no longer estimated. A recorded file no report ran keeps its
 * time while `exists` says it does, and one that no longer exists is dropped.
 * `reports`: [{ label, files: [[path, seconds], ...] }]. Returns the record and each report's factor.
 */
export function refreshedDurations(previous, reports, exists) {
  const samples = new Map()
  const factors = []
  for (const report of reports) {
    const ratios = report.files
      .filter(
        ([file, time]) =>
          time > 5 && !previous.estimated.has(file) && (previous.seconds.get(file) ?? 0) > 5,
      )
      .map(([file, time]) => time / previous.seconds.get(file))
    const factor = ratios.length < 3 ? 1 : median(ratios)
    factors.push([report.label, factor])
    for (const [file, time] of report.files)
      samples.set(file, [...(samples.get(file) ?? []), time / factor])
  }
  const seconds = new Map(
    [...previous.seconds].filter(([file]) => samples.has(file) || exists(file)),
  )
  for (const [file, scaled] of samples) seconds.set(file, median(scaled))
  const byPath = (left, right) => (left < right ? -1 : left > right ? 1 : 0)
  const estimated = [...previous.estimated]
    .filter((file) => seconds.has(file) && !samples.has(file))
    .sort(byPath)
  return {
    record: {
      schema: DURATIONS_SCHEMA,
      reference: previous.reference ?? "the runner speed of the first reports given",
      ...(estimated.length === 0 ? {} : { estimated }),
      seconds: Object.fromEntries(
        [...seconds]
          .sort(([left], [right]) => byPath(left, right))
          .map(([file, time]) => [file, Math.round(time * 10) / 10]),
      ),
    },
    factors,
  }
}

/** The middle value, or the mean of the two middle values of an even count. */
function median(values) {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

/**
 * Each file's weight: its recorded seconds, or the mean of the recorded files among `files` for a
 * file without one (1 when none is recorded), as a new test file has no time yet. The mean is summed
 * in path order: a float sum depends on its order, and Vitest lists the files to each shard job in
 * no fixed order, so the weights, and the plan, must follow from the set of files alone.
 */
export function fileWeights(files, recorded) {
  const known = files.filter((file) => recorded.has(file)).sort()
  const mean =
    known.length === 0 ? 1 : known.reduce((sum, file) => sum + recorded.get(file), 0) / known.length
  return new Map(files.map((file) => [file, recorded.get(file) ?? mean]))
}

/** Heaviest first, then by path: the order shards are filled in and a worker starts files in. */
export function heaviestFirst(files, weights) {
  return [...files].sort(
    (left, right) =>
      weights.get(right) - weights.get(left) || (left < right ? -1 : left > right ? 1 : 0),
  )
}

/**
 * Longest processing time first: each file, heaviest first, joins the shard with the least weight
 * so far, its recorded time and FILE_START_SECONDS, the lowest-numbered on a tie. Every file lands
 * in exactly one of `count` shards, and the same files, in any order, and record give every shard
 * job the same plan.
 */
export function planShards(files, recorded, count) {
  if (!Number.isInteger(count) || count < 1) throw new RangeError(`invalid shard count ${count}`)
  if (new Set(files).size !== files.length) throw new Error("a test file is listed twice")
  const weights = fileWeights(files, recorded)
  const shards = Array.from({ length: count }, () => ({ weight: 0, files: [] }))
  for (const file of heaviestFirst(files, weights)) {
    let lightest = shards[0]
    for (const shard of shards) if (shard.weight < lightest.weight) lightest = shard
    lightest.weight += weights.get(file) + FILE_START_SECONDS
    lightest.files.push(file)
  }
  return shards.map((shard) => shard.files)
}

/**
 * The seconds a shard's files keep its busiest worker when `workers` take them heaviest first, each
 * file adding `startSeconds` of worker start that file times do not include.
 */
export function shardSeconds(files, weights, workers, startSeconds) {
  const busy = Array.from({ length: workers }, () => 0)
  for (const file of heaviestFirst(files, weights)) {
    const next = busy.indexOf(Math.min(...busy))
    busy[next] += weights.get(file) + startSeconds
  }
  return Math.max(0, ...busy)
}
