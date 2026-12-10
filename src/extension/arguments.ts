/** Parses literal option/value text. This never invokes a shell or expands text. */
export function tokenizeExtensionArguments(input: string): readonly string[] {
  const tokens: string[] = []
  let token = ""
  let quote = 0
  let escaped = false
  let started = false
  let protectedText = false
  const finish = () => {
    if (!started) return
    if (!protectedText && /^(?:\||\|\||&|&&|;|<|>|<<|>>)$/u.test(token))
      throw new Error("EXTENSION_ARGUMENTS_INVALID")
    tokens.push(token)
    token = ""
    started = false
    protectedText = false
  }
  for (const character of input) {
    const code = character.charCodeAt(0)
    if ((code < 32 && code !== 9) || code === 127) throw new Error("EXTENSION_ARGUMENTS_INVALID")
    if (escaped) {
      token += character
      escaped = false
      continue
    }
    if (code === 92 && quote !== 39) {
      escaped = true
      started = true
      protectedText = true
      continue
    }
    if (quote !== 0) {
      if (code === quote) quote = 0
      else token += character
      continue
    }
    if (code === 34 || code === 39) {
      quote = code
      started = true
      protectedText = true
    } else if (/\s/u.test(character)) finish()
    else {
      started = true
      token += character
    }
  }
  if (quote !== 0 || escaped) throw new Error("EXTENSION_ARGUMENTS_INVALID")
  finish()
  return tokens
}
