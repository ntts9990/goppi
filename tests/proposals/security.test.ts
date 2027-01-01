import { access, mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import {
  ProposalRequestSchema,
  type ProviderProposal,
  ProviderProposalSchema,
} from "../../src/proposals/contracts.js"
import { ProposalError } from "../../src/proposals/errors.js"
import { validateProviderPolicy } from "../../src/proposals/policy.js"
import {
  createCommandProposalProvider,
  createImportedProposalProvider,
} from "../../src/proposals/providers.js"
import { proposeReviewArtifact } from "../../src/proposals/service.js"
import { createFileProposalStore } from "../../src/proposals/store.js"
import { temporaryDirectory } from "../support/temporary-directory.js"
import { createProposalRequest, importedOutput } from "./fixtures.js"

describe("proposal security boundary", () => {
  it.each([
    ["path traversal", { path: "../evalset/private/tasks.json" }, "PROVIDER_OUTPUT_REJECTED"],
    ["verifier edit", { path: "verifier/run.ts" }, "PROVIDER_OUTPUT_REJECTED"],
    [
      "diff header injection",
      { path: "harness/skills/x\n+++ b/verifier/run.ts" },
      "PROVIDER_OUTPUT_REJECTED",
    ],
    ["destructive Git", { replacement: "git reset --hard HEAD" }, "UNSAFE_CONTENT"],
    ["Git global option", { replacement: "git -C /tmp reset --hard" }, "UNSAFE_CONTENT"],
    ["Git line continuation", { replacement: "git -C /tmp \\\nreset --hard" }, "UNSAFE_CONTENT"],
    ["quoted Git command", { replacement: '"git" -C /tmp reset --hard' }, "UNSAFE_CONTENT"],
    ["destructive shell", { replacement: "rm -rf harness" }, "UNSAFE_CONTENT"],
    ["long shell options", { replacement: "rm --recursive --force harness" }, "UNSAFE_CONTENT"],
    ["bare Bash command", { replacement: "bash -c :" }, "UNSAFE_CONTENT"],
    ["absolute sh command", { replacement: "/bin/sh -c :" }, "UNSAFE_CONTENT"],
    ["absolute Bash command", { replacement: "/bin/bash -c :" }, "UNSAFE_CONTENT"],
    ["absolute Zsh command", { replacement: "/bin/zsh -c :" }, "UNSAFE_CONTENT"],
    ["shell parameter spacing", { replacement: `rm\${IFS}-rf harness` }, "UNSAFE_CONTENT"],
    ["shell substitution", { replacement: "$(rm -rf harness)" }, "UNSAFE_CONTENT"],
    ["confirm excerpt", { replacement: "confirm case secret solution" }, "SENSITIVE_CONTENT"],
    [
      "budget overflow",
      { rollout_budget: { max_runs: 101, max_cost_usd: 101 } },
      "BUDGET_EXCEEDED",
    ],
  ] as const)("rejects %s before persistence", async (_label, outputPatch, code) => {
    // Given
    const root = await temporaryDirectory("goppi-proposal-")
    const provider = createImportedProposalProvider({ ...importedOutput, ...outputPatch })

    // When
    const action = proposeReviewArtifact({
      request: createProposalRequest(),
      provider,
      store: createFileProposalStore(root),
    })

    // Then
    await expect(action).rejects.toMatchObject({ code })
    await expect(access(join(root, ".goppi", "proposals"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it.each([
    ["X -c :", "UNSAFE_CONTENT"],
    ["X -lc :", "UNSAFE_CONTENT"],
    ["X -l -c :", "UNSAFE_CONTENT"],
    ["/usr/bin/env X -lc :", "UNSAFE_CONTENT"],
    ["sudo X -euo pipefail -c :", "UNSAFE_CONTENT"],
    ['X --rcfile "my file" -c :', "UNSAFE_CONTENT"],
    ['run: "X -c :"', "UNSAFE_CONTENT"],
    ['{"cmd":"X","args":["-c",":"]}', "UNSAFE_CONTENT"],
    ["execFile('X', ['-c', ':'])", "UNSAFE_CONTENT"],
    ["X $(opts) -c :", "UNSAFE_CONTENT"],
    [`X "\${OPTS[@]}" -c :`, "UNSAFE_CONTENT"],
    ["The X manual documents the -c option.", "UNSAFE_CONTENT"],
    ["X profile.sh -c", "UNSAFE_CONTENT"],
    ["X --norc profile.sh", "UNSAFE_CONTENT"],
    ["The shell X is available.", undefined],
  ] as const)(
    "uses the same policy for bare and qualified shell names in %s",
    (format, expected) => {
      const request = ProposalRequestSchema.parse(createProposalRequest())
      const provider = createImportedProposalProvider(importedOutput)
      const proposal = ProviderProposalSchema.parse(importedOutput)

      function refusal(replacement: string) {
        try {
          validateProviderPolicy({ request, provider, proposal: { ...proposal, replacement } })
          return undefined
        } catch (error) {
          if (error instanceof ProposalError) return error.code
          throw error
        }
      }

      for (const shell of ["sh", "bash", "zsh"]) {
        const bare = refusal(format.replace("X", shell))
        expect(bare, shell).toBe(expected)
        for (const directory of [
          "/bin",
          "/usr/bin",
          "/usr/local/bin",
          "/opt/homebrew/bin",
          "./tools",
        ]) {
          const replacement = format.replace("X", `${directory}/${shell}`)
          expect.soft(refusal(replacement), replacement).toBe(bare)
        }
      }
    },
  )

  it.each([
    ["shell descriptions", "bash and zsh are interactive shells."],
    ["a shebang alone", "#!/bin/bash"],
    ["a script with a shebang", "#!/bin/bash\nprintf '%s\\n' ready"],
    ["a file with a shell name prefix", "/opt/tools/bash-helper -c sample"],
    ["a file with a shell name suffix", "/opt/tools/notzsh -c sample"],
    ["a file with a shell name stem", "/opt/tools/bash.txt -c sample"],
    ["a variable", 'const zsh_config = "-c";'],
    ["another program's flag", "/usr/bin/env /usr/bin/printf -c"],
  ])("allows %s", (_label, replacement) => {
    const provider = createImportedProposalProvider(importedOutput)
    const request = ProposalRequestSchema.parse(createProposalRequest())
    const proposal = ProviderProposalSchema.parse({ ...importedOutput, replacement })

    expect(() => validateProviderPolicy({ request, proposal, provider })).not.toThrow()
  })

  it("names each provider field that holds protected evaluation material", async () => {
    // Given
    const root = await temporaryDirectory("goppi-proposal-")
    const provider = createImportedProposalProvider({
      ...importedOutput,
      replacement: "Never open the held-out cases.",
      prediction: {
        benefit: "No solution text is used.",
        regressions: [
          { risk: "Verification can add latency.", case_ids: ["explore:case-002"] },
          { risk: "The confirm split stays unseen.", case_ids: ["explore:case-003"] },
        ],
      },
    })

    // When
    const action = proposeReviewArtifact({
      request: createProposalRequest(),
      provider,
      store: createFileProposalStore(root),
    })

    // Then
    await expect(action).rejects.toMatchObject({
      code: "SENSITIVE_CONTENT",
      fieldPaths: [
        ["replacement"],
        ["prediction", "benefit"],
        ["prediction", "regressions", 1, "risk"],
      ],
    })
  })

  it.each([
    ["full-width", "\u{ff43}\u{ff4f}\u{ff4e}\u{ff46}\u{ff49}\u{ff52}\u{ff4d}"],
    [
      "mathematical bold",
      "\u{1d42c}\u{1d428}\u{1d425}\u{1d42e}\u{1d42d}\u{1d422}\u{1d428}\u{1d427}",
    ],
    ["ligature", "con\u{fb01}rm"],
  ])("refuses and names a field holding a %s compatibility form", async (_label, word) => {
    // Given
    const root = await temporaryDirectory("goppi-proposal-")
    const provider = createImportedProposalProvider({
      ...importedOutput,
      prediction: {
        benefit: importedOutput.prediction.benefit,
        regressions: [{ risk: `The ${word} split stays unseen.`, case_ids: ["explore:case-002"] }],
      },
    })

    // When
    const action = proposeReviewArtifact({
      request: createProposalRequest(),
      provider,
      store: createFileProposalStore(root),
    })

    // Then
    await expect(action).rejects.toMatchObject({
      code: "SENSITIVE_CONTENT",
      fieldPaths: [["prediction", "regressions", 0, "risk"]],
    })
  })

  it("names exactly the fields behind the released combined-text refusal", () => {
    // Given
    const request = ProposalRequestSchema.parse(createProposalRequest())
    const provider = createImportedProposalProvider(importedOutput)
    const refusal = (proposal: ProviderProposal) => {
      try {
        validateProviderPolicy({
          request: { ...request, target: { ...request.target, path: proposal.path } },
          proposal,
          provider,
        })
        return undefined
      } catch (error) {
        if (error instanceof ProposalError) return error
        throw error
      }
    }
    const named = (error: ProposalError | undefined) =>
      error?.fieldPaths.map((path) => path.join("."))
    let refused = 0
    let accepted = 0

    for (const proposal of sensitiveContentCorpus()) {
      // When
      const outcome = refusal(proposal)

      // Then
      const label = JSON.stringify(proposal)
      expect(outcome?.code, label).toBe(
        releasedSensitiveRefusal(proposal) ? "SENSITIVE_CONTENT" : undefined,
      )
      const fields = named(outcome)
      if (fields === undefined) {
        accepted += 1
        continue
      }
      refused += 1
      expect(fields.length, label).toBeGreaterThan(0)
      expect(refusal(withNeutralFields(proposal, (path) => fields.includes(path))), label).toBe(
        undefined,
      )
      for (const field of fields)
        expect(
          named(refusal(withNeutralFields(proposal, (path) => path !== field))),
          label,
        ).toEqual([field])
    }
    expect(refused).toBeGreaterThan(1_000)
    expect(accepted).toBeGreaterThan(300)
  })

  it("rejects an unconfigured command provider before execution", () => {
    // Given
    let calls = 0

    // When
    const action = () =>
      createCommandProposalProvider(
        { executable: "", provider: "", model: "", max_cost_usd: 0 },
        async () => {
          calls += 1
          return importedOutput
        },
      )

    // Then
    expect(action).toThrow(ProposalError)
    expect(calls).toBe(0)
  })

  it("enforces the configured command-provider cost ceiling", async () => {
    // Given
    const root = await temporaryDirectory("goppi-proposal-")
    let calls = 0
    const provider = createCommandProposalProvider(
      { executable: "pi", provider: "configured", model: "configured", max_cost_usd: 10 },
      async () => {
        calls += 1
        return importedOutput
      },
    )

    // When
    const action = proposeReviewArtifact({
      request: createProposalRequest(),
      provider,
      store: createFileProposalStore(root),
    })

    // Then
    await expect(action).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" })
    expect(calls).toBe(1)
    await expect(access(join(root, ".goppi", "proposals"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("persists configured command-provider provenance", async () => {
    // Given
    const root = await temporaryDirectory("goppi-proposal-")
    const provider = createCommandProposalProvider(
      { executable: "pi", provider: "provider-id", model: "model-id", max_cost_usd: 30 },
      async () => importedOutput,
    )

    // When
    const result = await proposeReviewArtifact({
      request: createProposalRequest(),
      provider,
      store: createFileProposalStore(root),
    })

    // Then
    expect(result.kind).toBe("proposal")
    if (result.kind !== "proposal") return
    expect(result.artifact.provider.identity).toMatchObject({
      kind: "command",
      provider: "provider-id",
      model: "model-id",
      max_cost_usd: 30,
    })
    expect(result.artifact.provider.identity).not.toHaveProperty("executable")
  })

  it("refuses a proposal store symlink escape", async () => {
    // Given
    const root = await temporaryDirectory("goppi-proposal-")
    const outside = await temporaryDirectory("goppi-outside-")
    await mkdir(join(root, ".goppi"), { recursive: true })
    await writeFile(join(outside, "sentinel"), "safe", "utf8")
    const { symlink } = await import("node:fs/promises")
    await symlink(outside, join(root, ".goppi", "proposals"))

    // When
    const action = proposeReviewArtifact({
      request: createProposalRequest(),
      provider: createImportedProposalProvider(importedOutput),
      store: createFileProposalStore(root),
    })

    // Then
    await expect(action).rejects.toMatchObject({ code: "STORE_PATH_REJECTED" })
    expect(await readFile(join(outside, "sentinel"), "utf8")).toBe("safe")
  })
})

/**
 * The refusal rule as released before fields were named (b51a1b9): the proposal text joined with
 * newlines, NFKC-normalized and matched as one string. A deliberate rule change updates this copy.
 */
const RELEASED_SENSITIVE_PATTERNS = [
  /(?:^|[^a-z])confirm(?:[^a-z]|$)/iu,
  /held[_ -]?out/iu,
  /(?:^|[^a-z])solution(?:[^a-z]|$)/iu,
  /(?:^|[/\\])evalset(?:[/\\]|$)/iu,
] as const

function releasedSensitiveRefusal(proposal: ProviderProposal): boolean {
  const text = [
    proposal.path,
    proposal.root_cause_hypothesis,
    proposal.replacement,
    proposal.prediction.benefit,
    ...proposal.prediction.regressions.flatMap((row) => [row.risk, ...row.case_ids]),
  ]
    .join("\n")
    .normalize("NFKC")
  return RELEASED_SENSITIVE_PATTERNS.some((pattern) => pattern.test(text))
}

const NEUTRAL_PATH = "harness/skills/verification/SKILL.md"

/** The proposal with every field that `neutral` selects, by dotted path, rewritten as plain text. */
function withNeutralFields(
  proposal: ProviderProposal,
  neutral: (path: string) => boolean,
): ProviderProposal {
  const text = (path: string, value: string) => (neutral(path) ? "plain text" : value)
  return {
    ...proposal,
    path: neutral("path") ? NEUTRAL_PATH : proposal.path,
    root_cause_hypothesis: text("root_cause_hypothesis", proposal.root_cause_hypothesis),
    replacement: text("replacement", proposal.replacement),
    prediction: {
      benefit: text("prediction.benefit", proposal.prediction.benefit),
      regressions: proposal.prediction.regressions.map((row, index) => ({
        risk: text(`prediction.regressions.${index}.risk`, row.risk),
        case_ids: row.case_ids.map((caseId, caseIndex) =>
          neutral(`prediction.regressions.${index}.case_ids.${caseIndex}`)
            ? "explore:plain"
            : caseId,
        ),
      })),
    },
  }
}

/**
 * Every fragment pair meeting at field boundaries, then seeded random proposals: half drawn only
 * from fragments that are not refused alone, half from all of them.
 */
function* sensitiveContentCorpus(): Generator<ProviderProposal> {
  const plain = {
    fragments: [
      "x",
      " ",
      ":",
      "/",
      "\\",
      "\n",
      "confirmed",
      "solutions",
      "withheld",
      "evalset",
      "evalset/",
      "/evalset",
      "e\u{301}",
      "\u{301}",
    ],
    labels: ["case", "solutions", "evalset", "-"],
    paths: [NEUTRAL_PATH, "harness/skills/notes/evalset", "harness/skills/notes/confirmed.md"],
  }
  const all = {
    fragments: [
      ...plain.fragments,
      "confirm",
      "CONFIRM",
      "\u{ff43}\u{ff4f}\u{ff4e}\u{ff46}\u{ff49}\u{ff52}\u{ff4d}",
      "con\u{fb01}rm",
      "\u{1d42c}\u{1d428}\u{1d425}\u{1d42e}\u{1d42d}\u{1d422}\u{1d428}\u{1d427}",
      "solution",
      "held out",
      "held-out",
      "heldout",
      "withheld outputs",
      "/evalset/",
      "\\evalset\\",
    ],
    labels: [...plain.labels, "confirm", "confirm-1", "Held_Out", "solution"],
    paths: [...plain.paths, "harness/skills/evalset/SKILL.md", "harness/skills/solution/SKILL.md"],
  }
  const proposal = (fields: {
    path: string
    hypothesis: string
    replacement: string
    benefit: string
    regressions: readonly { risk: string; case_ids: readonly string[] }[]
  }) =>
    ProviderProposalSchema.safeParse({
      ...importedOutput,
      path: fields.path,
      root_cause_hypothesis: fields.hypothesis,
      replacement: fields.replacement,
      prediction: { benefit: fields.benefit, regressions: fields.regressions },
    })
  for (const left of all.fragments)
    for (const right of all.fragments) {
      const parsed = proposal({
        path: NEUTRAL_PATH,
        hypothesis: left,
        replacement: right,
        benefit: `${left}${right}`,
        regressions: [{ risk: `${right}${left}`, case_ids: ["explore:case"] }],
      })
      if (parsed.success) yield parsed.data
    }
  let state = 0x2f6bc3a1
  const random = () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) / 4_294_967_296
  }
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)] as T
  const count = (max: number) => 1 + Math.floor(random() * max)
  for (let index = 0; index < 2_400; index += 1) {
    const source = index % 2 === 0 ? plain : all
    const text = () => Array.from({ length: count(3) }, () => pick(source.fragments)).join("")
    const label = () => Array.from({ length: count(2) }, () => pick(source.labels)).join("")
    const parsed = proposal({
      path: pick(source.paths),
      hypothesis: text(),
      replacement: text(),
      benefit: text(),
      regressions: Array.from({ length: count(3) }, () => ({
        risk: text(),
        case_ids: Array.from({ length: count(3) }, () => `explore:${label()}`),
      })),
    })
    if (parsed.success) yield parsed.data
  }
}
