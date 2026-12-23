/** A progress line is short. A longer line is output, so no more than this waits for its end. */
export const DROPPABLE_LINE_MAX_BYTES = 4_096

const NEWLINE = 0x0a

export type OutputLineFilter = Readonly<{
  /** The bytes to keep of the output so far that no earlier call gave. */
  push: (chunk: Buffer) => Buffer
  /** The start of a last line that never ended. It is output. */
  end: () => Buffer
}>

/**
 * Takes whole lines out of a stream before anything counts, stores or reads them. Every other byte
 * stays, in its order. Only the unfinished last line waits, and only while it is short enough to be
 * dropped.
 */
export function createOutputLineFilter(drops: (line: string) => boolean): OutputLineFilter {
  let pending = Buffer.alloc(0)
  /** The start of this line was given already, because the line is too long to be dropped. */
  let passing = false
  const end = (): Buffer => {
    const rest = pending
    pending = Buffer.alloc(0)
    return rest
  }
  return Object.freeze({
    end,
    push: (chunk) => {
      const kept: Buffer[] = []
      let bytes = Buffer.concat([end(), chunk])
      while (bytes.length > 0) {
        const newline = bytes.indexOf(NEWLINE)
        const line = newline === -1 ? bytes : bytes.subarray(0, newline + 1)
        const droppable = !passing && line.length <= DROPPABLE_LINE_MAX_BYTES
        if (newline === -1 && droppable) {
          pending = Buffer.from(line)
          break
        }
        // Only the caller's test of the line reads this text, so no byte of the output changes.
        if (!droppable || !drops(line.toString("latin1"))) kept.push(line)
        passing = newline === -1
        bytes = bytes.subarray(line.length)
      }
      return Buffer.concat(kept)
    },
  })
}
