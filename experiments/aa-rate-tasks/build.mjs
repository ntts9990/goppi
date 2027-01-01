#!/usr/bin/env node
// Builds tasks.json from the pinned source files. It checks the SHA-256 of each file. Then it
// calculates the answer of each question in the file, also of a question that is not chosen, and
// stops when a label of the source is different.
import { createHash } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseArgs } from "node:util"

import { ANSWERS } from "./answers.mjs"

const USAGE = `Usage: node experiments/aa-rate-tasks/build.mjs [--check] [--from <directory>]
  --check  compares with tasks.json and writes nothing
  --from   reads <directory>/<repository name>/<path> and does not use the network`

const BIG_BENCH_HARD = {
  repository: "suzgunmirac/BIG-Bench-Hard",
  revision: "9ee07bd481feebf959a6b59d61ea57bdcf30964d",
  license: "MIT",
}
const BIG_BENCH = {
  repository: "google/BIG-bench",
  revision: "092b196c1f8f14a54bbc62f24759d43bde46dd3b",
  license: "Apache-2.0",
}

const LETTER = "Reply with the letter of the correct option only."
const YES_OR_NO = "Reply with yes or no only."
const NUMBER = "Reply with the number only."

// `tasks` and `spare` hold the index of each question in the file, from 0, under the difficulty
// that we expect. The name of a task is `name` and that index.
const GROUPS = [
  {
    name: "tracking-three",
    family: "tracking",
    source: BIG_BENCH_HARD,
    path: "bbh/tracking_shuffled_objects_three_objects.json",
    sha256: "546cc7bf10c6a01a6a4c17ae28a4966485f21f29fd5d111f37858ec78e354f6b",
    reply: LETTER,
    tasks: { easier: [83, 132, 149], middle: [5, 10, 20] },
    spare: { middle: [80] },
  },
  {
    name: "tracking-five",
    family: "tracking",
    source: BIG_BENCH_HARD,
    path: "bbh/tracking_shuffled_objects_five_objects.json",
    sha256: "2063a46a4fb484236ed4310523606543a3e1dd4a4dc34eda65d407910ece25a5",
    reply: LETTER,
    tasks: { harder: [108, 240] },
  },
  {
    name: "ordering-five",
    family: "ordering",
    source: BIG_BENCH_HARD,
    path: "bbh/logical_deduction_five_objects.json",
    sha256: "d2df31394b903b7f0e085d42a69572a092987856eac076799017d70ef266fa8f",
    reply: LETTER,
    tasks: { easier: [77, 96], middle: [22, 168], harder: [10] },
    spare: { middle: [170] },
  },
  {
    name: "ordering-seven",
    family: "ordering",
    source: BIG_BENCH_HARD,
    path: "bbh/logical_deduction_seven_objects.json",
    sha256: "2896c7e3482eea318dd37bcc370d24ec3cc91e8374c1784287b5dbd38a529e33",
    reply: LETTER,
    tasks: { harder: [127] },
  },
  {
    name: "counting",
    family: "counting",
    source: BIG_BENCH_HARD,
    path: "bbh/object_counting.json",
    sha256: "8acef14dbbdd40d2326ef7755750b6b5fe919fef06276af1bab3f1c297f022ff",
    reply: NUMBER,
    tasks: { easier: [118, 194], middle: [56, 70], harder: [197, 232] },
    spare: { easier: [74] },
  },
  {
    name: "navigate",
    family: "navigate",
    source: BIG_BENCH_HARD,
    path: "bbh/navigate.json",
    sha256: "b7944dfd3c81da5c4815bd75b00d6fa3c64140823498e78ed496f4c3d36f7f0d",
    reply: YES_OR_NO,
    tasks: { easier: [69, 82], middle: [81], harder: [68, 240] },
  },
  {
    name: "truth-chain",
    family: "truth-chain",
    source: BIG_BENCH_HARD,
    path: "bbh/web_of_lies.json",
    sha256: "3e60323f8514a107fdb4edf35f8832a9171c5a09c0eaa47823559de905e8ab8b",
    reply: YES_OR_NO,
    tasks: { easier: [249], middle: [168, 175], harder: [7, 135] },
  },
  {
    name: "sorting",
    family: "sorting",
    source: BIG_BENCH_HARD,
    path: "bbh/word_sorting.json",
    sha256: "2a6132d2c99f00d0d2eb1113ac6b4a918bd969d863c48749210d969713db8d43",
    reply:
      "Reply with the sorted words only, on one line, with a comma and a space between the words.",
    tasks: { easier: [59], middle: [40, 214], harder: [6, 49] },
    spare: { middle: [223] },
  },
  {
    name: "multiplication",
    family: "multiplication",
    source: BIG_BENCH,
    path: "bigbench/benchmark_tasks/arithmetic/3_digit_multiplication/task.json",
    sha256: "26aa472e77c128bd63424eea1e62f8f3b3b4c9ab89468955754515d125d3a3d7",
    reply: "Reply with the number only, without commas.",
    tasks: { easier: [699], middle: [475, 612], harder: [204, 519] },
    spare: { harder: [570] },
  },
]

