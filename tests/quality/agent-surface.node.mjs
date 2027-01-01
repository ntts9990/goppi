import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"

import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv"
import { register } from "tsx/esm/api"

import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"

/**
 * Static checks of the MCP agent surface (AX-0, [plan] §4.2). An agent picks Goppi tools from their
 * names, descriptions and the server instructions and decides from their results. This test builds
 * the real server in-process for both startup profiles, reads `server/discover`, the 2025-11-25
 * `initialize`, `tools/list` and labelled sample calls over the stdio transport, and checks the
 * plan's rules S1 to S10. It calls no model, provider, Docker or network.
 *
 * - hard: the surface passes the rule today, and a new tool or changed content must pass it too. The
 *   ledger holds no hard entry.
 * - ratchet: today's violations are ledger entries, per rule and subject with their items, and may
 *   only shrink. A new item fails, and so does a listed item that is gone until its entry is
 *   lowered. A rule the plan makes hard that the surface breaks today is a ratchet whose entries
 *   name the slice that fixes them (name.object).
 * - budget: the bytes a profile puts in an agent's context stay at or under its cap: the ledger
 *   entry's `max` plus the bytes of each approved growth. Fewer bytes print the headroom; more need
 *   a growth file and its reason.
 *
 * The ledger `agent-surface-ledger.json` is strictly sorted by kind, rule and subject, and each entry
 * says why it is allowed; the test never writes it. Each approved growth of a budget is its own file
 * in `agent-surface-growth/`, which names the budget, its bytes and why, so changes that grow the
 * same budget each add a file instead of editing one line. The shared ratchet owner (C0-h) takes the
 * ledger and its growth files over, and the caps and growth files leave once C0-f refuses growth
 * against the merge base.
 *
 * Sources, checked 2026-11-15:
 * - [plan] the maintainers' agent surface plan: result envelope, error registry, annotations,
 *   names, slots and sizes, and the AX-0 rule set
 * - [mcp-tools] MCP 2026-07-28 Tools, https://modelcontextprotocol.io/specification/2026-07-28/server/tools
 * - [mcp-schema] MCP 2026-07-28 schema.ts, https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/schema/2026-07-28/schema.ts
 * - [mcp-2025-11] MCP 2025-11-25 key changes (SEP-986 tool names, SEP-1303 input validation errors, SEP-1613 JSON Schema 2020-12), https://modelcontextprotocol.io/specification/2025-11-25/changelog; lifecycle (initialize), https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle
 * - [mcp-instructions] MCP blog, Server Instructions (2025-11-03), https://blog.modelcontextprotocol.io/posts/2025-11-03-using-server-instructions/
 * - [json-schema] JSON Schema 2020-12 Validation §9.4 readOnly, https://json-schema.org/draft/2020-12/json-schema-validation#section-9.4
 * - [claude-code] Claude Code MCP, https://code.claude.com/docs/en/mcp
 * - [codex] Codex MCP, https://learn.chatgpt.com/docs/extend/mcp; tool search index, https://github.com/openai/codex/blob/main/codex-rs/tools/src/tool_search.rs; schema compaction, https://github.com/openai/codex/blob/main/codex-rs/tools/src/json_schema/compaction.rs
 * - [claude-tools] Claude API Define tools, https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools; Tool search, https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool
 * - [connectors] Claude connector review criteria, https://claude.com/docs/connectors/building/review-criteria
 * - [openai-tools] OpenAI function calling, https://developers.openai.com/api/docs/guides/function-calling; plugin metadata, https://developers.openai.com/plugins/guides/optimize-metadata
 * - [clients] What reaches the model: Claude Code drops structuredContent on isError, https://github.com/anthropics/claude-code/issues/86032, and hides outputSchema, https://github.com/anthropics/claude-code/issues/90150; Cursor drops a structuredContent-only result, https://forum.cursor.com/t/mcp-tool-results-containing-only-structuredcontent-are-silently-dropped/167346; the OpenAI Agents SDK reads content by default, https://openai.github.io/openai-agents-python/mcp/
 * - [tool-design] Anthropic, Writing effective tools for agents, https://www.anthropic.com/engineering/writing-tools-for-agents
 * - [freeze] ArchUnit FreezingArchRule violation store, https://www.archunit.org/userguide/html/000_Index.html
 */
const LEDGER_PATH = fileURLToPath(new URL("./agent-surface-ledger.json", import.meta.url))
const LEDGER_SCHEMA = "goppi.agent_surface_ledger.v1"
const GROWTH_DIRECTORY = fileURLToPath(new URL("./agent-surface-growth/", import.meta.url))
const GROWTH_SCHEMA = "goppi.agent_surface_growth.v1"
// AX-2b's public design target for the read-only tool definitions ([plan] AX-2b success
// criterion 1); growth past it is approved as files, never by raising the ledger entry.
const READ_ONLY_TOOLS_LIST_TARGET = 57_000
// Existing caps are fixed pre-growth baselines. Any different cap needs an explicit reviewed
// baseline decision; additions use growth files so no budget can regain the shared-ledger-line
// behavior.
const BUDGET_BASELINES = new Map([
  ["size.model_visible_bytes\u0000execution", 9_942],
  ["size.model_visible_bytes\u0000read_only", 8_653],
  ["size.tools_list_bytes\u0000execution", 72_064],
  ["size.tools_list_bytes\u0000read_only", READ_ONLY_TOOLS_LIST_TARGET],
])
const TSCONFIG_PATH = fileURLToPath(new URL("../../tsconfig.json", import.meta.url))
const REQUEST_TIMEOUT_MS = 10_000
const CLIENT_INFO = Object.freeze({ name: "goppi-agent-surface", version: "1" })

/** What each hard rule asks, with its S number in [plan] §4.2: the surface passes it today. */
const HARD_RULES = {
  "name.mcp_grammar": "S1 1 to 128 characters of A-Z a-z 0-9 _ - .",
  "name.object": "S1 one to four object words after the verb",
  "name.unique": "S1 a name registered once per profile",
  "name.pattern": "S1 goppi_ and lower-case words joined by _, at most 48 characters",
  "name.verb": "S1 inspect, list, get, validate or evaluate as the word after goppi_",
  "description.length": "S3 a description of 120 to 1,024 characters",
  "input_schema.json_schema": "S5 a valid object schema that declares JSON Schema 2020-12",
  "input_schema.closed": "S5 additionalProperties or unevaluatedProperties false",
  "input_schema.arguments_described": "S5 a description on every argument",
  "output_schema.present": "S6 an output schema",
  "output_schema.local_refs": "S6 only self-contained local JSON Schema references",
  "output_schema.no_dialect": "S6 output schema uses the default 2020-12 dialect",
  "result.output_schema": "S6 actual structured results conform to their advertised output schema",
  "result.structured": "S6 structuredContent on every result that is not an error",
  "annotations.explicit":
    "S7 readOnlyHint, destructiveHint, idempotentHint and openWorldHint stated",
  "annotations.read_only": "S7 readOnlyHint true in the read-only profile and false outside it",
  "title.present": "S7 a title",
  "size.model_visible_per_tool":
    "S8 at most 1,500 characters of name, description and input schema",
}
/** What each ratchet asks: today's violations stay listed and may only shrink. */
const RATCHET_RULES = {
  "name.no_prefix": "S2 no name that, followed by _, starts another name",
  "description.slot_template": "S3 Purpose, Use, Not for, Effects and Returns slots in order",
  "description.not_for": "S3 a when-not-to-use clause",
  "instructions.length": "S4 at most 2,048 characters",
  "instructions.same_handshakes": "S4 the same instructions from server/discover and initialize",
  "instructions.head_what_when":
    "S4 what Goppi does and when to use it in the first 512 characters",
  "instructions.no_tool_catalog": "S4 no tool list and no copied tool description",
  "input_schema.no_read_only": "S5 no readOnly keyword in an input schema",
  "output_schema.envelope": "S6 status, verdict, limits and next_actions on the output schema root",
  "output_schema.size": "S6 an output schema of at most 8,000 characters",
  "result.next_action_registry":
    "S6 next actions whose tool some profile registers, available exactly where this profile registers it and followed by a CLI command where not (R5)",
  "result.text_mirrors_structured":
    "S9 a text block that parses to structuredContent and holds no raw Cc, Cf, Zl or Zp character",
  "result.decision_parity": "S9 every judgment field of structuredContent also in the text",
  "result.error_code_and_action": "S10 an error text that states its code and a next action",
}
/**
 * What each budget measures: bytes an agent's context takes, at most its cap, the ledger entry's
 * `max` plus the growth approved for it.
 */
const BUDGET_RULES = {
  "size.tools_list_bytes": "S8 the tool definitions a client loads",
  "size.model_visible_bytes":
    "S8 the instructions and each tool's name, description and input schema",
}
/** Rules whose findings name their items; the ledger lists those items exactly. */
const ITEMIZED = new Set([
  "annotations.explicit",
  "description.slot_template",
  "input_schema.arguments_described",
  "instructions.head_what_when",
  "instructions.no_tool_catalog",
  "output_schema.envelope",
  "result.decision_parity",
  "result.error_code_and_action",
  "result.next_action_registry",
])
const RULES = Object.freeze(
  Object.fromEntries(
    Object.entries({ hard: HARD_RULES, ratchet: RATCHET_RULES, budget: BUDGET_RULES }).flatMap(
      ([kind, rules]) =>
        Object.entries(rules).map(([rule, why]) => [
          rule,
          { kind, why, itemized: ITEMIZED.has(rule) },
        ]),
    ),
  ),
)

