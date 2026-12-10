import { ProposalError } from "./errors.js"

export type EvolveBlockEdit = Readonly<{
  readonly path: string
  readonly content: string
  readonly startMarker: string
  readonly endMarker: string
  readonly replacement: string
}>

export type GeneratedEdit = Readonly<{
  readonly afterContent: string
  readonly unifiedDiff: string
}>

export function generateEvolveBlockEdit(edit: EvolveBlockEdit): GeneratedEdit {
  const lines = edit.content.split("\n")
  const startIndexes = matchingIndexes(lines, edit.startMarker)
  const endIndexes = matchingIndexes(lines, edit.endMarker)
  if (startIndexes.length !== 1 || endIndexes.length !== 1) {
    throw new ProposalError("EVOLVE_BLOCK_INVALID", "markers must each occur exactly once")
  }
  const start = startIndexes[0]
  const end = endIndexes[0]
  if (start === undefined || end === undefined || start >= end) {
    throw new ProposalError("EVOLVE_BLOCK_INVALID", "marker order is invalid")
  }
  if (edit.replacement.includes(edit.startMarker) || edit.replacement.includes(edit.endMarker)) {
    throw new ProposalError("EVOLVE_BLOCK_INVALID", "replacement cannot contain evolve markers")
  }
  const replacementLines = edit.replacement.split("\n")
  const oldBlock = lines.slice(start + 1, end)
  const afterLines = [...lines.slice(0, start + 1), ...replacementLines, ...lines.slice(end)]
  const hunk = [
    `@@ -${start + 1},${end - start + 1} +${start + 1},${replacementLines.length + 2} @@`,
    ` ${edit.startMarker}`,
    ...oldBlock.map((line) => `-${line}`),
    ...replacementLines.map((line) => `+${line}`),
    ` ${edit.endMarker}`,
  ]
  return {
    afterContent: afterLines.join("\n"),
    unifiedDiff: [`--- a/${edit.path}`, `+++ b/${edit.path}`, ...hunk, ""].join("\n"),
  }
}

function matchingIndexes(lines: readonly string[], marker: string): readonly number[] {
  return lines.flatMap((line, index) => (line === marker ? [index] : []))
}
