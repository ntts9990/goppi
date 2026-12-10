/**
 * Numbered step lines for a long CLI composite (`[1/7] init project`). The caller decides whether
 * they are shown and where, so a JSON result on standard output stays one machine-readable line.
 */

export type ProgressPrinter = Readonly<{
  /** Prints a free line, such as a heading, when enabled. */
  line: (text: string) => void
  /** Prints `[n/total] label` when enabled. */
  step: (index: number, label: string) => void
}>

export function createProgressPrinter(
  input: Readonly<{ total: number; enabled: boolean; write: (text: string) => void }>,
): ProgressPrinter {
  const line = (text: string) => {
    if (input.enabled) input.write(`${text}\n`)
  }
  return {
    line,
    step: (index, label) => line(`[${index}/${input.total}] ${label}`),
  }
}
