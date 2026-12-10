import * as ts from "typescript"

import type { RatchetFinding } from "./ratchet-ledger.js"

/**
 * One literal per identifier meaning (C2-b). A registered grammar's pattern may appear in src only
 * in its owners, each stating it once for its meaning, and as the copies the ratchet ledger
 * identifier-grammar-copies.json lists: an exception (until design), a different meaning that
 * shares the text, or a deferred copy that the named slice removes. A copy no entry covers, a count
 * off its entry and an entry with nothing left all fail, so the deferred entries equal the remaining
 * debt and only shrink. An owner that states its grammar other than once is a hard finding,
 * grammar_owner_once.
 *
 * Patterns are read with the TypeScript parser from regex literals and from `RegExp(...)` calls
 * with a string literal, compared by source with flags ignored. A grammar spelled another way
 * (another character order, inside a larger pattern, from an owner's `source`, assembled from
 * strings or written into generated program text) passes this check and is left to review.
 */
type Grammar = Readonly<{
  pattern: RegExp
  /** Each file that owns the grammar for a meaning, with that meaning. */
  owners: Readonly<Record<string, string>>
}>

export const identifierGrammars: Readonly<Record<string, Grammar>> = {
  path_segment: {
    pattern: /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
    owners: { "contracts/path-segment.ts": "A storage path component (local aliases)" },
  },
  proposal_id: {
    pattern: /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/,
    owners: {
      "proposals/contracts.ts":
        "Proposal request ID; proposals are stored by digest, so it is no path segment",
    },
  },
  colon_token: {
    pattern: /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/,
    owners: {
      "application/offline-assessment/contracts.ts":
        "Producer claim token; its control slot uses move to the slot ID owner (S4, C2-b-1b)",
      "case-inventory/contracts.ts": "Case inventory token, such as a reviewer ID",
      "verifier/assessment-protocol.ts": "Control slot ID of an assessment request",
    },
  },
  open_colon_token: { pattern: /^[A-Za-z0-9._:-]+$/, owners: {} },
  task_world_task_id: {
    pattern: /^task-[a-f0-9]{32}$/u,
    owners: { "contracts/task-world-id.ts": "Task-world task ID" },
  },
  task_world_test_id: {
    pattern: /^test-[a-f0-9]{32}$/u,
    owners: { "contracts/task-world-id.ts": "Task-world private test ID" },
  },
  task_world_pi_attempt_id: {
    pattern: /^pi-[a-f0-9]{32}$/u,
    owners: { "contracts/task-world-id.ts": "Task-world Pi attempt ID" },
  },
  task_world_attempt_acceptance_id: {
    pattern: /^acc-[a-f0-9]{32}$/u,
    owners: { "contracts/task-world-id.ts": "Task-world sealed attempt acceptance ID" },
  },
  task_world_calibration_attempt_id: {
    pattern: /^cal-[a-f0-9]{32}$/u,
    owners: { "contracts/task-world-id.ts": "Task-world calibration attempt ID" },
  },
  // A test sidecar takes either attempt ID; it is the OR of their owners, never its own union.
  task_world_test_sidecar_attempt_id: { pattern: /^(?:cal|acc)-[a-f0-9]{32}$/u, owners: {} },
  evolve_block_id: { pattern: /^[a-z][a-z0-9_-]*$/, owners: {} },
  redacted_failure_code: {
    pattern: /^[a-z][a-z0-9_]*$/,
    owners: { "proposals/contracts.ts": "Redacted failure summary code" },
  },
  explore_case_reference: {
    pattern: /^explore:[a-zA-Z0-9._-]+$/,
    owners: { "proposals/contracts.ts": "Explore case reference of a regression prediction" },
  },
  executor_environment_name: { pattern: /^[A-Za-z_][A-Za-z0-9_]*$/, owners: {} },
  executor_reserved_environment_prefix: {
    pattern: /^(?:DOCKER_|NODE_|NPM_|YARN_|PNPM_|BUN_|DENO_|LD_|DYLD_|GOPPI_)/,
    owners: {},
  },
  recorded_environment_name: { pattern: /^[A-Z_][A-Z0-9_]*$/, owners: {} },
  cause_code: { pattern: /^[A-Za-z][A-Za-z0-9_]{0,127}$/, owners: {} },
  task_world_executor_code: {
    pattern: /^[A-Z][A-Z_]{0,63}$/u,
    owners: { "contracts/task-world-execution.ts": "Docker executor code of a task-world result" },
  },
  git_case_id: { pattern: /^git-[a-f0-9]{12}$/, owners: {} },
  application_failure_code: { pattern: /^[A-Z][A-Z0-9_]{2,127}$/, owners: {} },
  candidate_export_name: {
    pattern: /^[A-Za-z_$][A-Za-z0-9_$]*$/,
    owners: {
      "evalset/candidate-call-contracts.ts":
        "Candidate call export name; the generated output script still copies it as text",
    },
  },
  multi_part_kebab_id: {
    pattern: /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/,
    owners: { "case-inventory/authored-case.ts": "Verifier ID, exported as VerifierIdSchema" },
  },
  workspace_leaf_any_namespace: {
    pattern: /^\.goppi\/workspaces\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/(?:baseline|candidate)$/,
    owners: {},
  },
  workspace_baseline_leaf_any_namespace: {
    pattern: /^\.goppi\/workspaces\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/baseline$/,
    owners: {},
  },
  workspace_leaf_hex_namespace: {
    pattern: /^\.goppi\/workspaces\/[a-f0-9]{64}\/(?:baseline|candidate)$/,
    owners: {},
  },
  image_reference_without_space_or_at: { pattern: /^[^\s@]+@sha256:[a-f0-9]{64}$/, owners: {} },
  image_reference_lowercase: {
    pattern: /^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/u,
    owners: {},
  },
  image_reference_without_space: { pattern: /^\S+@sha256:[a-f0-9]{64}$/, owners: {} },
  image_reference_digest_suffix: { pattern: /@sha256:[a-f0-9]{64}$/, owners: {} },
}

