// Synthetic dump tool output, as the leak scan's dump view reads it.

/** `xxd`'s default lines: an offset, eight groups of two bytes, the printable bytes. */
export function xxd(data: Buffer): string {
  return dumpLines(data, (line, offset) => {
    const groups = (line.toString("hex").match(/.{1,4}/gu) ?? []).join(" ")
    return `${offset.toString(16).padStart(8, "0")}: ${groups.padEnd(39)}  ${printable(line)}`
  })
}

/** `hexdump -C` lines: an offset, sixteen spaced bytes in two halves, the printable bytes. */
export function hexdumpCanonical(data: Buffer): string {
  return dumpLines(data, (line, offset) => {
    const pairs = line.toString("hex").match(/../gu) ?? []
    const halves = `${pairs.slice(0, 8).join(" ")}  ${pairs.slice(8).join(" ")}`
    return `${offset.toString(16).padStart(8, "0")}  ${halves.padEnd(48)}  |${printable(line)}|`
  })
}

/** `od -tx1` or `od -c` lines: an octal offset and each byte as hex or as a character. */
export function od(data: Buffer, type: "x1" | "c"): string {
  return dumpLines(data, (line, offset) => {
    const cells = [...line].map((byte) =>
      type === "x1"
        ? byte.toString(16).padStart(2, "0").padStart(4)
        : (byte === 0x0a ? "\\n" : String.fromCharCode(byte)).padStart(4),
    )
    return `${offset.toString(8).padStart(7, "0")}${cells.join("")}`
  })
}

function dumpLines(data: Buffer, line: (bytes: Buffer, offset: number) => string): string {
  const lines: string[] = []
  for (let offset = 0; offset < data.length; offset += 16)
    lines.push(line(data.subarray(offset, offset + 16), offset))
  return `${lines.join("\n")}\n`
}

function printable(line: Buffer): string {
  return [...line]
    .map((byte) => (byte >= 0x20 && byte < 0x7f ? String.fromCharCode(byte) : "."))
    .join("")
}
