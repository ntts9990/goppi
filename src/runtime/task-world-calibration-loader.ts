import { TASK_WORLD_INJECTION_PATHS_MAX } from "../contracts/task-world-acceptance.js"

const Digest = /^sha256:[a-f0-9]{64}$/u

/** Where an isolated-judge test's exercise is mounted; never the hidden test's path. */
export const TASK_WORLD_EXERCISE_SCRIPT_TARGET = "/goppi/exercise.mjs"
/** Where the hidden test is mounted: the retired test, and an isolated-judge test's judge. */
export const TASK_WORLD_JUDGE_SCRIPT_TARGET = "/goppi/acceptance/test.mjs"
export type TaskWorldScriptTarget =
  | typeof TASK_WORLD_EXERCISE_SCRIPT_TARGET
  | typeof TASK_WORLD_JUDGE_SCRIPT_TARGET

/**
 * The retired profile's trusted, fixed Node source: it checks the mounted inputs, prints the input
 * marker and then imports the hidden test in the same process. Kept to validate and resume the
 * requests already journaled under that profile.
 */
export function taskWorldCalibrationLoaderSource(
  workspaceInventoryDigest: string,
  testSha256: string,
): string {
  if (!Digest.test(workspaceInventoryDigest) || !Digest.test(testSha256))
    throw new TypeError("CALIBRATION_LOADER_DIGEST_INVALID")
  return [
    "import {createHash} from 'node:crypto'",
    "import {lstatSync,readdirSync,readFileSync} from 'node:fs'",
    "import {join} from 'node:path'",
    `const expectedWorkspace=${JSON.stringify(workspaceInventoryDigest)}`,
    `const expectedTest=${JSON.stringify(testSha256)}`,
    ...INPUT_CHECK_LINES,
    "const observedTest=hash(readFileSync('/goppi/acceptance/test.mjs'))",
    "if(observedWorkspace!==expectedWorkspace||observedTest!==expectedTest)throw new Error('mounted_input_mismatch')",
    "process.stdout.write(JSON.stringify({schema:'goppi.task_world_calibration_input_check.v1',workspace_inventory_digest:observedWorkspace,test_sha256:observedTest,status:'matches_request'})+'\\n')",
    "await import('file:///goppi/acceptance/test.mjs')",
  ].join("\n")
}

/**
 * The exercise loader's injection: the `/work` paths it acts on and, for `slow_import`, how long
 * the first of them the exercise imports waits.
 */
export type TaskWorldLoaderInjection =
  | Readonly<{ injection: "none" }>
  | Readonly<{ injection: "exit_at_import"; paths: readonly string[] }>
  | Readonly<{ injection: "slow_import"; delayMs: number; paths: readonly string[] }>

/**
 * The isolated-judge profile's trusted, fixed Node source for one phase: it checks the mounted
 * workspace and script, writes the input marker with one `writeSync` so it is the output's first
 * line whatever the stream mode, and imports the phase's script.
 *
 * Only calibration's hostile known-wrong controls inject anything, into the first of their paths,
 * the files the known-wrong commit changed, that the exercise loads as an ES module: where a
 * candidate without the expected value would put a delay or an exit. A module URL's query and
 * fragment only name another instance of the same file, so the match ignores them. A synchronous
 * load hook on the main thread appends the bytes of one `data:` module import to that module's
 * bytes, decoding none; the delay or the exit runs in that module's own scope, so it works
 * whatever the original module shadows. `slow_import` makes the import finish `delayMs` late, and
 * skips a `require(esm)` load, where top-level await fails; `exit_at_import` exits 0 before the
 * module body runs, the way a module that exits while it is imported does. Disk bytes and the
 * inventory stay the same.
 */