/** The source of each regex literal and of each `RegExp(...)` call with a string literal. */
export function patternSources(file: string, text: string): readonly string[] {
  const sources: string[] = []
  // No parent pointers: the walk only descends, and getText reads the file it is given.
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, false)
  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) {
      const literal = node.getText(sourceFile)
      const end = literal.lastIndexOf("/")
      sources.push(new RegExp(literal.slice(1, end), literal.slice(end + 1)).source)
    } else if (
      (ts.isNewExpression(node) || ts.isCallExpression(node)) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "RegExp" &&
      node.arguments?.[0] !== undefined &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      sources.push(new RegExp(node.arguments[0].text).source)
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return sources
}

/**
 * The copies of each registered grammar by src file outside its owners, as `{ file, grammar }`
 * findings, and each owner that does not state its grammar exactly once. A registry that gives two
 * grammars one pattern, lists a grammar's owners out of order or leaves an owner's meaning shorter
 * than 11 characters judges nothing (IDENTIFIER_GRAMMARS_INVALID).
 */
export function identifierGrammarFindings(
  sources: ReadonlyMap<string, string>,
): readonly RatchetFinding[] {
  const grammarBySource = new Map<string, string>()
  const problems: string[] = []
  for (const [name, { pattern, owners }] of Object.entries(identifierGrammars)) {
    const registered = grammarBySource.get(pattern.source)
    if (registered === undefined) grammarBySource.set(pattern.source, name)
    else problems.push(`${registered} and ${name} register one pattern`)
    const files = Object.keys(owners)
    if (files.some((file, index) => index > 0 && (files[index - 1] ?? "") >= file))
      problems.push(`${name} lists its owners out of order`)
    for (const [file, meaning] of Object.entries(owners))
      if (meaning.trim().length <= 10)
        problems.push(`${name} gives its owner ${file} no meaning of more than 10 characters`)
  }
  if (problems.length > 0) throw new Error(`IDENTIFIER_GRAMMARS_INVALID: ${problems.join("; ")}`)
  const copies = new Map<string, RatchetFinding>()
  for (const [file, text] of sources)
    for (const source of patternSources(file, text)) {
      const name = grammarBySource.get(source)
      if (name === undefined) continue
      const key = `${file} ${name}`
      copies.set(key, { subject: file, rule: name, count: (copies.get(key)?.count ?? 0) + 1 })
    }
  const owners: RatchetFinding[] = []
  for (const [name, grammar] of Object.entries(identifierGrammars))
    for (const file of Object.keys(grammar.owners)) {
      const key = `${file} ${name}`
      const count = copies.get(key)?.count ?? 0
      copies.delete(key)
      if (count !== 1) owners.push({ subject: key, rule: "grammar_owner_once", count })
    }
  return [...owners, ...copies.values()]
}
