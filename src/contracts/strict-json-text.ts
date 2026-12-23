export const MAX_VERIFIER_EXPECTED_BYTES = 1_048_576

/** Called only after JSON.parse succeeds; detects duplicate keys under the caller's key policy. */
export function hasDuplicateJsonKey(
  text: string,
  normalizeKey: (key: string) => string = (key) => key,
): boolean {
  const frames: (Set<string> | null)[] = []
  let expectKey = false
  let index = 0
  while (index < text.length) {
    const char = text[index]
    if (char === '"') {
      const end = jsonStringEnd(text, index)
      const frame = frames.at(-1)
      if (expectKey && frame instanceof Set) {
        const key = normalizeKey(JSON.parse(text.slice(index, end)) as string)
        if (frame.has(key)) return true
        frame.add(key)
        expectKey = false
      }
      index = end
      continue
    }
    if (char === "{") {
      frames.push(new Set())
      expectKey = true
    } else if (char === "[") {
      frames.push(null)
      expectKey = false
    } else if (char === "}" || char === "]") {
      frames.pop()
      expectKey = false
    } else if (char === ",") {
      expectKey = frames.at(-1) instanceof Set
    }
    index += 1
  }
  return false
}

function jsonStringEnd(text: string, start: number): number {
  let cursor = start + 1
  while (cursor < text.length && text[cursor] !== '"') cursor += text[cursor] === "\\" ? 2 : 1
  return cursor + 1
}