// [mcp-tools] A tool name should have 1 to 128 characters from A-Z a-z 0-9 _ - . and be unique in
// its server ([mcp-2025-11] SEP-986).
const MCP_TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/u
// [plan] §3.6 names a tool goppi_<verb>_<object>, the verb from five, in at most 48 characters, so a
// client prefix such as mcp__<server>__ still fits Claude Code's 128 ([claude-code]). One goppi_
// prefix groups the server's tools for tool search ([claude-tools] Tool search), and lower case
// without dots fits the Claude API name pattern ^[a-zA-Z0-9_-]{1,128}$ ([claude-tools]).
const GOPPI_TOOL_NAME = /^goppi(?:_[a-z]+)+$/u
const GOPPI_TOOL_NAME_MAX_CHARS = 48
const VERBS = new Set(["inspect", "list", "get", "validate", "evaluate"])
const OBJECT_WORDS_MAX = 4
// [claude-code] cuts a description loaded upfront at 4,096 characters and matches tool search only
// within them. S3 bounds a description at 120 and 1,024 characters ([plan] §3.6 gives 1,024): not a
// client limit but headroom under that cut.
const DESCRIPTION_MIN_CHARS = 120
const DESCRIPTION_MAX_CHARS = 1_024
// [mcp-schema] inputSchema is an object schema ({ type: "object" }) and is JSON Schema 2020-12 when
// it declares no $schema ([mcp-2025-11] SEP-1613). Project policy, stricter than MCP: the schema
// declares 2020-12 explicitly ([plan] §4.2 AX-2b keeps that declaration), so a draft-07 schema,
// which MCP accepts when declared, is refused. The SDK's own Ajv 2020-12 engine judges validity.
const JSON_SCHEMA_2020_12 = "https://json-schema.org/draft/2020-12/schema"
// [plan] §3.1 the agent result envelope: these fields sit on its root next to the subject. S6's
// per-tool budget is 8,000 characters of output schema.
const ENVELOPE_FIELDS = Object.freeze(["status", "verdict", "limits", "next_actions"])
const AGENT_RESULT_SCHEMA = "goppi.agent_result.v1"
const OUTPUT_SCHEMA_MAX_CHARS = 8_000
const HINTS = Object.freeze(["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"])
// [claude-tools] The part sent to the model is a tool definition {name, description, input_schema};
// Claude Code does not show outputSchema to the model ([clients]). [plan] §3.6: 1,500 per tool.
const MODEL_VISIBLE_PER_TOOL_MAX_CHARS = 1_500
// [claude-code] cuts server instructions at 4,096 characters, and cut them at 2,048 before
// v2.1.296; 2,048 is the plan's budget, safe in every version ([plan] §3.6).
const INSTRUCTIONS_MAX_CHARS = 2_048
// [mcp-2025-11] A 2025-11-25 client, Codex among them ([codex]), reads the instructions from the
// initialize result; a 2026-07-28 client reads them from server/discover.
const INITIALIZE_PROTOCOL_VERSION = "2025-11-25"
// Project policy heuristics, with false positives and negatives that the rule test pins (what said
// without Goppi as the subject fails; a negative when sentence and a tool order guide pass).
// [codex] Keep the first 512 characters of the instructions self-contained. [claude-code] Say what
// category of tasks the tools handle and when to search for them, near the start. Proxies: "what"
// is Goppi as the subject of a sentence ("Goppi judges ..."); "when" is a use, search, call or
// choose clause with "when" in one sentence ("Search these tools when ...").
const INSTRUCTIONS_HEAD_CHARS = 512
const SAYS_WHAT = /\bGoppi\s+\p{Ll}/u
const SAYS_WHEN = /\b(?:use|search|call|choose)\b[^.!?]*\bwhen\b/iu
// [mcp-schema] Instructions "should not duplicate information already in tool descriptions";
// [mcp-instructions] and [codex] agree. Proxies: more than three tool names, or a description
// sentence of six or more words copied verbatim.
const INSTRUCTIONS_TOOL_NAMES_MAX = 3
const COPIED_SENTENCE_MIN_WORDS = 6
// The description slot template: a purpose sentence, then sentences starting "Use", "Not for",
// "Effects:" and "Returns" in that order, other sentences allowed between them. A description says
// what the tool does, when to use it and when not, and its caveats ([claude-tools] Define tools);
// it starts with when to use it and names the disallowed cases ([openai-tools] metadata). "Use
// goppi_x ..." points to another tool, so it is not this tool's Use slot.
const SLOTS = Object.freeze([
  ["use_when", /^Use\b(?!\s+goppi_)/u],
  ["not_for", /^Not for\b/u],
  ["effects", /^Effects:/u],
  ["returns", /^Returns\b/u],
])
// The when-not-to-use clause in any wording ([openai-tools]: say when not to use each function).
const NOT_FOR = /\b(?:not for|do not use|don't use|never use)\b|\buse\b[^.]*\binstead\b/iu
// Result fields that carry a judgment, grouped as an agent result envelope groups them. A
// structured result SHOULD also return its serialized JSON as text ([mcp-tools]), and clients
// forward one part or the other ([clients]), so the text carries each field: as a text block that
// is the structured JSON, as "key": value, a string value as a token, or any other value as
// key=value. next_actions[].action is read with them.
const DECISION_KEYS = new Set([
  ...["status", "state", "code"], // call status
  ...["assessment_status", "classification", "decision", "process_status"], // verdict
  ...["readiness", "valid", "verdict"], // verdict
  "reason_codes",
  ...["human_review", "merge_authorized", "revert_authorized", "requires_user_decision"], // limits
  "next_action",
])
// [clients] Claude Code forwards only the text of an error result, so the text says what failed
// and what to do next ([plan] §3.4, Q-4): a code, as the envelope's error.code or a code=<CODE>
// token, and a next action, as a nonempty next_actions or a next_action=<action> token.
const ERROR_CODE_TOKEN = /(?<![\w-])code=[A-Za-z0-9_.-]+/u
const RAW_TEXT_CHARACTER = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u
const NEXT_ACTION_TOKEN = /(?<![\w-])next_actions?=[A-Za-z0-9_.-]+/u

/** The default read-only server and `goppi mcp --allow-execution`. */
const PROFILES = Object.freeze({ read_only: false, execution: true })
/**
 * Labelled sample calls, `[profile, tool, state, arguments]`, on an empty project; a tool may have
 * several. Each reads stored evidence only, and no execution tool is called. Every read tool needs
 * one, so the result rules reach a new tool too. The malformed and unknown arguments are input
 * errors the tools answer with their code and next action (S10).
 */
const SAMPLES = Object.freeze([
  ["read_only", "goppi_inspect_project", "empty_project", {}],
  ["read_only", "goppi_list_runs", "empty_project", {}],
  ["read_only", "goppi_list_external", "empty_project", {}],
  ["read_only", "goppi_get_external", "missing_import", { import_alias: "absent" }],
  ["read_only", "goppi_get_run", "missing_run", { run_alias: "absent-run" }],
  ["read_only", "goppi_get_run", "unknown_argument", { run_alias: "absent-run", extra: true }],
  ["read_only", "goppi_get_execution_state", "missing_run", { run_alias: "absent-run" }],
  ["read_only", "goppi_validate_plan", "missing_plan", { plan: "absent-plan" }],
  ["read_only", "goppi_list_tasks", "empty_project", {}],
  ["read_only", "goppi_get_task", "missing_task", { task_id: `task-${"0".repeat(32)}` }],
  ["read_only", "goppi_get_task", "malformed_task_id", { task_id: "task-1" }],
  ["read_only", "goppi_get_world_check", "missing_attempt", { attempt_id: "absent-attempt" }],
  ["execution", "goppi_inspect_project", "empty_project", {}],
  ["execution", "goppi_validate_plan", "missing_plan", { plan: "absent-plan" }],
])
/**
 * Labelled sample calls on a project with stored evidence (AX-0 review m7): an initialized project,
 * an unfinished resumable run, a sealed valid plan and a retained successful Docker check, built
 * from the agent surface's L1 fixture without Docker or a model. Their results carry readiness,
 * a run verdict, a plan verdict and a process status, and the evaluation the run and the plan name
 * next is a tool only the execution profile registers. A task verdict needs a task workspace and is
 * covered by the L1 test (tests/agent-surface).
 */
const STORED_SAMPLES = Object.freeze([
  ["read_only", "goppi_inspect_project", "initialized_project", {}],
  ["read_only", "goppi_list_runs", "unfinished_run", {}],
  ["read_only", "goppi_get_run", "unfinished_run", { run_alias: "future-run" }],
  ["read_only", "goppi_get_execution_state", "unfinished_run", { run_alias: "future-run" }],
  ["read_only", "goppi_validate_plan", "valid_plan", { plan: "<plan>" }],
  [
    "read_only",
    "goppi_get_world_check",
    "succeeded_attempt_missing_observation",
    { attempt_id: "probe-one" },
  ],
  ["execution", "goppi_get_run", "unfinished_run", { run_alias: "future-run" }],
  ["execution", "goppi_validate_plan", "valid_plan", { plan: "<plan>" }],
])

/**
 * Builds the real server of each profile in-process, served as `goppi mcp` serves it (its own
 * stdio wiring, AX-0 review m8), and reads it over that transport.
 */
async function readSurface() {
  register({ tsconfig: TSCONFIG_PATH })
  const [{ serveGoppiMcp }, { MCP_PROTOCOL_VERSION }, fixtures] = await Promise.all([
    import("../../src/mcp/server.ts"),
    import("../../src/mcp/protocol.ts"),
    import("../agent-surface/l1-fixtures.ts"),
  ])
  const project = mkdtempSync(join(HOST_TEMPORARY_ROOT, "goppi-agent-surface-"))
  const stored = mkdtempSync(join(HOST_TEMPORARY_ROOT, "goppi-agent-surface-stored-"))
  const plan = await fixtures.storeValidPlan(stored)
  await fixtures.storeUnfinishedRun(stored)
  await fixtures.storeWorldAttempt(stored, 0)
  /** A connection to a new server; `meta` is the 2026-07-28 request envelope, absent for 2025-11-25. */
  const connect = (profile, allowExecution, meta, root = project) => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const waiting = new Map()
    let buffered = ""
    stdout.setEncoding("utf8").on("data", (chunk) => {
      buffered += chunk
      for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
        const frame = JSON.parse(buffered.slice(0, end))
        buffered = buffered.slice(end + 1)
        waiting.get(frame.id)?.(frame)
      }
    })
    const handle = serveGoppiMcp(
      {
        projectRoot: root,
        allowExecution,
        shutdownSignal: new AbortController().signal,
        track: (operation) => operation,
      },
      stdin,
      stdout,
    )
    let lastId = 0
    const request = (method, params) =>
      new Promise((resolve, reject) => {
        lastId += 1
        const id = lastId
        const timer = setTimeout(() => {
          waiting.delete(id)
          reject(new Error(`${profile} ${method}: no response within ${REQUEST_TIMEOUT_MS} ms`))
        }, REQUEST_TIMEOUT_MS)
        waiting.set(id, (frame) => {
          clearTimeout(timer)
          waiting.delete(id)
          if (frame.error === undefined) resolve(frame.result)
          else reject(new Error(`${profile} ${method}: ${JSON.stringify(frame.error)}`))
        })
        const sent = meta === undefined ? params : { ...params, _meta: meta }
        stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params: sent })}\n`)
      })
    return { request, close: () => handle.close() }
  }
  const modernMeta = {
    "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
    "io.modelcontextprotocol/clientCapabilities": {},
    "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
  }
  try {
    const surface = {}
    for (const [profile, allowExecution] of Object.entries(PROFILES)) {
      const modern = connect(profile, allowExecution, modernMeta)
      try {
        const { instructions } = await modern.request("server/discover", {})
        const tools = []
        let cursor
        do {
          const page = await modern.request("tools/list", cursor === undefined ? {} : { cursor })
          tools.push(...page.tools)
          cursor = page.nextCursor
        } while (cursor !== undefined)
        const calls = []
        for (const [sampleProfile, name, state, args] of SAMPLES) {
          if (sampleProfile !== profile) continue
          assert.ok(
            tools.some((tool) => tool.name === name),
            `sample ${profile} ${name} ${state} names no tool of this profile`,
          )
          const result = await modern.request("tools/call", { name, arguments: args })
          calls.push({ subject: `${profile} ${name} ${state}`, result })
        }
        surface[profile] = { instructions, tools, calls }
      } finally {
        await modern.close()
      }
      const withEvidence = connect(profile, allowExecution, modernMeta, stored)
      try {
        for (const [sampleProfile, name, state, args] of STORED_SAMPLES) {
          if (sampleProfile !== profile) continue
          const filled = Object.fromEntries(
            Object.entries(args).map(([key, value]) => [key, value === "<plan>" ? plan : value]),
          )
          const result = await withEvidence.request("tools/call", { name, arguments: filled })
          surface[profile].calls.push({ subject: `${profile} ${name} ${state}`, result })
        }
      } finally {
        await withEvidence.close()
      }
      const opening = connect(profile, allowExecution)
      try {
        const initialized = await opening.request("initialize", {
          protocolVersion: INITIALIZE_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: CLIENT_INFO,
        })
        surface[profile].initializeInstructions = initialized.instructions
      } finally {
        await opening.close()
      }
    }
    return surface
  } finally {
    rmSync(project, { recursive: true, force: true })
    rmSync(stored, { recursive: true, force: true })
  }
}

/** Every finding of the surface; `tools` holds each tool once, `readTools` the read-only names. */
function surfaceFindings(surface, tools, readTools) {
  const checkSchema = jsonSchemaChecker()
  const findings = nameFindings(
    Object.fromEntries(
      Object.entries(surface).map(([profile, view]) => [profile, view.tools.map((t) => t.name)]),
    ),
  )
  for (const tool of tools.values())
    findings.push(...toolFindings(tool, readTools.has(tool.name), checkSchema))
  for (const [profile, view] of Object.entries(surface)) {
    findings.push(
      ...instructionFindings(profile, view.instructions, view.tools, view.initializeInstructions),
      ...budgetFindings(profile, view),
    )
    // A next action's tool must exist in some profile, and is available where this one has it.
    const registry = new Set(view.tools.map((tool) => tool.name))
    for (const { subject, result } of view.calls) {
      findings.push(...resultFindings(subject, result, registry, tools))
      const name = subject.split(" ")[1]
      const tool = tools.get(name)
      if (tool !== undefined && result.structuredContent !== undefined) {
        try {
          const checked = outputValidator.getValidator(tool.outputSchema)(result.structuredContent)
          if (!checked.valid)
            findings.push(finding("result.output_schema", subject, checked.errorMessage))
        } catch (error) {
          findings.push(
            finding(
              "result.output_schema",
              subject,
              error instanceof Error ? error.message : String(error),
            ),
          )
        }
      }
    }
  }
  return findings
}

function nameFindings(namesByProfile) {
  const findings = []
  for (const [profile, listed] of Object.entries(namesByProfile))
    for (const twice of new Set(listed.filter((name, index) => listed.indexOf(name) !== index)))
      findings.push(finding("name.unique", `${profile} ${twice}`, "registered twice"))
  const names = [...new Set(Object.values(namesByProfile).flat())].sort()
  for (const name of names) {
    if (!MCP_TOOL_NAME.test(name))
      findings.push(finding("name.mcp_grammar", name, `${name.length} characters`))
    if (!GOPPI_TOOL_NAME.test(name) || name.length > GOPPI_TOOL_NAME_MAX_CHARS)
      findings.push(finding("name.pattern", name, `${name.length} characters`))
    if (GOPPI_TOOL_NAME.test(name)) {
      const [, verb, ...object] = name.split("_")
      if (!VERBS.has(verb)) findings.push(finding("name.verb", name, `verb ${verb}`))
      if (object.length === 0 || object.length > OBJECT_WORDS_MAX)
        findings.push(finding("name.object", name, `${object.length} object words`))
    }
    // Tool search matches a query against names and descriptions ([claude-tools] Tool search,
    // [claude-code]), and Codex indexes a name with its underscores as spaces ([codex]). A name
    // that, followed by _, starts another shares all its words with it, so neither name tells the
    // two tools apart (goppi_evaluate, goppi_evaluate_task); goppi_get_run and goppi_get_runner
    // differ in a word.
    for (const longer of names)
      if (longer.startsWith(`${name}_`))
        findings.push(finding("name.no_prefix", `${name} < ${longer}`, "prefix"))
  }
  return findings
}

function toolFindings(tool, inReadOnlyProfile, checkSchema) {
  const { name, title, description, inputSchema: schema, outputSchema, annotations = {} } = tool
  const findings = []
  const flag = (rule, detail, items) => findings.push(finding(rule, name, detail, items))
  // [connectors] Every tool must include a title; [mcp-schema] it is the tool's display name.
  if (typeof title !== "string" || title.trim().length === 0)
    flag("title.present", `title is ${JSON.stringify(title)}`)
  const text = typeof description === "string" ? description : ""
  if (text.trim().length < DESCRIPTION_MIN_CHARS || text.length > DESCRIPTION_MAX_CHARS)
    flag("description.length", `${text.length} characters`)
  const problems = checkSchema(schema)
  if (problems.length > 0) flag("input_schema.json_schema", problems.join("; "))
  // [mcp-tools] recommends { type: "object", additionalProperties: false } for a tool without
  // arguments. Project policy, stricter than MCP: every tool's schema is closed, by
  // additionalProperties or unevaluatedProperties false, so an unknown argument is an input
  // validation error the model can correct ([mcp-2025-11] SEP-1303), not an argument ignored.
  if (schema?.additionalProperties !== false && schema?.unevaluatedProperties !== false)
    flag(
      "input_schema.closed",
      `additionalProperties is ${JSON.stringify(schema?.additionalProperties)}`,
    )
  // [claude-tools] Define tools: say what each parameter means; [codex] indexes argument
  // descriptions for tool search.
  const undescribed = Object.entries(schema?.properties ?? {})
    .filter(
      ([, property]) => typeof property?.description !== "string" || !property.description.trim(),
    )
    .map(([argument]) => argument)
  if (undescribed.length > 0)
    flag("input_schema.arguments_described", "arguments without a description", undescribed)
  // [json-schema] readOnly says a value is managed by its owner, which tells the model nothing
  // about an argument; zod's .readonly() emits it ([plan] §4.2 AX-2a deletes those calls).
  if (JSON.stringify(schema ?? null).includes('"readOnly":true'))
    flag("input_schema.no_read_only", "readOnly: true in the input schema")
  // [mcp-tools] A tool with an outputSchema MUST return conforming structuredContent; every Goppi
  // tool declares one, so a client can check its results ([plan] §3.1).
  if (!isRecord(outputSchema)) flag("output_schema.present", "no output schema")
  else {
    if (Object.hasOwn(outputSchema, "$schema"))
      flag(
        "output_schema.no_dialect",
        "output schema declares a dialect instead of using 2020-12 default",
      )
    const references = invalidLocalRefs(outputSchema)
    if (references.length > 0)
      flag(
        "output_schema.local_refs",
        `unresolved or external references: ${references.join(", ")}`,
      )
    const root = isRecord(outputSchema.properties) ? Object.keys(outputSchema.properties) : []
    const absent = ENVELOPE_FIELDS.filter((field) => !root.includes(field))
    if (absent.length > 0) flag("output_schema.envelope", "envelope fields not on the root", absent)
    const size = JSON.stringify(outputSchema).length
    if (size > OUTPUT_SCHEMA_MAX_CHARS) flag("output_schema.size", `${size} characters`)
  }
  // [mcp-schema] An unset readOnlyHint means false, an unset destructiveHint true, idempotentHint
  // false and openWorldHint true. Clients act on them: Claude Code runs read-only calls in parallel
  // ([claude-code]), the connector directory needs readOnlyHint or destructiveHint on every tool
  // and runs read-only ones without confirmation ([connectors]), and Codex's writes mode asks before
  // a tool not marked read-only ([codex]). Every tool states all four ([plan] §3.5), and the
  // read-only profile, the default server, registers only read-only tools.
  const unstated = HINTS.filter((hint) => typeof annotations[hint] !== "boolean")
  if (unstated.length > 0) flag("annotations.explicit", "hints left to their defaults", unstated)
  if (
    typeof annotations.readOnlyHint === "boolean" &&
    annotations.readOnlyHint !== inReadOnlyProfile
  )
    flag("annotations.read_only", `readOnlyHint is ${annotations.readOnlyHint}`)
  const visible = JSON.stringify(modelVisible(tool)).length
  if (visible > MODEL_VISIBLE_PER_TOOL_MAX_CHARS)
    flag("size.model_visible_per_tool", `${visible} characters`)
  const missing = missingSlots(text)
  if (missing.length > 0)
    flag("description.slot_template", "slots missing or out of order", missing)
  if (!NOT_FOR.test(text)) flag("description.not_for", "no when-not-to-use clause")
  return findings
}

function jsonSchemaChecker() {
  const validator = new AjvJsonSchemaValidator()
  const metaSchema = validator.getValidator({ $ref: JSON_SCHEMA_2020_12 })
  return (schema) => {
    if (!isRecord(schema)) return ["not an object"]
    const problems = []
    if (schema.type !== "object") problems.push(`root type is ${JSON.stringify(schema.type)}`)
    if (schema.$schema !== JSON_SCHEMA_2020_12) {
      problems.push(`$schema is ${JSON.stringify(schema.$schema)}`)
      return problems
    }
    const meta = metaSchema(schema)
    if (!meta.valid) problems.push(meta.errorMessage)
    else
      try {
        validator.getValidator(schema)
      } catch (error) {
        problems.push(`does not compile: ${error instanceof Error ? error.message : error}`)
      }
    return problems
  }
}

function missingSlots(description) {
  const list = sentences(description)
  const isSlot = (sentence) => SLOTS.some(([, marker]) => marker.test(sentence))
  const missing = list.length > 0 && !isSlot(list[0]) ? [] : ["purpose"]
  let next = missing.length === 0 ? 1 : 0
  for (const [slot, marker] of SLOTS) {
    const index = list.findIndex((sentence, position) => position >= next && marker.test(sentence))
    if (index < 0) missing.push(slot)
    else next = index + 1
  }
  return missing
}

function instructionFindings(profile, instructions, tools, initialized = instructions) {
  const text = typeof instructions === "string" ? instructions : ""
  const findings = []
  const flag = (rule, detail, items) => findings.push(finding(rule, profile, detail, items))
  if (text.length > INSTRUCTIONS_MAX_CHARS) flag("instructions.length", `${text.length} characters`)
  if (initialized !== instructions)
    flag("instructions.same_handshakes", "initialize returns other instructions")
  const head = text.slice(0, INSTRUCTIONS_HEAD_CHARS)
  const unsaid = [
    ...(SAYS_WHAT.test(head) ? [] : ["what"]),
    ...(SAYS_WHEN.test(head) ? [] : ["when"]),
  ]
  if (unsaid.length > 0)
    flag(
      "instructions.head_what_when",
      `the first ${INSTRUCTIONS_HEAD_CHARS} characters miss`,
      unsaid,
    )
  const named = tools.map((tool) => tool.name).filter((name) => containsToken(text, name))
  const copied = tools
    .flatMap((tool) => sentences(typeof tool.description === "string" ? tool.description : ""))
    .filter((sentence) => sentence.split(/\s+/u).length >= COPIED_SENTENCE_MIN_WORDS)
    .filter((sentence) => text.includes(sentence))
  const catalog = new Set([
    ...(named.length > INSTRUCTIONS_TOOL_NAMES_MAX ? named : []),
    ...copied.map((sentence) => `copies: ${sentence}`),
  ])
  if (catalog.size > 0)
    flag("instructions.no_tool_catalog", `names ${named.length} tools or copies a description`, [
      ...catalog,
    ])
  return findings
}

function resultFindings(subject, result, registry, allTools = registry) {
  const texts = (result.content ?? [])
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
  const findings = []
  if (result.isError === true) {
    const parsed = texts.map(parseJson).filter(isRecord)
    const statesCode =
      parsed.some((value) => nonEmpty(value.error?.code)) ||
      texts.some((text) => ERROR_CODE_TOKEN.test(text))
    const statesAction =
      parsed.some((value) => Array.isArray(value.next_actions) && value.next_actions.length > 0) ||
      texts.some((text) => NEXT_ACTION_TOKEN.test(text))
    const unsaid = [...(statesCode ? [] : ["code"]), ...(statesAction ? [] : ["next_action"])]
    if (unsaid.length > 0)
      findings.push(
        finding("result.error_code_and_action", subject, "the error text misses", unsaid),
      )
  }
  // [mcp-tools] Every Goppi tool declares an output schema, so every result that is not an error
  // carries structuredContent, and the result rules below cannot be skipped by leaving it out. An
  // error result may have none; its text answers to the rule above.
  const structured = result.structuredContent
  if (!isRecord(structured)) {
    if (result.isError !== true)
      findings.push(finding("result.structured", subject, "no structuredContent"))
    return findings
  }
  const text = texts.join("\n")
  const fields = decisionFields(structured)
  // [mcp-tools] A tool that returns structured content SHOULD also return the serialized JSON in a
  // text block; such a block carries every field. [plan] R2: the block writes every control,
  // formatting and line separator character as its escape, so a candidate-chosen string reaches a
  // reader that sees only the text neither as a line nor as bidi formatting.
  const mirrored = texts.some(
    (candidate) =>
      isDeepStrictEqual(parseJson(candidate), structured) && !RAW_TEXT_CHARACTER.test(candidate),
  )
  const uncarried = mirrored ? [] : fields.filter((field) => !carries(text, field))
  if (uncarried.length > 0)
    findings.push(
      finding(
        "result.decision_parity",
        subject,
        "judgment fields not in the text",
        uncarried.map((field) => field.path),
      ),
    )
  if (!mirrored) findings.push(finding("result.text_mirrors_structured", subject, "no JSON text"))
  // A next action steers the agent ([tool-design]) only when it says how to act. The envelope's
  // actions come from one registry, each with who acts and by which tool or command ([plan] §3.1
  // R5): a tool is one some profile registers, `available` says whether this profile registers it,
  // and an unavailable tool is followed at once by its CLI command. A result without the envelope
  // has only action names, which must name a tool of this profile, with or without goppi_.
  const unregistered =
    structured.schema === AGENT_RESULT_SCHEMA
      ? envelopeActionProblems(structured.next_actions, registry, allTools)
      : fields
          .filter((field) => field.action)
          .map((field) => field.value)
          .filter(
            (action) =>
              typeof action !== "string" ||
              !(registry.has(action) || registry.has(`goppi_${action}`)),
          )
          .map(String)
  if (unregistered.length > 0)
    findings.push(
      finding("result.next_action_registry", subject, "next actions naming no tool", unregistered),
    )
  return findings
}

/** The envelope's next actions that break R5, each as `action: problem`. */
function envelopeActionProblems(actions, registry, allTools) {
  const problems = []
  for (const next of Array.isArray(actions) ? actions : []) {
    const via = Array.isArray(next?.via) ? next.via : []
    for (const [index, step] of via.entries()) {
      if (step?.kind !== "mcp_tool") continue
      if (!allTools.has(step.tool)) problems.push(`${next.action}: ${step.tool} is no tool`)
      else if (step.available !== registry.has(step.tool))
        problems.push(`${next.action}: ${step.tool} available is ${step.available}`)
      if (step.available !== true && via[index + 1]?.kind !== "cli")
        problems.push(`${next.action}: ${step.tool} has no CLI command next`)
    }
    if (via.length === 0) problems.push(`${next?.action}: no way to act`)
  }
  return problems
}

/** The judgment fields of a result, each with its path, key and value; next actions are marked. */
function decisionFields(value) {
  const found = []
  const visit = (node, path) => {
    if (Array.isArray(node)) {
      for (const [index, child] of node.entries()) visit(child, `${path}[${index}]`)
      return
    }
    if (!isRecord(node)) return
    for (const [key, child] of Object.entries(node)) {
      const at = path === "" ? key : `${path}.${key}`
      if (key === "next_actions" && Array.isArray(child))
        for (const [index, item] of child.entries())
          found.push(
            isRecord(item)
              ? { path: `${at}[${index}].action`, key: "action", value: item.action, action: true }
              : { path: `${at}[${index}]`, key, value: item, action: true },
          )
      const scalars = Array.isArray(child) ? child : [child]
      if (DECISION_KEYS.has(key) && scalars.every(isScalar)) {
        if (!Array.isArray(child))
          found.push({ path: at, key, value: child, action: key === "next_action" })
        else
          for (const [index, scalar] of child.entries())
            found.push({ path: `${at}[${index}]`, key, value: scalar, action: false })
      } else visit(child, at)
    }
  }
  visit(value, "")
  return found
}

/** Whether the text carries a field: "key": value as JSON, a string value as a token, or key=value. */
function carries(text, { key, value }) {
  const json = JSON.stringify(value)
  const keyed = `${escapeRegExp(JSON.stringify(key))}\\s*:\\s*${escapeRegExp(json)}(?=\\s*[,}\\]])`
  if (new RegExp(keyed, "u").test(text)) return true
  if (typeof value === "string") return value.length > 0 && containsToken(text, value)
  return text.includes(`${key}=${json}`)
}

// Budgets cap the context a profile costs, as a frozen store caps violations ([freeze]). The tool
// definitions are the `tools` of tools/list, without the result's cache fields and server version.
// The part sent to the model is each tool's definition for the model (see
// MODEL_VISIBLE_PER_TOOL_MAX_CHARS) and the instructions, which a client also puts in the model's
// context ([claude-code], [codex]).
function budgetFindings(profile, view) {
  const instructions = typeof view.instructions === "string" ? view.instructions : ""
  const modelVisibleBytes = view.tools.reduce(
    (total, tool) => total + bytes(modelVisible(tool)),
    Buffer.byteLength(instructions, "utf8"),
  )
  return [
    ["size.tools_list_bytes", bytes(view.tools)],
    ["size.model_visible_bytes", modelVisibleBytes],
  ].map(([rule, value]) => ({
    kind: "budget",
    rule,
    subject: profile,
    value,
    detail: `${value} bytes`,
  }))
}

function finding(rule, subject, detail, items) {
  const { kind, itemized } = RULES[rule]
  const listed = itemized ? [...items].map(String).sort() : undefined
  return {
    kind,
    rule,
    subject,
    count: listed?.length ?? 1,
    ...(listed === undefined ? {} : { items: listed }),
    detail,
  }
}

/**
 * Validates the ledger: `{schema, entries}`, each entry strictly after the one before it by kind,
 * rule and subject, so sorted and unique; a ratchet or budget rule of the entry's kind, since a hard
 * rule has no entry; a nonempty subject; for a ratchet an exact positive count (1 for a rule without
 * items) and items exactly when the rule names them, sorted and as many as the count; for a budget a
 * positive `max`, its cap before the growth files add theirs; a reason.
 */
function parseLedger(value) {
  const invalid = (reason) => {
    throw Object.assign(new Error(`AGENT_SURFACE_LEDGER_INVALID: ${reason}`), {
      code: "AGENT_SURFACE_LEDGER_INVALID",
    })
  }
  if (
    !isRecord(value) ||
    value.schema !== LEDGER_SCHEMA ||
    !Array.isArray(value.entries) ||
    Object.keys(value).length !== 2
  )
    invalid(`expected { schema: "${LEDGER_SCHEMA}", entries }`)
  let previous
  for (const [index, entry] of value.entries.entries()) {
    const at = `entry ${index} ${JSON.stringify(entry)}`
    if (!isRecord(entry)) invalid(at)
    const rule = Object.hasOwn(RULES, entry.rule) ? RULES[entry.rule] : undefined
    if (rule === undefined || rule.kind !== entry.kind) invalid(`${at}: not a ${entry.kind} rule`)
    if (rule.kind === "hard") invalid(`${at}: a hard rule has no ledger entry; fix the surface`)
    const fields =
      rule.kind === "budget"
        ? ["kind", "max", "reason", "rule", "subject"]
        : ["count", "kind", "reason", "rule", "subject", ...(rule.itemized ? ["items"] : [])]
    if (Object.keys(entry).sort().join() !== fields.sort().join())
      invalid(`${at}: expected the fields ${fields.join(", ")}`)
    if (typeof entry.subject !== "string" || entry.subject.length === 0) invalid(`${at}: subject`)
    if (rule.kind === "budget" && (!Number.isSafeInteger(entry.max) || entry.max < 1))
      invalid(`${at}: max`)
    if (
      rule.kind === "ratchet" &&
      (!Number.isSafeInteger(entry.count) ||
        entry.count < 1 ||
        (!rule.itemized && entry.count !== 1))
    )
      invalid(`${at}: count`)
    if (
      rule.itemized &&
      (!Array.isArray(entry.items) ||
        entry.items.length !== entry.count ||
        entry.items.some((item) => typeof item !== "string" || item.length === 0) ||
        entry.items.some((item, position) => position > 0 && entry.items[position - 1] > item))
    )
      invalid(`${at}: items must be ${entry.count} sorted nonempty strings`)
    if (typeof entry.reason !== "string" || entry.reason.trim().length === 0)
      invalid(`${at}: reason`)
    const key = sortKey(entry)
    if (previous !== undefined && previous >= key)
      invalid(`${at}: not strictly after ${previous.replaceAll("\u0000", " ")}`)
    previous = key
  }
  return value.entries
}

const GROWTH_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*\.json$/u

function growthInvalid(name, reason) {
  throw Object.assign(new Error(`AGENT_SURFACE_GROWTH_INVALID: ${name}: ${reason}`), {
    code: "AGENT_SURFACE_GROWTH_INVALID",
  })
}

/**
 * Validates one growth file `<slug>.json`: `{schema, rule, subject, bytes, reason}`, a budget rule,
 * a nonempty subject, a positive whole number of bytes and a reason. `bytes` is how far the change
 * took its budget past the cap in force before it, the growth it needs approved. Each approved
 * growth is its own file, so changes that grow the same budget each add a file and never edit the
 * same line.
 */
function parseGrowth(name, value) {
  const invalid = (reason) => growthInvalid(name, reason)
  if (!GROWTH_NAME.test(name)) invalid("expected a name like some-growth.json")
  const fields = ["bytes", "reason", "rule", "schema", "subject"]
  if (!isRecord(value) || Object.keys(value).sort().join() !== fields.join())
    invalid(`expected the fields ${fields.join(", ")}`)
  if (value.schema !== GROWTH_SCHEMA) invalid(`expected the schema ${GROWTH_SCHEMA}`)
  if (!Object.hasOwn(BUDGET_RULES, value.rule))
    invalid(`${JSON.stringify(value.rule)} is no budget rule`)
  if (typeof value.subject !== "string" || value.subject.length === 0) invalid("subject")
  if (!Number.isSafeInteger(value.bytes) || value.bytes < 1) invalid("bytes")
  if (typeof value.reason !== "string" || value.reason.trim().length === 0) invalid("reason")
  return { file: name, ...value }
}

/**
 * Every growth file in `directory`, by name, past hidden files such as .DS_Store; none when the
 * directory is gone. A name, a directory or text that is no growth file is refused by its name,
 * and so is a file that repeats another's reason, a growth approved twice that would count twice.
 */
function readGrowth(directory) {
  let entries
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch (error) {
    if (error?.code === "ENOENT") return []
    throw error
  }
  const growth = entries
    .filter((entry) => !entry.name.startsWith("."))
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    .map((entry) => {
      if (!GROWTH_NAME.test(entry.name))
        growthInvalid(entry.name, "expected a name like some-growth.json")
      if (!entry.isFile()) growthInvalid(entry.name, "expected a file")
      const text = readFileSync(join(directory, entry.name), "utf8")
      let value
      try {
        value = JSON.parse(text)
      } catch (error) {
        growthInvalid(entry.name, `not JSON: ${error.message}`)
      }
      return parseGrowth(entry.name, value)
    })
  // One change may grow two budgets for one reason; for one budget it is one growth.
  const reasons = new Map()
  for (const file of growth) {
    const key = [file.rule, file.subject, file.reason].join("\u0000")
    const earlier = reasons.get(key)
    if (earlier !== undefined)
      growthInvalid(file.file, `repeats the reason of ${earlier} for the same budget`)
    reasons.set(key, file.file)
  }
  return growth
}

/**
 * The `problems` that separate the ledger from the observed debt, empty when they agree, and the
 * budgets' headroom as `notes`. A problem names its rule, subject and items, never a digest. A
 * budget's cap is its entry's `max` plus the bytes of each growth file for its rule and subject.
 */
function compareLedger(entries, findings, growth = []) {
  const observed = new Map()
  for (const found of findings) {
    assert.ok(!observed.has(sortKey(found)), `two findings for ${label(found)}`)
    observed.set(sortKey(found), found)
  }
  const problems = []
  const notes = []
  const rule = (found) => `Rule: ${RULES[found.rule].why}.`
  const shown = (found) => (found.items === undefined ? "" : ` ${JSON.stringify(found.items)}`)
  for (const entry of entries) {
    const found = observed.get(sortKey(entry))
    observed.delete(sortKey(entry))
    if (found === undefined) {
      problems.push(`${label(entry)}: nothing left to cover; delete this ledger entry.`)
    } else if (entry.kind === "budget") {
      const grown = growth.filter((file) => sortKey({ ...file, kind: "budget" }) === sortKey(entry))
      const added = grown.reduce((total, file) => total + file.bytes, 0)
      const cap = entry.max + added
      const parts =
        grown.length === 0
          ? ""
          : ` (${entry.max} and ${added} grown in ${grown.map((file) => file.file).join(", ")})`
      if (found.value > cap)
        problems.push(
          `${label(entry)}: ${found.value} bytes, ${found.value - cap} over the cap of ${cap}${parts}. Shrink the surface, or add a file to tests/quality/agent-surface-growth/ in a reviewed change that says why.`,
        )
      // A grown budget prints its cap even with nothing to spare: no file states the sum.
      else if (found.value < cap || grown.length > 0)
        notes.push(
          `${label(entry)}: ${found.value} of ${cap} bytes${parts}, ${cap - found.value} to spare.`,
        )
    } else {
      const added = difference(found.items ?? [], entry.items ?? [])
      const fixed = difference(entry.items ?? [], found.items ?? [])
      if (added.length > 0 || found.count > entry.count)
        problems.push(
          `${label(entry)}: new violations ${JSON.stringify(added)}. ${rule(found)} The ledger only shrinks; fix them.`,
        )
      else if (fixed.length > 0 || found.count < entry.count)
        problems.push(
          `${label(entry)}: fixed ${JSON.stringify(fixed)}; lower the entry to count ${found.count}${found.items === undefined ? "" : ` with items${shown(found)}`}.`,
        )
    }
  }
  for (const found of observed.values())
    problems.push(
      found.kind === "budget"
        ? `${label(found)}: no budget entry; add one at ${found.value}.`
        : `${label(found)}: ${found.detail}${shown(found)}. ${rule(found)} ${found.kind === "hard" ? "New tools and changed content must pass it." : "The ledger only shrinks; fix the surface instead of adding an entry."}`,
    )
  const capped = new Set(entries.filter((entry) => entry.kind === "budget").map(sortKey))
  for (const file of growth)
    if (!capped.has(sortKey({ ...file, kind: "budget" })))
      problems.push(
        `${file.file} grows ${label({ ...file, kind: "budget" })}, which the ledger does not cap. Name the rule and subject of a capped budget, or delete the file.`,
      )
  return { problems, notes }
}

function difference(left, right) {
  const remaining = [...right]
  return left.filter((item) => {
    const index = remaining.indexOf(item)
    if (index >= 0) remaining.splice(index, 1)
    return index < 0
  })
}

const sortKey = ({ kind, rule, subject }) => [kind, rule, subject].join("\u0000")

/**
 * The ledger holds the fixed original cap for every budget; approved increases are additive and
 * belong in growth files. Changing a baseline itself is a separately reviewed policy decision.
 */
function assertBudgetBaselines(entries) {
  const budgets = entries.filter((entry) => entry.kind === "budget")
  const keys = budgets.map(({ rule, subject }) => [rule, subject].join("\u0000"))
  assert.deepEqual(
    keys,
    [...BUDGET_BASELINES.keys()],
    "The capped budgets and baseline list differ.",
  )
  for (const entry of budgets) {
    const key = [entry.rule, entry.subject].join("\u0000")
    const baseline = BUDGET_BASELINES.get(key)
    assert.equal(
      entry.max,
      baseline,
      `Keep ${entry.rule} [${entry.subject}] at its ${baseline}-byte baseline; approve growth in tests/quality/agent-surface-growth/.`,
    )
  }
  assert.equal(
    budgets.find((entry) => entry.rule === "size.tools_list_bytes" && entry.subject === "read_only")
      ?.max,
    READ_ONLY_TOOLS_LIST_TARGET,
    "Keep the read-only tools/list entry at its 57,000-byte design target and approve growth past it as a file in tests/quality/agent-surface-growth/.",
  )
}
const label = ({ kind, rule, subject }) => `${kind} ${rule} [${subject}]`
const sentences = (text) => text.split(/(?<=[.!?])\s+/u).filter((sentence) => sentence.length > 0)
const modelVisible = ({ name, description, inputSchema }) => ({
  name,
  description,
  input_schema: inputSchema,
})
const bytes = (value) => Buffer.byteLength(JSON.stringify(value), "utf8")
const outputValidator = new AjvJsonSchemaValidator()
function invalidLocalRefs(schema) {
  const invalid = []
  const visit = (value) => {
    if (Array.isArray(value)) return value.forEach(visit)
    if (!isRecord(value)) return
    for (const [key, child] of Object.entries(value)) {
      if (key === "$ref") {
        if (typeof child !== "string" || !child.startsWith("#/$defs/")) {
          invalid.push(String(child))
          continue
        }
        const resolved = child
          .slice(2)
          .split("/")
          .reduce(
            (at, part) =>
              isRecord(at) ? at[part.replaceAll("~1", "/").replaceAll("~0", "~")] : undefined,
            schema,
          )
        if (resolved === undefined) invalid.push(child)
      } else visit(child)
    }
  }
  visit(schema)
  return invalid
}
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value)
const isScalar = (value) => value === null || ["boolean", "number", "string"].includes(typeof value)
const nonEmpty = (value) => typeof value === "string" && value.length > 0
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
const containsToken = (text, token) =>
  new RegExp(`(?<![\\w-])${escapeRegExp(token)}(?![\\w-])`, "u").test(text)

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

test("the MCP agent surface keeps its hard rules, ratchets and budgets", {
  timeout: 60_000,
}, async (t) => {
  const surface = await readSurface()
  // A tool reads the same in every profile that registers it, so each tool is checked once.
  const tools = new Map()
  for (const view of Object.values(surface))
    for (const tool of view.tools) {
      if (tools.has(tool.name))
        assert.deepEqual(tool, tools.get(tool.name), `${tool.name} differs by profile`)
      tools.set(tool.name, tool)
    }
  const readTools = new Set(surface.read_only.tools.map((tool) => tool.name))
  const sampled = new Set(
    SAMPLES.filter(([profile]) => profile === "read_only").map(([, name]) => name),
  )
  assert.deepEqual(
    [...readTools].filter((name) => !sampled.has(name)),
    [],
    "every read tool needs a sample call in SAMPLES",
  )
  const ledger = parseLedger(JSON.parse(readFileSync(LEDGER_PATH, "utf8")))
  assertBudgetBaselines(ledger)
  const { problems, notes } = compareLedger(
    ledger,
    surfaceFindings(surface, tools, readTools),
    readGrowth(GROWTH_DIRECTORY),
  )
  for (const note of notes) t.diagnostic(note)
  assert.deepEqual(problems, [])
})

test("each rule passes its positive case and flags its negative case", () => {
  const checkSchema = jsonSchemaChecker()
  const schema = {
    $schema: JSON_SCHEMA_2020_12,
    type: "object",
    properties: { thing_id: { type: "string", description: "Thing ID from goppi_list_things." } },
    required: ["thing_id"],
    additionalProperties: false,
  }
  const envelope = {
    type: "object",
    properties: Object.fromEntries(ENVELOPE_FIELDS.map((field) => [field, {}])),
  }
  const read = {
    name: "goppi_get_thing",
    title: "Get a thing",
    description:
      "Get one stored thing and its verdict. Use when the user names a thing ID. Not for listing things; use goppi_list_things. Effects: read-only. Returns the verdict and the next actions.",
    inputSchema: schema,
    outputSchema: envelope,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  }
  const runHints = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  }
  const tool = (change, inReadOnlyProfile = true) =>
    toolFindings({ ...read, ...change }, inReadOnlyProfile, checkSchema)
  const withSchema = (change) => tool({ inputSchema: { ...schema, ...change } })
  const { additionalProperties: _open, ...unclosed } = schema
  // A tool whose name, description and input schema take exactly `size` characters for the model.
  const visible = (size) => {
    const padded = (description) => ({
      ...schema,
      properties: { thing_id: { type: "string", description } },
    })
    const base = JSON.stringify(modelVisible({ ...read, inputSchema: padded("") })).length
    return tool({ inputSchema: padded("x".repeat(size - base)) })
  }
  // An output schema of exactly `size` characters.
  const output = (size) => {
    const base = JSON.stringify({ ...envelope, description: "" }).length
    return tool({ outputSchema: { ...envelope, description: "x".repeat(size - base) } })
  }
  const short =
    "Get a thing. Use when named. Not for lists; use goppi_list_things. Effects: read-only. Returns it."
  const notFor = "Not for listing things; use goppi_list_things."
  const instructions =
    "Goppi judges AI agent changes against sealed evaluation criteria. Search these tools when the user asks whether an agent change passed; start with goppi_get_thing when setup is unknown."
  const instruct = (text, listed = [read], initialized = text) =>
    instructionFindings("read_only", text, listed, initialized)
  const structured = {
    status: "success",
    merge_authorized: false,
    data: {
      reason_codes: ["run_not_found"],
      next_actions: [{ action: "list_things", arguments: {} }],
    },
  }
  const registry = new Set(["goppi_get_thing", "goppi_list_things"])
  const respond = (text, value = structured, profileTools = registry) =>
    resultFindings(
      "read_only goppi_get_thing missing_thing",
      { content: [{ type: "text", text }], structuredContent: value },
      profileTools,
    )
  const fail = (text) =>
    resultFindings(
      "read_only goppi_get_thing malformed_thing_id",
      { content: [{ type: "text", text }], isError: true },
      registry,
    )
  const evaluateNext = { status: "success", data: { next_actions: [{ action: "evaluate_plan" }] } }
  const cli = { kind: "cli", argv: ["goppi", "cycle", "--plan", "p", "--run", "r"] }
  const allTools = new Set([...registry, "goppi_evaluate_plan"])
  // An envelope whose one next action names `tool`, with `available`, then `after` if given.
  const envelopeAction = (
    available,
    after,
    profileTools = registry,
    tool = "goppi_evaluate_plan",
  ) => {
    const value = {
      schema: AGENT_RESULT_SCHEMA,
      status: "complete",
      next_actions: [
        {
          action: "evaluate",
          via: [{ kind: "mcp_tool", tool, arguments: {}, available }, ...(after ? [after] : [])],
        },
      ],
    }
    return resultFindings(
      "read_only goppi_get_thing envelope",
      { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value },
      profileTools,
      allTools,
    )
  }
  const quoted = { status: 'say "no"', merge_authorized: false }
  const separated = { status: "line\u2028break", merge_authorized: false }
  const cases = [
    ["a read tool in the slot template", tool({}), []],
    ["an execution tool stating every hint", tool({ annotations: runHints }, false), []],
    [
      "a name with a space",
      nameFindings({ p: ["goppi get"] }),
      ["name.mcp_grammar", "name.pattern"],
    ],
    ["a dotted name", nameFindings({ p: ["goppi.get_thing"] }), ["name.pattern"]],
    ["a name without the prefix", nameFindings({ p: ["get_thing"] }), ["name.pattern"]],
    ["a name with a digit", nameFindings({ p: ["goppi_get_thing2"] }), ["name.pattern"]],
    ["a 48-character name", nameFindings({ p: [`goppi_get_${"a".repeat(38)}`] }), []],
    ["a 49-character name", nameFindings({ p: [`goppi_get_${"a".repeat(39)}`] }), ["name.pattern"]],
    ["a verb outside the five", nameFindings({ p: ["goppi_fetch_thing"] }), ["name.verb"]],
    ["a verb without an object", nameFindings({ p: ["goppi_get"] }), ["name.object"]],
    ["five object words", nameFindings({ p: ["goppi_get_a_b_c_d_e"] }), ["name.object"]],
    [
      "a name registered twice",
      nameFindings({ p: ["goppi_get_thing", "goppi_get_thing"] }),
      ["name.unique"],
    ],
    [
      "a name that, followed by _, starts one in another profile",
      nameFindings({ p: ["goppi_get_thing"], q: ["goppi_get_thing_result"] }),
      ["name.no_prefix"],
    ],
    [
      "a name that starts another without the _ boundary",
      nameFindings({ p: ["goppi_get_run", "goppi_get_runner"] }),
      [],
    ],
    ["a tool without a title", tool({ title: undefined }), ["title.present"]],
    ["a 120-character description", tool({ description: short.padEnd(120, "x") }), []],
    [
      "a 119-character description",
      tool({ description: short.padEnd(119, "x") }),
      ["description.length"],
    ],
    [
      "a 1,024-character description",
      tool({ description: read.description.padEnd(1_024, " x") }),
      [],
    ],
    [
      "a 1,025-character description",
      tool({ description: read.description.padEnd(1_025, " x") }),
      ["description.length"],
    ],
    [
      "an unknown argument type",
      withSchema({ properties: { thing_id: { type: "strin", description: "x" } } }),
      ["input_schema.json_schema"],
    ],
    ["an array input root", withSchema({ type: "array" }), ["input_schema.json_schema"]],
    [
      "a draft-07 input schema",
      withSchema({ $schema: "http://json-schema.org/draft-07/schema#" }),
      ["input_schema.json_schema"],
    ],
    [
      "an input schema without $schema",
      withSchema({ $schema: undefined }),
      ["input_schema.json_schema"],
    ],
    ["an open input schema", withSchema({ additionalProperties: true }), ["input_schema.closed"]],
    [
      "an input schema closed by unevaluatedProperties",
      tool({ inputSchema: { ...unclosed, unevaluatedProperties: false } }),
      [],
    ],
    [
      "an argument without a description",
      withSchema({ properties: { thing_id: { type: "string" } } }),
      ["input_schema.arguments_described"],
    ],
    ["a readOnly input schema", withSchema({ readOnly: true }), ["input_schema.no_read_only"]],
    [
      "a tool without an output schema",
      tool({ outputSchema: undefined }),
      ["output_schema.present"],
    ],
    [
      "an output schema without the envelope",
      tool({ outputSchema: { type: "object", properties: { status: {} } } }),
      ["output_schema.envelope"],
    ],
    [
      "a union output schema",
      tool({ outputSchema: { type: "object", anyOf: [envelope] } }),
      ["output_schema.envelope"],
    ],
    [
      "an output schema declaring its dialect",
      tool({ outputSchema: { ...envelope, $schema: JSON_SCHEMA_2020_12 } }),
      ["output_schema.no_dialect"],
    ],
    [
      "an output schema with an external reference",
      tool({
        outputSchema: {
          ...envelope,
          properties: {
            ...envelope.properties,
            status: { $ref: "https://example.invalid/status" },
          },
        },
      }),
      ["output_schema.local_refs"],
    ],
    [
      "an output schema with a missing local definition",
      tool({
        outputSchema: {
          ...envelope,
          properties: { ...envelope.properties, status: { $ref: "#/$defs/status" } },
        },
      }),
      ["output_schema.local_refs"],
    ],
    ["an 8,000-character output schema", output(8_000), []],
    ["an 8,001-character output schema", output(8_001), ["output_schema.size"]],
    [
      "a read tool without readOnlyHint",
      tool({ annotations: { ...read.annotations, readOnlyHint: undefined } }),
      ["annotations.explicit"],
    ],
    [
      "an execution tool leaving a hint to its default",
      tool({ annotations: { ...runHints, idempotentHint: undefined } }, false),
      ["annotations.explicit"],
    ],
    [
      "an execution tool claiming read-only",
      tool({ annotations: read.annotations }, false),
      ["annotations.read_only"],
    ],
    [
      "a read-only profile tool that is not read-only",
      tool({ annotations: runHints }),
      ["annotations.read_only"],
    ],
    [
      "a new read tool with readOnlyHint alone and no output schema",
      tool({ outputSchema: undefined, annotations: { readOnlyHint: true } }),
      ["annotations.explicit", "output_schema.present"],
    ],
    ["1,500 characters for the model", visible(1_500), []],
    ["1,501 characters for the model", visible(1_501), ["size.model_visible_per_tool"]],
    [
      "a description without Not for",
      tool({ description: read.description.replace(` ${notFor}`, "") }),
      ["description.not_for", "description.slot_template"],
    ],
    [
      "a when-not-to-use clause outside the template",
      tool({
        description: read.description.replace(
          notFor,
          "Do not use it to list things; use goppi_list_things instead.",
        ),
      }),
      ["description.slot_template"],
    ],
    [
      "slots out of order",
      tool({
        description: `Get one stored thing and its verdict. Effects: read-only. Use when the user names a thing ID. ${notFor} Returns it.`,
      }),
      ["description.slot_template"],
    ],
    [
      "a Use sentence pointing to another tool",
      tool({ description: read.description.replace("Use when", "Use goppi_list_things when") }),
      ["description.slot_template"],
    ],
    ["instructions saying what and when", instruct(instructions), []],
    [
      "instructions without what",
      instruct(instructions.replace(/^[^.]*\. /u, "")),
      ["instructions.head_what_when"],
    ],
    [
      "what and when after 512 characters",
      instruct(`${"Read evidence. ".repeat(35)}${instructions}`),
      ["instructions.head_what_when"],
    ],
    ["2,048 characters of instructions", instruct(instructions.padEnd(2_048, " x")), []],
    [
      "2,049 characters of instructions",
      instruct(instructions.padEnd(2_049, " x")),
      ["instructions.length"],
    ],
    [
      "other instructions from initialize",
      instruct(instructions, [read], `${instructions} More.`),
      ["instructions.same_handshakes"],
    ],
    [
      "instructions naming four tools",
      instruct(
        `${instructions} Read goppi_a, goppi_b, goppi_c or goppi_d.`,
        ["goppi_a", "goppi_b", "goppi_c", "goppi_d"].map((name) => ({ ...read, name })),
      ),
      ["instructions.no_tool_catalog"],
    ],
    [
      "instructions copying a description",
      instruct(`${instructions} Get one stored thing and its verdict.`),
      ["instructions.no_tool_catalog"],
    ],
    // Known limits of the instruction heuristics, pinned at today's behavior.
    [
      "limit: what said without Goppi as the subject still fails",
      instruct(
        "This server judges AI agent changes against sealed evaluation criteria. Search these tools when the user asks whether an agent change passed.",
      ),
      ["instructions.head_what_when"],
    ],
    [
      "limit: a negative when sentence passes",
      instruct(
        "Goppi does not approve merges. Do not use these tools when the user asks to merge.",
      ),
      [],
    ],
    [
      "limit: a tool order guide passes",
      instruct(
        "Goppi has two tools. Call goppi_get_thing when setup is unknown, then goppi_list_things.",
        [read, { ...read, name: "goppi_list_things" }],
      ),
      [],
    ],
    ["a text that is the structured JSON", respond(JSON.stringify(structured)), []],
    [
      "a text that is the structured JSON, spaced",
      respond(JSON.stringify(structured, null, 2).replaceAll("\n", "")),
      [],
    ],
    [
      "a text that is the structured JSON over several lines",
      respond(JSON.stringify(structured, null, 2)),
      ["result.text_mirrors_structured"],
    ],
    [
      "a structured JSON text holding a raw line separator",
      respond(JSON.stringify({ ...separated }), separated),
      ["result.text_mirrors_structured"],
    ],
    [
      "a structured JSON text with its line separator escaped",
      respond(JSON.stringify({ ...separated }).replace("\u2028", "\\u2028"), separated),
      [],
    ],
    [
      "another JSON text with a space after each colon",
      respond(
        '{"status": "success", "merge_authorized": false, "data": {"reason_codes": ["run_not_found"], "next_actions": [{"action": "list_things"}]}, "page": 1}',
      ),
      ["result.text_mirrors_structured"],
    ],
    [
      "another JSON text with an escaped string value",
      respond(JSON.stringify({ ...quoted, page: 1 }), quoted),
      ["result.text_mirrors_structured"],
    ],
    [
      "a prose text",
      respond("Thing unavailable."),
      ["result.decision_parity", "result.text_mirrors_structured"],
    ],
    [
      "a text carrying every judgment field",
      respond("status=success merge_authorized=false reasons: run_not_found; next: list_things"),
      ["result.text_mirrors_structured"],
    ],
    [
      "a next action naming no tool",
      respond(JSON.stringify({ state: "not_found", next_action: "create_thing" }), {
        state: "not_found",
        next_action: "create_thing",
      }),
      ["result.next_action_registry"],
    ],
    [
      "a read-only result naming evaluate next",
      respond(JSON.stringify(evaluateNext), evaluateNext),
      ["result.next_action_registry"],
    ],
    [
      "an execution result naming evaluate next",
      respond(
        JSON.stringify(evaluateNext),
        evaluateNext,
        new Set([...registry, "goppi_evaluate_plan"]),
      ),
      [],
    ],
    ["an envelope naming an unregistered tool and its CLI command", envelopeAction(false, cli), []],
    [
      "an envelope naming an unregistered tool without its CLI command",
      envelopeAction(false),
      ["result.next_action_registry"],
    ],
    [
      "an envelope calling a registered tool unavailable",
      envelopeAction(false, cli, allTools),
      ["result.next_action_registry"],
    ],
    [
      "an envelope naming a tool no profile registers",
      envelopeAction(true, cli, registry, "goppi_evaluate_plan"),
      ["result.next_action_registry"],
    ],
    [
      "a result with text only",
      resultFindings(
        "read_only goppi_get_thing passed",
        { content: [{ type: "text", text: "Verdict: passed. Merge approved." }] },
        registry,
      ),
      ["result.structured"],
    ],
    [
      "an SDK input validation error",
      fail("Input validation error: Invalid arguments for tool goppi_get_thing: thing_id: Invalid"),
      ["result.error_code_and_action"],
    ],
    [
      "an error envelope with its code and next action",
      fail(
        JSON.stringify({
          status: "not_found",
          error: { code: "THING_NOT_FOUND" },
          next_actions: [{ action: "list_things" }],
        }),
      ),
      [],
    ],
    [
      "an error text with code and next action tokens",
      fail("status=not_found code=THING_NOT_FOUND next_action=list_things"),
      [],
    ],
  ]
  for (const [description, findings, rules] of cases)
    assert.deepEqual([...new Set(findings.map((found) => found.rule))].sort(), rules, description)
  assert.deepEqual(fail("code=THING_NOT_FOUND")[0].items, ["next_action"])
  assert.deepEqual(
    respond("Thing unavailable.").find((found) => found.rule === "result.decision_parity").items,
    ["data.next_actions[0].action", "data.reason_codes[0]", "merge_authorized", "status"],
  )
})

test("the ledger is refused unless strictly sorted, exact and explained", () => {
  const entry = {
    kind: "ratchet",
    rule: "description.not_for",
    subject: "goppi_a",
    count: 1,
    reason: "AX-2a",
  }
  const slots = {
    ...entry,
    rule: "description.slot_template",
    count: 2,
    items: ["effects", "returns"],
  }
  const cap = { kind: "budget", rule: "size.tools_list_bytes", subject: "x", max: 10, reason: "r" }
  const ledger = (...entries) => ({ schema: LEDGER_SCHEMA, entries })
  assert.deepEqual(parseLedger(ledger(cap, entry, slots)), [cap, entry, slots])
  const refused = [
    ["another schema", { ...ledger(entry), schema: "goppi.agent_surface_ledger.v0" }],
    ["another top-level field", { ...ledger(entry), note: "x" }],
    ["entries out of order", ledger(slots, entry)],
    ["a duplicate entry", ledger(entry, entry)],
    ["an unknown rule", ledger({ ...entry, rule: "description.tone" })],
    ["a rule under another kind", ledger({ ...entry, kind: "budget" })],
    ["a hard entry", ledger({ ...entry, kind: "hard", rule: "description.length" })],
    ["an itemized rule without items", ledger({ ...slots, items: undefined })],
    ["items that miscount", ledger({ ...slots, count: 3 })],
    ["unsorted items", ledger({ ...slots, items: ["returns", "effects"] })],
    ["a rule without items counted twice", ledger({ ...entry, count: 2 })],
    ["a ratchet entry with a cap", ledger({ ...entry, max: 1 })],
    ["a budget counted instead of capped", ledger({ ...cap, max: undefined, count: 10 })],
    ["a zero cap", ledger({ ...cap, max: 0 })],
    ["an empty reason", ledger({ ...entry, reason: " " })],
    ["an unknown field", ledger({ ...entry, owner: "AX-2a" })],
  ]
  for (const [description, value] of refused)
    assert.throws(
      () => parseLedger(JSON.parse(JSON.stringify(value))),
      { code: "AGENT_SURFACE_LEDGER_INVALID" },
      description,
    )
})

test("a growth file is refused unless it names one budget, its bytes and why", () => {
  const growth = {
    schema: GROWTH_SCHEMA,
    rule: "size.tools_list_bytes",
    subject: "read_only",
    bytes: 26,
    reason: "r",
  }
  assert.deepEqual(parseGrowth("view-contract.json", growth), {
    file: "view-contract.json",
    ...growth,
  })
  const refused = [
    ["a name that is not a lowercase slug", "View_Contract.json", growth],
    ["a name that does not end in .json", "view-contract.md", growth],
    ["another schema", "a.json", { ...growth, schema: "goppi.agent_surface_growth.v0" }],
    ["a ratchet rule", "a.json", { ...growth, rule: "description.not_for" }],
    ["an unknown rule", "a.json", { ...growth, rule: "size.bytes" }],
    ["an empty subject", "a.json", { ...growth, subject: "" }],
    ["no bytes", "a.json", { ...growth, bytes: 0 }],
    ["fractional bytes", "a.json", { ...growth, bytes: 1.5 }],
    ["an empty reason", "a.json", { ...growth, reason: " " }],
    ["a missing field", "a.json", { ...growth, reason: undefined }],
    ["an unknown field", "a.json", { ...growth, owner: "IV1" }],
  ]
  for (const [description, name, value] of refused)
    assert.throws(
      () => parseGrowth(name, JSON.parse(JSON.stringify(value))),
      { code: "AGENT_SURFACE_GROWTH_INVALID" },
      description,
    )
})

test("a budget's cap is its ledger entry plus the growth files approved for it", () => {
  const cap = { kind: "budget", rule: "size.tools_list_bytes", subject: "read_only", max: 100 }
  const measured = { kind: "budget", rule: "size.tools_list_bytes", subject: "read_only" }
  const grown = (file, bytes, subject = "read_only") => ({
    file,
    rule: "size.tools_list_bytes",
    subject,
    bytes,
  })
  const growth = [grown("a.json", 3), grown("b.json", 4)]
  const compare = (value, files = growth) =>
    compareLedger([{ ...cap, reason: "r" }], [{ ...measured, detail: "d", value }], files)
  // A grown budget states its cap even with nothing to spare.
  assert.deepEqual(compare(107), {
    problems: [],
    notes: [
      "budget size.tools_list_bytes [read_only]: 107 of 107 bytes (100 and 7 grown in a.json, b.json), 0 to spare.",
    ],
  })
  assert.deepEqual(compare(105).notes, [
    "budget size.tools_list_bytes [read_only]: 105 of 107 bytes (100 and 7 grown in a.json, b.json), 2 to spare.",
  ])
  const [over] = compare(108).problems
  assert.match(over, /1 over the cap of 107 \(100 and 7 grown in a\.json, b\.json\)/u)
  assert.match(over, /agent-surface-growth/u)
  // A growth file adds to the budget of its own rule and subject only.
  const other = (file, rule, subject) => ({ file, rule, subject, bytes: 1 })
  for (const file of [
    other("d.json", "size.tools_list_bytes", "execution"),
    other("e.json", "size.model_visible_bytes", "read_only"),
  ])
    assert.match(compare(101, [file]).problems[0], /1 over the cap of 100\./u, file.file)
  // A growth file must grow a budget the ledger caps.
  const [stray] = compare(100, [grown("c.json", 1, "execution")]).problems
  assert.match(
    stray,
    /c\.json grows .*\[execution\], which the ledger does not cap\. Name the rule/u,
  )
})

test("no budget baseline can be changed in the shared ledger", () => {
  const ledger = parseLedger(JSON.parse(readFileSync(LEDGER_PATH, "utf8")))
  assertBudgetBaselines(ledger)
  const budgets = ledger.filter((entry) => entry.kind === "budget")
  for (const budget of budgets) {
    for (const delta of [-1, 1]) {
      const changed = ledger.map((entry) =>
        entry === budget ? { ...entry, max: entry.max + delta } : entry,
      )
      assert.throws(
        () => assertBudgetBaselines(changed),
        /Keep .* at its .*byte baseline|Keep the read-only tools\/list entry/u,
        `${budget.rule} [${budget.subject}] with delta ${delta}`,
      )
    }
  }
})

test("growth files are read by name past hidden files, and refused by name when they are not", () => {
  const scratch = mkdtempSync(join(HOST_TEMPORARY_ROOT, "goppi-agent-surface-growth-"))
  const valid = (reason, subject = "read_only") =>
    JSON.stringify({
      schema: GROWTH_SCHEMA,
      rule: "size.tools_list_bytes",
      subject,
      bytes: 1,
      reason,
    })
  const directory = (files) => {
    const path = mkdtempSync(join(scratch, "case-"))
    for (const [name, text] of Object.entries(files))
      if (text === null) mkdirSync(join(path, name))
      else writeFileSync(join(path, name), text)
    return path
  }
  try {
    assert.deepEqual(readGrowth(join(scratch, "absent")), [])
    assert.deepEqual(
      readGrowth(directory({ ".DS_Store": "x", "b.json": valid("b"), "a.json": valid("a") })).map(
        (file) => file.file,
      ),
      ["a.json", "b.json"],
    )
    // One reason may grow two budgets.
    assert.equal(
      readGrowth(directory({ "a.json": valid("same"), "b.json": valid("same", "execution") }))
        .length,
      2,
    )
    const refused = [
      ["a README", { "README.md": "notes" }, /README\.md: expected a name/u],
      ["a directory", { "nested.json": null }, /nested\.json: expected a file/u],
      ["text that is not JSON", { "broken.json": "{" }, /broken\.json: not JSON: /u],
      [
        "one growth in two files",
        { "a.json": valid("same"), "b.json": valid("same") },
        /b\.json: repeats the reason of a\.json for the same budget/u,
      ],
    ]
    for (const [description, files, message] of refused)
      assert.throws(() => readGrowth(directory(files)), message, description)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("the ledger comparison fails on new, fixed, stale and unlisted entries and grown budgets", () => {
  const cap = { kind: "budget", rule: "size.tools_list_bytes", subject: "read_only", max: 100 }
  const measured = { kind: "budget", rule: "size.tools_list_bytes", subject: "read_only" }
  const slots = {
    kind: "ratchet",
    rule: "description.slot_template",
    subject: "goppi_a",
    count: 2,
    items: ["effects", "returns"],
  }
  const hard = { kind: "hard", rule: "description.length", subject: "goppi_a", count: 1 }
  const entry = (found) => ({ ...found, reason: "r" })
  const observe = (found, change = {}) => ({ ...found, detail: "d", ...change })
  assert.deepEqual(
    compareLedger([cap, slots].map(entry), [observe(measured, { value: 100 }), observe(slots)]),
    { problems: [], notes: [] },
  )
  assert.deepEqual(compareLedger([entry(cap)], [observe(measured, { value: 99 })]), {
    problems: [],
    notes: ["budget size.tools_list_bytes [read_only]: 99 of 100 bytes, 1 to spare."],
  })
  const cases = [
    ["a budget over its cap", [cap], [observe(measured, { value: 101 })], /1 over the cap of 100/u],
    [
      "a new ratchet item",
      [slots],
      [observe(slots, { count: 3, items: ["effects", "not_for", "returns"] })],
      /new violations \["not_for"\]/u,
    ],
    [
      "a fixed ratchet item",
      [slots],
      [observe(slots, { count: 1, items: ["effects"] })],
      /lower the entry to count 1/u,
    ],
    ["an entry with nothing left", [slots], [], /delete this ledger entry/u],
    ["an unlisted ratchet violation", [], [observe(slots)], /instead of adding an entry/u],
    ["an unlisted hard violation", [], [observe(hard)], /changed content must pass/u],
    ["an unlisted budget", [], [observe(measured, { value: 100 })], /add one at 100/u],
  ]
  for (const [description, entries, findings, message] of cases) {
    const { problems } = compareLedger(entries.map(entry), findings)
    assert.equal(problems.length, 1, `${description}: ${JSON.stringify(problems)}`)
    assert.match(problems[0], message, description)
    assert.doesNotMatch(problems[0], /sha256/u, description)
  }
})
