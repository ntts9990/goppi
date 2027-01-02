/**
 * True when `output` is the expected answer and nothing else.
 *
 * The rule accepts the same answer in another form: white space or bold marks around it, a final
 * period, upper or lower case, parentheses around an option letter, and other white space next to
 * the commas of a list. An explanation or a second answer makes a different text, so it fails.
 *
 * The function uses no name from outside its body. So `String(grade)` is a complete function that
 * the CommonJS verifier script can hold.
 */
export function grade(output, expected) {
  const answer = (text) =>
    text
      .trim()
      .replace(/\.$/, "")
      .replace(/^(\*\*|__)(.+)\1$/s, "$2")
      .replace(/\.$/, "")
      .split(",")
      .map((part) => part.trim())
      .join(",")
      .replace(/^\(([a-z])\)$/i, "$1")
      .toLowerCase()
  return answer(output) === answer(expected)
}
