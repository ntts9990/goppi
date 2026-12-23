import { FIXED_PROGRAM_VERSION, type FixedProgramVersion } from "./fixed-program-version.js"

/*
 * The bytes of the fixed programs goppi runs around candidate code, by version: the isolated JSON
 * producer and the conformance runner, in Docker and natively. A request built again later must
 * use the bytes of the version its run started with (see fixed-program-version.ts).
 *
 * Version 3 writes CANDIDATE_CODE_START_MARKER as the first bytes of stderr after goppi has opened
 * and read the fixed conformance runner, but right before that runner's candidate code runs. A
 * later failure can then be told from a missing or unreadable runner (판-14). Versions 1 and 2
 * retain their original bytes for recorded evidence.
 */

/**
 * One synchronous write to fd 2 before the candidate's code can write there, so it is the first
 * bytes of stderr unless something ahead of the program, such as Node itself, wrote first. It comes
 * before `process.stderr` exists, which may make fd 2 non-blocking.
 */
export const CANDIDATE_CODE_START_MARKER = "goppi:candidate-code:start\n"

const MARKER_BYTES = Buffer.from(CANDIDATE_CODE_START_MARKER, "utf8")

/** Whether a program's captured stderr begins with the marker written immediately before code. */
export function candidateCodeStarted(stderr: Uint8Array): boolean {
  return (
    stderr.byteLength >= MARKER_BYTES.byteLength &&
    MARKER_BYTES.equals(stderr.subarray(0, MARKER_BYTES.byteLength))
  )
}

/** Whether stored conformance argv matches the version that reads the runner before its marker. */
export function conformanceRunnerPreflightsRunner(argv: readonly string[]): boolean {
  if (argv.length !== 3 || argv[0] !== "--input-type=module" || argv[1] !== "-e") return false
  const script = argv[2] ?? ""
  const prefix =
    'import fs from "node:fs";const instruction=fs.readFileSync(0,"utf8");fs.readFileSync(new URL('
  const markerWrite = `fs.writeSync(2, ${JSON.stringify(CANDIDATE_CODE_START_MARKER)});`
  const delimiter = `, "file:///"),"utf8");${markerWrite}const {runTask}=await import(`
  if (!script.startsWith(prefix)) return false
  const rest = script.slice(prefix.length)
  const delimiterAt = rest.indexOf(delimiter)
  if (delimiterAt < 0) return false
  const runnerLiteral = rest.slice(0, delimiterAt)
  let runner: unknown
  try {
    runner = JSON.parse(runnerLiteral)
  } catch {
    return false
  }
  if (typeof runner !== "string" || runnerLiteral !== JSON.stringify(runner)) return false
  return (
    rest.slice(delimiterAt + delimiter.length) ===
    `${runnerLiteral});process.stdout.write(String(await runTask(instruction)));`
  )
}

/**
 * The bytes a version's program writes on its own, which its request adds to the output limit so
 * that the limit still bounds what the candidate's code writes. Version 1 wrote none.
 */
export function fixedProgramOutputBytes(
  version: FixedProgramVersion = FIXED_PROGRAM_VERSION,
): number {
  switch (version) {
    case 1:
      return 0
    case 2:
    case 3:
      return Buffer.byteLength(CANDIDATE_CODE_START_MARKER, "utf8")
    default:
      return assertNever(version)
  }
}

const marker = `fs.writeSync(2, ${JSON.stringify(CANDIDATE_CODE_START_MARKER)});`

