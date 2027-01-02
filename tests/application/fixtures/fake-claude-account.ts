import { createHash } from "node:crypto"
import { truncate, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { ClaudeAccountRunner } from "../../../src/application/live-execution/native-claude-account.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import { inspectNativeExecutable } from "../../../src/runtime/native-material.js"

/**
 * How the fake CLI behaves on its next start, read from `claude-fake.json` in its directory, because
 * the plan binds the executable's bytes. An empty behavior is Claude Code 2.1.341 that signs in with
 * the API key it gets and answers `yes`. As the real CLI does, it prints one event for each block of
 * the answer: thinking, text and the use of the output tool.
 */
export type FakeClaudeBehavior = Readonly<{
  /** Replaces `run` in the model run with this number, from 1. */
  runs?: Readonly<Record<number, FakeClaudeBehavior["run"]>>
  /** What `--version` prints before ` (Claude Code)`. */
  version?: string
  /** Applies `run` only to a model run whose system prompt holds this text. */
  whenPrompt?: string
  /** With `whenPrompt`: applies `run` only to these model runs that have the text, from 1. */
  whenRuns?: readonly number[]
  /** Answers a synthetic arithmetic task with the correct sum, but `yes` in these model runs. */
  addsNumbers?: Readonly<{ exceptRuns: readonly number[] }>
  /** Gives the `answer` that the instruction of the case names, so that a baseline case passes. */
  repeatsAnswer?: boolean
  /** The blocks of every answer, when a run does not name others. */
  blocks?: readonly ("thinking" | "text" | "tool_use")[]
  run?: Readonly<{
    /** The blocks of the answer. The default is thinking, text and the use of the output tool. */
    blocks?: readonly ("thinking" | "text" | "tool_use")[]
    hang?: boolean
    /**
     * Writes this text on stderr and ends with 1 before the first event, but only when the process
     * has this variable. `$KEY` in the text is the key that it got.
     */
    startFailure?: Readonly<{ variable: string; text: string }>
    /** Replaces the whole stream. */
    stdout?: string
    exitCode?: number
    /** Prints the key it got, in the `result` event's text or on stderr. */
    leakKey?: "stdout" | "stderr"
    /** The model that the answer names, instead of the requested one; `null` leaves the name out. */
    model?: string | number | null
    /** Merged into the `init` event; a `null` value removes the field. */
    init?: Readonly<Record<string, unknown>>
    /** Merged into the `result` event; a `null` value removes the field, `null` alone the event. */
    result?: Readonly<Record<string, unknown>> | null
    /** Prints this many progress lines of a long thinking before the answer. */
    progressLines?: number
    /** The model refuses twice. The real CLI then answers with another model, or ends without one. */
    refused?: boolean
    /** Ends the run without an answer for the output tool, with the events and the exit code of the real CLI. */
    unanswered?: Readonly<{
      subtype:
        | "success"
        | "error_max_turns"
        | "error_max_budget_usd"
        | "error_max_structured_output_retries"
        | "max_output_tokens"
      /** A provider error in the same run, before the answer of the model. */
      afterError?: Readonly<{ kind: string; status: number }>
    }>
    /** Ends the run with a provider error in the events, and with its text on stderr, as the real CLI does. */
    providerError?: Readonly<{
      kind: string
      status: number
      text?: string
      /** Announces a retry and waits, also when Goppi turned retries off. `ends`: then it gives up. */
      retries?: boolean | "ends"
    }>
  }>
}>

/** Errors of a provider that is busy or broken for a moment. The key and the plan are correct. */
export const PASSING_PROVIDER_ERRORS = [
  { kind: "rate_limit", status: 429 },
  { kind: "server_error", status: 500 },
  { kind: "overloaded", status: 529 },
] as const

/** What Goppi keeps and says about each model name that an answer can have. */
export const OTHER_MODEL_ANSWERS = [
  {
    label: "a name with a date",
    model: "claude-sonnet-4-20250514-20260101",
    report: { answer_model: "claude-sonnet-4-20250514-20260101" },
    message:
      "Claude Code answered with another model name than the one this plan names (the answer has the name claude-sonnet-4-20250514-20260101). Goppi started no later case.",
    fix: "If claude-sonnet-4-20250514-20260101 is the model that you want, write that name in the plan: run goppi config plan profile --agent claude-account again with --model claude-sonnet-4-20250514-20260101, and use its runner in a new plan. The name does not prove which model answered.",
  },
  ...[
    { label: "a name with control characters", model: "claude-\u001b[31mMODELCANARY\u0007" },
    { label: "a name of 129 characters", model: `claude-MODELCANARY${"x".repeat(111)}` },
  ].map((unsafe) => ({
    ...unsafe,
    report: { answer_model: "redacted" },
    message:
      "Claude Code answered with another model name than the one this plan names (the answer has a name that Goppi does not show). Goppi started no later case.",
    fix: "Name the full model ID that the provider writes in its answers",
  })),
  ...[
    { label: "no name", model: null },
    { label: "a name that is not text", model: 5 },
    { label: "an empty name", model: "" },
  ].map((unnamed) => ({
    ...unnamed,
    report: {},
    message:
      "The answer of Claude Code has no model name, so Goppi cannot compare it with the model this plan names. Goppi started no later case.",
    fix: "Goppi needs the model name in each answer.",
  })),
] as const

export const FAKE_CLAUDE_BEHAVIOR_FILE = "claude-fake.json"
export const FAKE_CLAUDE_PROMPTS_FILE = "claude-prompt-observations.txt"
export const FAKE_CLAUDE_STARTED_FILE = "claude-model-started"
/** One line for each start: `version` or `run`, then the names of its environment variables. */
export const FAKE_CLAUDE_ENVIRONMENT_FILE = "claude-environment-observations.txt"
/** The variable that test plans name, and a value that no real provider issued. */
export const FAKE_CLAUDE_KEY_VARIABLE = "CLAUDE_TEST_KEY"
export const FAKE_CLAUDE_KEY = "synthetic-claude-key-canary-not-real"

export async function setFakeClaudeBehavior(
  directory: string,
  behavior: FakeClaudeBehavior,
): Promise<void> {
  await writeFile(join(directory, FAKE_CLAUDE_BEHAVIOR_FILE), JSON.stringify(behavior))
}

export async function writeFakeClaudeAccount(
  directory: string,
): Promise<Readonly<{ path: string; content_digest: string }>> {
  const path = join(directory, "claude-account-fixture")
  const body = fakeClaudeAccountExecutable(directory)
  await writeFile(path, body, { mode: 0o700 })
  return { path, content_digest: `sha256:${createHash("sha256").update(body).digest("hex")}` }
}

/** What the real CLI writes on Linux without bubblewrap. It then ends with 1 and prints no event. */
export const NO_BUBBLEWRAP_MESSAGE =
  "Claude Code could not start: bubblewrap is required for subprocess env scrubbing and isolation. Install with: sudo apt-get install -y bubblewrap, set sandbox.bwrapPath in managed settings, or set CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=0 to disable (loses subprocess isolation)."

/** The unpacked size of the largest listed package: 2.1.356 for Linux arm64. */
const REAL_CLAUDE_FILE_BYTES = 350_611_610

/**
 * The same fake CLI behind a file as large as a real one, so that a limit which only a real CLI
 * meets fails here too. The shell starts the fake CLI and never reads the empty rest of the file.
 */
export async function writeRealSizeFakeClaudeAccount(
  directory: string,
  sizeBytes: number = REAL_CLAUDE_FILE_BYTES,
): Promise<Readonly<{ path: string; content_digest: string }>> {
  const { path: cli } = await writeFakeClaudeAccount(directory)
  const path = join(directory, "claude-real-size-fixture")
  await writeFile(path, `#!/bin/sh\nexec "${cli}" "$@"\n`, { mode: 0o700 })
  await truncate(path, sizeBytes)
  const { contentDigest } = await inspectNativeExecutable(path, sizeBytes)
  return { path, content_digest: contentDigest }
}

/** Goppi starts a private copy, so the script names its directory instead of using its own path. */
function fakeClaudeAccountExecutable(directory: string): string {
  return `#!${process.execPath}
const fs=require("node:fs");const args=process.argv.slice(2);const home=${JSON.stringify(directory)};const key=process.env.ANTHROPIC_API_KEY;
fs.appendFileSync(home+"/${FAKE_CLAUDE_ENVIRONMENT_FILE}",(args[0]==="--version"?"version ":"run ")+Object.keys(process.env).sort().join(",")+"\\n");
const file=home+"/${FAKE_CLAUDE_BEHAVIOR_FILE}";const behavior=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,"utf8")):{};
const version=behavior.version??"2.1.341";
const print=(value)=>process.stdout.write(value);
if(args[0]==="--version"){print(version+" (Claude Code)\\n");process.exit(0)}
if(process.platform==="linux"&&process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB==="1"){process.stderr.write(${JSON.stringify(NO_BUBBLEWRAP_MESSAGE)}+"\\n");process.exit(1)}
const start=behavior.run?.startFailure;
if(start&&process.env[start.variable]!==undefined){process.stderr.write(start.text.replaceAll("$KEY",()=>key??"")+"\\n");process.exit(1)}
const session=args[args.indexOf("--session-id")+1];const model=args[args.indexOf("--model")+1];
const prompt=fs.readFileSync(args[args.indexOf("--system-prompt-file")+1],"utf8");
fs.appendFileSync(home+"/${FAKE_CLAUDE_PROMPTS_FILE}",prompt+"\\n");
const nth=()=>fs.readFileSync(home+"/${FAKE_CLAUDE_PROMPTS_FILE}","utf8").split(behavior.whenPrompt).length-1;
let run=behavior.whenPrompt===undefined||(prompt.includes(behavior.whenPrompt)&&(behavior.whenRuns===undefined||behavior.whenRuns.includes(nth())))?behavior.run??{}:{};
const starts=fs.readFileSync(home+"/${FAKE_CLAUDE_ENVIRONMENT_FILE}","utf8").split("\\n").filter((line)=>line.startsWith("run ")).length;
run=behavior.runs?.[starts]??run;
const merge=(event,change={})=>Object.fromEntries(Object.entries({...event,...change}).filter(([,value])=>value!==null));
const init=merge({type:"system",subtype:"init",session_id:session,claude_code_version:version,apiKeySource:key===undefined?"none":"ANTHROPIC_API_KEY",tools:["StructuredOutput"]},run.init);
const lines=(events)=>events.map((event)=>JSON.stringify(event)).join("\\n")+"\\n";
const failed=run.providerError;
const giveUp=(before)=>{print(lines([...before,
{type:"assistant",message:{model:"<synthetic>",content:[{type:"text",text:failed.text??""}]},session_id:session,error:failed.kind,api_error_status:failed.status},
{type:"result",subtype:"success",is_error:true,num_turns:1,session_id:session,api_error_status:failed.status,total_cost_usd:0,usage:{input_tokens:0,output_tokens:0,cache_read_input_tokens:0,cache_creation_input_tokens:0},result:failed.text??""}]));process.stderr.write(failed.text??"");process.exitCode=1};
if(run.leakKey==="stderr")process.stderr.write("debug: using "+key+"\\n");
if(failed&&(failed.retries||process.env.CLAUDE_CODE_MAX_RETRIES!=="0")){print(lines([init,{type:"system",subtype:"api_retry",attempt:1,max_retries:10,retry_delay_ms:600,error_status:failed.status,error:failed.kind,session_id:session}]));if(failed.retries==="ends")setTimeout(()=>giveUp([]),500);else setInterval(()=>{},1000)}
else if(failed)giveUp([init]);
else if(run.refused&&process.env.CLAUDE_CODE_NO_MODEL_FALLBACK==="1"){print(lines([init,
{type:"system",subtype:"model_refusal_no_fallback",original_model:model,session_id:session},
{type:"assistant",message:{id:"msg_refused",model:"<synthetic>",stop_reason:"refusal",content:[{type:"text",text:"API Error: the model can't help with this."}]},session_id:session},
{type:"result",subtype:"success",is_error:true,stop_reason:"refusal",num_turns:2,session_id:session,total_cost_usd:0.0125,usage:{input_tokens:11,output_tokens:7,cache_read_input_tokens:2,cache_creation_input_tokens:3},result:"API Error: the model can't help with this."}]));process.exitCode=1}
else if(run.unanswered){
const {subtype,afterError}=run.unanswered;const long=subtype==="max_output_tokens";const ended=subtype==="success";const dear=subtype==="error_max_budget_usd";
const text=(id)=>({type:"assistant",message:{id,model,content:[{type:"text",text:"The answer is yes."}]},session_id:session});
const cut={type:"assistant",error:"max_output_tokens",message:{id:"msg_cli",model:"<synthetic>",content:[{type:"text",text:"API Error: the answer is too long."}]},session_id:session};
const reminder={type:"user",message:{content:[{type:"text",text:"Use the output tool."}]},session_id:session};
print(lines([init,...(afterError?[{type:"system",subtype:"api_retry",attempt:1,max_retries:10,retry_delay_ms:600,error_status:afterError.status,error:afterError.kind,session_id:session}]:[]),
text("msg_1"),...(dear?[]:[reminder]),...(ended?[text("msg_2")]:[]),...(long?[cut]:[]),
merge({type:"result",subtype:long?"success":subtype,is_error:!ended,...(long?{api_error:subtype,api_error_status:null}:{}),num_turns:dear?1:2,session_id:session,total_cost_usd:0.0125,usage:{input_tokens:11,output_tokens:7,cache_read_input_tokens:2,cache_creation_input_tokens:3}},run.result)]));process.exitCode=ended?0:1}
else if(run.hang){fs.writeFileSync(home+"/${FAKE_CLAUDE_STARTED_FILE}","");setInterval(()=>{},1000)}
else{
const adds=behavior.addsNumbers!==undefined&&!behavior.addsNumbers.exceptRuns.includes(starts);
const sum=()=>{const task=JSON.parse(fs.readFileSync(0,"utf8"));return JSON.stringify({schema:"goppi.synthetic_arithmetic_answer.v1",case_id:task.case_id,answer:task.left+task.right})};
const output={answer:behavior.repeatsAnswer?JSON.parse(fs.readFileSync(0,"utf8")).answer:adds?sum():"yes"};const id="toolu_claude_native";
const events=[
init,
...Array.from({length:run.progressLines??0},(_,index)=>({type:"system",subtype:"thinking_tokens",estimated_tokens:index,session_id:session})),
...[{type:"thinking",thinking:"I compute the answer.",signature:"c2lnbmF0dXJl"},{type:"text",text:"Here is the answer."},{type:"tool_use",id,name:"StructuredOutput",input:output}].filter((block)=>(run.blocks??behavior.blocks??[block.type]).includes(block.type)).map((block)=>({type:"assistant",message:{id:"msg_claude_native",model:run.model===undefined?(run.refused&&process.env.CLAUDE_CODE_NO_MODEL_FALLBACK!=="1"?"claude-fallback-model":model):run.model??undefined,content:[block]}})),
{type:"user",message:{content:[{type:"tool_result",tool_use_id:id,content:"formatter accepted"}]}},
...(run.result===null?[]:[merge({type:"result",subtype:"success",is_error:false,num_turns:2,session_id:session,total_cost_usd:0.0125,usage:{input_tokens:11,output_tokens:7,cache_read_input_tokens:2,cache_creation_input_tokens:3},result:run.leakKey==="stdout"?"the key is "+key:"unused prose",structured_output:output},run.result)])
];
print(run.stdout??lines(events));
process.exitCode=run.exitCode??0;
}
`
}

/** The runner that Goppi 0.0.5 sealed for a claude.ai login. Nothing creates one any more. */
export function claudeLoginRunner(
  executable: ClaudeAccountRunner["executable"],
  configDirectory: string,
): unknown {
  const payload = {
    profile: "claude_code_2_1_341_native",
    executable,
    cli_version: "2.1.341",
    model: "claude-sonnet-4-20250514",
    config_directory: configDirectory,
    credential_binding: "installed_claude_login_v1",
    ordinary_environment_names: [],
    credential_environment_names: [],
    environment_tools: [],
  }
  return {
    ...payload,
    profile_identity_digest: calculateLengthPrefixedSha256([
      "goppi:claude-account-runner:v1",
      canonicalJson(payload),
    ]),
  }
}