/** Stops the command. Exit code 1: the data is not as expected. 2: the data is not there. */
class Stop extends Error {
  constructor(exitCode, message) {
    super(message)
    this.exitCode = exitCode
  }
}

async function readSource({ source: { repository, revision }, path }, directory) {
  try {
    if (directory !== undefined)
      return await readFile(join(directory, repository.split("/")[1], path))
    const url = `https://raw.githubusercontent.com/${repository}/${revision}/${path}`
    const response = await fetch(url, { signal: AbortSignal.timeout(60_000) })
    if (!response.ok) throw new Error(`the status of ${url} is ${response.status}`)
    return Buffer.from(await response.arrayBuffer())
  } catch (cause) {
    throw new Stop(2, `${path}: cannot be read: ${cause.message}`)
  }
}

/** The label of the source in the answer form that our instruction asks for. */
function expectedForm(family, target) {
  if (family === "sorting") return target.replaceAll(" ", ", ")
  if (family === "navigate" || family === "truth-chain") return target.toLowerCase()
  return target.replace(/^\(([A-G])\)$/, "$1")
}

/** The questions of one file, each with its answer. The answer comes from the calculation. */
function checkedQuestions({ family, path, sha256 }, bytes) {
  const digest = createHash("sha256").update(bytes).digest("hex")
  if (digest !== sha256) throw new Stop(1, `${path}: the SHA-256 is ${digest}, not ${sha256}`)
  const { canary, examples } = JSON.parse(bytes.toString("utf8"))
  const questions = examples.map(({ input }) => ({ input, expected: ANSWERS[family](input) }))
  const wrong = examples.flatMap(({ target }, index) => {
    const { expected } = questions[index]
    return expectedForm(family, target) === expected
      ? []
      : [`${path}#${index}: the label is ${target}, and the calculation gives ${expected}`]
  })
  if (wrong.length > 0) throw new Stop(1, wrong.join("\n"))
  return { canary, questions }
}

function taskEntries({ name, family, source, path, reply }, questions, chosen = {}) {
  return Object.entries(chosen).flatMap(([difficulty, indexes]) =>
    indexes.map((index) => ({
      id: `${name}-${index}`,
      family,
      difficulty,
      source: `${source.repository}@${source.revision}:${path}#${index}`,
      instruction: `${questions[index].input}\n${reply}`,
      expected: questions[index].expected,
    })),
  )
}

async function build(directory) {
  const document = {
    schema: "goppi.aa_rate_tasks.v1",
    canary: "",
    sources: [BIG_BENCH_HARD, BIG_BENCH].map((source) => ({
      repository: `https://github.com/${source.repository}`,
      revision: source.revision,
      license: source.license,
      files: GROUPS.filter((group) => group.source === source).map(({ path, sha256 }) => ({
        path,
        sha256: `sha256:${sha256}`,
      })),
    })),
    tasks: [],
    spare: [],
  }
  let labels = 0
  for (const group of GROUPS) {
    const { canary, questions } = checkedQuestions(group, await readSource(group, directory))
    document.canary = canary
    document.tasks.push(...taskEntries(group, questions, group.tasks))
    document.spare.push(...taskEntries(group, questions, group.spare))
    labels += questions.length
  }
  process.stdout.write(`${labels} labels in ${GROUPS.length} files are correct\n`)
  return `${JSON.stringify(document, null, 2)}\n`
}

function readOptions() {
  try {
    return parseArgs({ options: { check: { type: "boolean" }, from: { type: "string" } } }).values
  } catch (cause) {
    throw new Stop(2, `${cause.message}\n${USAGE}`)
  }
}

try {
  const options = readOptions()
  const target = new URL("tasks.json", import.meta.url)
  const text = await build(options.from)
  if (options.check === undefined) {
    await writeFile(target, text)
    process.stdout.write("tasks.json is written\n")
  } else if (text === (await readFile(target, "utf8"))) {
    process.stdout.write("tasks.json is the file that the sources give\n")
  } else throw new Stop(1, "tasks.json is not the file that the sources give")
} catch (cause) {
  if (!(cause instanceof Stop)) throw cause
  process.stderr.write(`${cause.message}\n`)
  process.exitCode = cause.exitCode
}