/** Fixed program for the test-free Docker runner image; the scorer runs separately. */
export function candidateOutputProgram(
  version: FixedProgramVersion = FIXED_PROGRAM_VERSION,
): string {
  // Version 2 leaves the value the candidate returned to the admission of the bytes it writes: one
  // over the cap, or none JSON can write, is the candidate's invalid output. Version 1 refused both
  // here, before the marker existed, so the failure could not be told from goppi's own; its bytes
  // are frozen, the cap included, as finished runs' receipts hash them.
  const call = (() => {
    switch (version) {
      case 1:
        return `    const module = await import("file://" + work + "/candidate.mjs");
    const exported = module[call.export_name];
    if (typeof exported !== "function") throw Error("EXPORT_NOT_FUNCTION");
    json = JSON.stringify(await exported());
    if (typeof json !== "string" || Buffer.byteLength(json, "utf8") > 65536)
      throw Error("OUTPUT_INVALID");`
      case 2:
      case 3:
        return `    ${marker}
    const module = await import("file://" + work + "/candidate.mjs");
    const exported = module[call.export_name];
    if (typeof exported !== "function") throw Error("EXPORT_NOT_FUNCTION");
    json = JSON.stringify(await exported());
    if (typeof json !== "string") json = "";`
      default:
        return assertNever(version)
    }
  })()
  return `
"use strict";
const fs = require("node:fs");
const hasKeys = (value, keys) =>
  value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).sort().join(",") === keys;

async function main() {
  const raw = fs.readFileSync(0, "utf8");
  if (Buffer.byteLength(raw, "utf8") > 1048576) throw Error("INPUT_LIMIT");
  const input = JSON.parse(raw);
  if (!hasKeys(input, "answer,call,case_id,schema") ||
      input.schema !== "goppi.candidate_output_request.v1") throw Error("INPUT_INVALID");
  const call = input.call;
  if (!hasKeys(call, "arguments,export_name,module_path,schema") ||
      call.schema !== "goppi.candidate_json_call.v1" ||
      !Array.isArray(call.arguments) || call.arguments.length !== 0 ||
      typeof call.module_path !== "string" ||
      !call.module_path.startsWith("src/") ||
      !(call.module_path.endsWith(".js") || call.module_path.endsWith(".mjs")) ||
      call.module_path.split("/").some((part) => part === "" || part === "." || part === "..") ||
      !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(call.export_name)) throw Error("CALL_INVALID");
  const answer = input.answer;
  if (!hasKeys(answer, "case_id,files,schema") ||
      answer.schema !== "goppi.companion_test_candidate_answer.v1" ||
      answer.case_id !== input.case_id ||
      !Array.isArray(answer.files) || answer.files.length !== 1) throw Error("ANSWER_INVALID");
  const file = answer.files[0];
  if (!hasKeys(file, "content,path") || file.path !== call.module_path ||
      typeof file.content !== "string") throw Error("ANSWER_INVALID");

  const work = fs.mkdtempSync("/tmp/goppi-candidate-");
  let json;
  try {
    fs.writeFileSync(work + "/candidate.mjs", file.content, { mode: 0o600 });
${call}
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  process.stdout.write(json);
}

main().catch(() => {
  process.stderr.write("CANDIDATE_EXECUTION_FAILED");
  process.exitCode = 1;
});
`.trim()
}

/**
 * The conformance runner: the harness's `tools/task-runner.mjs` answers the instruction on stdin.
 * Version 3 reads the instruction and opens that file before it writes the marker, then imports it;
 * versions 1 and 2 keep their original script bytes for existing run evidence.
 */
export function conformanceRunnerProgram(
  runnerUrl: string,
  version: FixedProgramVersion = FIXED_PROGRAM_VERSION,
): string {
  const runner = JSON.stringify(runnerUrl)
  switch (version) {
    case 1:
      return `import fs from "node:fs";import {runTask} from ${runner};const instruction=fs.readFileSync(0,"utf8");process.stdout.write(String(await runTask(instruction)));`
    case 2:
      return `import fs from "node:fs";const instruction=fs.readFileSync(0,"utf8");${marker}const {runTask}=await import(${runner});process.stdout.write(String(await runTask(instruction)));`
    case 3:
      return `import fs from "node:fs";const instruction=fs.readFileSync(0,"utf8");fs.readFileSync(new URL(${runner}, "file:///"),"utf8");${marker}const {runTask}=await import(${runner});process.stdout.write(String(await runTask(instruction)));`
    default:
      return assertNever(version)
  }
}

function assertNever(value: never): never {
  throw new TypeError(`Unknown fixed program version: ${String(value)}`)
}

/** The conformance runner's file in a harness snapshot. */
export const CONFORMANCE_RUNNER_PATH = "tools/task-runner.mjs"

/** Where the Docker runner image mounts the harness's runner. */
export const DOCKER_CONFORMANCE_RUNNER_URL = `/goppi/harness/${CONFORMANCE_RUNNER_PATH}`
