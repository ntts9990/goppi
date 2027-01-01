import { isHarnessComponentPath } from "../contracts/harness-path.js"
import type { ProposalRequest, ProviderProposal } from "./contracts.js"
import { ProposalError, type ProposalFieldPath } from "./errors.js"
import type { ProposalProvider } from "./providers.js"

const SENSITIVE_CONTENT = [
  /(?:^|[^a-z])confirm(?:[^a-z]|$)/iu,
  /held[_ -]?out/iu,
  /(?:^|[^a-z])solution(?:[^a-z]|$)/iu,
  /(?:^|[/\\])evalset(?:[/\\]|$)/iu,
] as const

export function validateProviderPolicy(
  input: Readonly<{
    readonly request: ProposalRequest
    readonly proposal: ProviderProposal
    readonly provider: ProposalProvider
  }>,
): void {
  const { request, proposal, provider } = input
  if (
    proposal.component !== request.target.component ||
    proposal.path !== request.target.path ||
    !isHarnessComponentPath(proposal.component, proposal.path)
  ) {
    throw new ProposalError("TARGET_MISMATCH", "provider target differs from declared target")
  }
  if (!request.target.evolve_blocks.some((block) => block.id === proposal.evolve_block_id)) {
    throw new ProposalError("TARGET_MISMATCH", "provider selected an undeclared evolve block")
  }
  if (
    proposal.rollout_budget.max_runs > request.limits.max_runs ||
    proposal.rollout_budget.max_cost_usd > request.limits.max_cost_usd ||
    (provider.maxCostUsd !== undefined &&
      proposal.rollout_budget.max_cost_usd > provider.maxCostUsd)
  ) {
    throw new ProposalError("BUDGET_EXCEEDED", "proposal exceeds configured rollout budget")
  }
  const fields = providerTextFields(proposal)
  const text = fields
    .map((field) => field.text)
    .join("\n")
    .normalize("NFKC")
  if (hasUnsafeControlCharacter(text)) {
    throw new ProposalError("UNSAFE_CONTENT", "proposal contains unsafe control characters")
  }
  if (containsDestructiveGit(text) || containsDestructiveShell(text)) {
    throw new ProposalError("UNSAFE_CONTENT", "proposal contains destructive shell or Git content")
  }
  if (SENSITIVE_CONTENT.some((pattern) => pattern.test(text))) {
    throw new ProposalError(
      "SENSITIVE_CONTENT",
      "proposal contains protected evaluation material",
      { fieldPaths: sensitiveFieldPaths(fields) },
    )
  }
}

/**
 * Names the fields behind a refusal of the combined text. Each field is matched with the newlines
 * that join it to its neighbours in that text, so a field is named only when its own text makes the
 * refusal.
 */
function sensitiveFieldPaths(fields: readonly ProviderTextField[]): readonly ProposalFieldPath[] {
  const last = fields.length - 1
  return fields
    .filter((field, index) => {
      const before = index === 0 ? "" : "\n"
      const after = index === last ? "" : "\n"
      const joined = `${before}${field.text.normalize("NFKC")}${after}`
      return SENSITIVE_CONTENT.some((pattern) => pattern.test(joined))
    })
    .map((field) => field.path)
}

function containsDestructiveShell(value: string): boolean {
  const shells = new Set(["sh", "bash", "zsh"])
  for (const line of normalizedCommandLines(value)) {
    const tokens = line.trim().split(/\s+/u)
    if (tokens.some((token) => token === "rm" || token.endsWith("/rm"))) return true
    const shellIndex = tokens.findIndex(
      (token) =>
        shells.has(token) ||
        token.endsWith("/sh") ||
        token.endsWith("/bash") ||
        token.endsWith("/zsh"),
    )
    if (
      shellIndex >= 0 &&
      tokens.slice(shellIndex + 1).some((token) => token.startsWith("-") && token.includes("c"))
    ) {
      return true
    }
  }
  return false
}

function containsDestructiveGit(value: string): boolean {
  const destructive = new Set(["reset", "clean", "checkout", "restore"])
  for (const line of normalizedCommandLines(value)) {
    const tokens = line.trim().split(/\s+/u)
    const gitIndex = tokens.findIndex((token) => token === "git" || token.endsWith("/git"))
    if (gitIndex >= 0 && tokens.slice(gitIndex + 1).some((token) => destructive.has(token))) {
      return true
    }
  }
  return false
}

function normalizedCommandLines(value: string): readonly string[] {
  return value
    .replace(/\\\r?\n/gu, " ")
    .replace(/\$\{\s*IFS\s*\}/giu, " ")
    .replaceAll(/[;|&()`'"]/gu, " ")
    .split("\n")
}

function hasUnsafeControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0)
    if (code <= 8 || (code >= 11 && code <= 31) || code === 127) return true
  }
  return false
}

type ProviderTextField = Readonly<{ path: ProposalFieldPath; text: string }>

function providerTextFields(proposal: ProviderProposal): readonly ProviderTextField[] {
  return [
    { path: ["path"], text: proposal.path },
    { path: ["root_cause_hypothesis"], text: proposal.root_cause_hypothesis },
    { path: ["replacement"], text: proposal.replacement },
    { path: ["prediction", "benefit"], text: proposal.prediction.benefit },
    ...proposal.prediction.regressions.flatMap((prediction, index) => [
      { path: ["prediction", "regressions", index, "risk"], text: prediction.risk },
      ...prediction.case_ids.map((caseId, caseIndex) => ({
        path: ["prediction", "regressions", index, "case_ids", caseIndex],
        text: caseId,
      })),
    ]),
  ]
}