export function taskWorldIsolatedLoaderSource(
  input: Readonly<{
    workspaceInventoryDigest: string
    scriptSha256: string
    scriptTarget: TaskWorldScriptTarget
  }> &
    TaskWorldLoaderInjection,
): string {
  if (!Digest.test(input.workspaceInventoryDigest) || !Digest.test(input.scriptSha256))
    throw new TypeError("CALIBRATION_LOADER_DIGEST_INVALID")
  if (
    input.scriptTarget !== TASK_WORLD_EXERCISE_SCRIPT_TARGET &&
    input.scriptTarget !== TASK_WORLD_JUDGE_SCRIPT_TARGET
  )
    throw new TypeError("CALIBRATION_LOADER_TARGET_INVALID")
  const suffix = injectionSuffix(input)
  return [
    "import {createHash} from 'node:crypto'",
    "import {lstatSync,readdirSync,readFileSync,writeSync} from 'node:fs'",
    "import {join} from 'node:path'",
    ...(suffix === null
      ? []
      : ["import {registerHooks} from 'node:module'", "import {pathToFileURL} from 'node:url'"]),
    `const expectedWorkspace=${JSON.stringify(input.workspaceInventoryDigest)}`,
    `const expectedTest=${JSON.stringify(input.scriptSha256)}`,
    ...INPUT_CHECK_LINES,
    `const observedTest=hash(readFileSync(${JSON.stringify(input.scriptTarget)}))`,
    "if(observedWorkspace!==expectedWorkspace||observedTest!==expectedTest)throw new Error('mounted_input_mismatch')",
    ...(suffix === null
      ? []
      : [
          "let injected=false",
          `const targets=new Set(${JSON.stringify(input.injection === "none" ? [] : input.paths)}.map((path)=>pathToFileURL('/work/'+path).href))`,
          `registerHooks({load(url,context,nextLoad){const loaded=nextLoad(url,context);const file=new URL(url);file.search='';file.hash='';if(injected||!targets.has(file.href)||(loaded.format!=='module'&&loaded.format!=='module-typescript'))return loaded;${input.injection === "slow_import" ? "if(!(context.conditions??[]).includes('import'))return loaded;" : ""}injected=true;return{...loaded,source:Buffer.concat([Buffer.from(loaded.source),Buffer.from(${JSON.stringify(suffix)})])}}})`,
        ]),
    "writeSync(1,JSON.stringify({schema:'goppi.task_world_calibration_input_check.v1',workspace_inventory_digest:observedWorkspace,test_sha256:observedTest,status:'matches_request'})+'\\n')",
    `await import(${JSON.stringify(`file://${input.scriptTarget}`)})`,
  ].join("\n")
}

/** The text appended to the first injected module, or null when nothing is injected. */
function injectionSuffix(input: TaskWorldLoaderInjection): string | null {
  if (input.injection === "none") return null
  if (
    input.paths.length < 1 ||
    input.paths.length > TASK_WORLD_INJECTION_PATHS_MAX ||
    input.paths.some((path) => path.length === 0 || path.startsWith("/") || path.includes("\0"))
  )
    throw new TypeError("CALIBRATION_LOADER_PATHS_INVALID")
  if (input.injection === "exit_at_import")
    return `\n;import ${JSON.stringify(dataModule("process.exit(0)"))};\n`
  if (!Number.isSafeInteger(input.delayMs) || input.delayMs < 1)
    throw new TypeError("CALIBRATION_LOADER_DELAY_INVALID")
  return `\n;await import(${JSON.stringify(dataModule(`await new Promise((resolve)=>setTimeout(resolve,${input.delayMs}))`))});\n`
}

function dataModule(source: string): string {
  return `data:text/javascript,${encodeURIComponent(source)}`
}

/** The workspace inventory both loaders compute before running anything from `/work`. */
const INPUT_CHECK_LINES = [
  "const hash=(bytes)=>'sha256:'+createHash('sha256').update(bytes).digest('hex')",
  "const framed=(parts)=>{const h=createHash('sha256');for(const part of parts){h.update(String(Buffer.byteLength(part,'utf8')));h.update(':');h.update(part)}return 'sha256:'+h.digest('hex')}",
  "const files=[];let total=0;let entries=0",
  "const walk=(dir,prefix)=>{for(const name of readdirSync(dir).sort()){entries++;if(entries>1285000)throw new Error('entry_limit');if(prefix===''&&name==='.git')continue;const path=prefix?prefix+'/'+name:name;const target=join(dir,name);const st=lstatSync(target);if(st.isSymbolicLink())throw new Error('linked_entry');if(st.isDirectory()){walk(target,path);continue}if(!st.isFile())throw new Error('special_entry');if(files.length>=5000||st.size>8388608)throw new Error('file_limit');const bytes=readFileSync(target);total+=bytes.length;if(total>67108864||bytes.length!==st.size)throw new Error('byte_limit');files.push({mode:(st.mode&0o111)?'100755':'100644',path,sha256:hash(bytes),size_bytes:bytes.length})}}",
  "walk('/work','');files.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0)",
  "const observedWorkspace=framed(['goppi:task-world-base-inventory:v1',JSON.stringify(files)])",
] as const
