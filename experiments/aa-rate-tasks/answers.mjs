// Calculates the answer of a question from its text, without the label of the source. A text that
// a rule does not cover is an error, because a guess could hide a wrong label.

function match(text, pattern) {
  const found = pattern.exec(text)
  if (found === null) throw new Error(`${pattern} does not match: ${text}`)
  return found
}

/** The text before the options, and the options as pairs of a letter and a text. */
function splitOptions(text) {
  const [, question, list] = match(text, /^(.*)\nOptions:\n(.*)$/s)
  return {
    question,
    options: list.split("\n").map((line) => match(line, /^\(([A-G])\) (.+)$/).slice(1)),
  }
}

function onlyLetter(options, isCorrect) {
  const letters = options.filter(([, option]) => isCorrect(option)).map(([letter]) => letter)
  if (letters.length !== 1) throw new Error(`${letters.length} options are correct, not one`)
  return letters[0]
}

/** Goes back through the swaps, from the person in the question to the first owner. */
function tracking(text) {
  const { question, options } = splitOptions(text)
  const swaps = [
    ...question.matchAll(/(?:First|Then|Finally), (\w+) and (\w+) (?:swap|switch|trade) /g),
  ]
  let [, person] = match(
    question,
    /At the end of the \w+, (\w+) (?:has|has the|is playing|is dancing with)$/,
  )
  for (const [, one, other] of swaps.reverse()) {
    if (person === one) person = other
    else if (person === other) person = one
  }
  const [start] = question.split("\n")
  const first = ["has a", "has an", "gets", "is playing", "is dancing with"]
  return onlyLetter(options, (option) =>
    first.some((verb) =>
      [",", "."].some((end) => start.includes(`${person} ${verb} ${option}${end}`)),
    ),
  )
}

const RANKS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh"]

/** Each order of the numbers 1 to `count`. */
function orders(count) {
  if (count === 0) return [[]]
  return orders(count - 1).flatMap((order) =>
    Array.from({ length: count }, (_, at) => order.toSpliced(at, 0, count)),
  )
}

/** Tries each order of the objects. Place 1 is the leftmost, oldest, cheapest or first one. */
function ordering(text) {
  const { question, options } = splitOptions(text)
  const [, introduction, facts] = match(question, / within each paragraph\. ([^.]+)\. (.+)\.$/s)
  const objects = match(introduction, /: (.+)$/)[1]
    .split(/, (?:and )?/)
    .map((object) => object.replace(/^an? /, ""))
  const object = (name) => {
    const index = objects.indexOf(name.replace(/^the /i, ""))
    if (index === -1) throw new Error(`${name} is not an object of: ${introduction}`)
    return index
  }
  const place = (name) => {
    if (RANKS.includes(name)) return RANKS.indexOf(name) + 1
    const [, rank = "first", end] = match(
      name,
      /^(?:the )?(?:(\w+)(?:-to-| from the |-))?(leftmost|left|oldest|cheapest|rightmost|right|newest|most expensive|last)$/,
    )
    const number = RANKS.indexOf(rank) + 1
    if (number === 0) throw new Error(`${rank} is not a rank: ${name}`)
    return /^(?:left|oldest|cheapest)/.test(end) ? number : objects.length + 1 - number
  }
  const rule = (sentence) => {
    const relation =
      /^(.+?) (?:is|are|finished) (?:to the )?(left of|right of|older than|newer than|less expensive than|more expensive than|above|below) (.+)$/.exec(
        sentence,
      )
    if (relation !== null) {
      const [one, other] = [object(relation[1]), object(relation[3])]
      return /^(?:left|older|less|above)/.test(relation[2])
        ? (order) => order[one] < order[other]
        : (order) => order[one] > order[other]
    }
    const [, name, position] = match(sentence, /^(.+?) (?:is|are|finished) (.+)$/)
    const [one, number] = [object(name), place(position)]
    return (order) => order[one] === number
  }
  const rules = facts.split(". ").map(rule)
  const possible = orders(objects.length).filter((order) => rules.every((holds) => holds(order)))
  if (possible.length === 0) throw new Error(`no order is possible: ${question}`)
  return onlyLetter(options, (option) => possible.every(rule(option)))
}

const NUMBERS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"]
const KINDS = {
  objects: /./,
  fruits: /^(?:apple|banana|blackberr|grape|nectarine|orange|peach|plum|raspberr|strawberr)/,
  vegetables:
    /^(?:(?:head|stalk)s? of |lettuce head|broccoli|cabbage|carrot|cauliflower|celery|garlic|onion|potato|yam)/,
  animals:
    /^(?:bear|cat|chicken|cow|dog|donkey|duck|fish|frog|goat|mouse|mice|pig|rabbit|snail|snake)s?$/,
  "musical instruments": /^(?:accordion|clarinet|drum|flute|piano|trombone|trumpet|violin)s?$/,
}

function counting(text) {
  const [, list, kind] = match(text, /^I have (.+)\. How many (.+) do I have\?$/)
  let total = 0
  for (const item of list.split(/, (?:and )?| and /)) {
    const [, amount, name] = match(item, /^(\w+) (.+)$/)
    const number = /^an?$/.test(amount) ? 1 : NUMBERS.indexOf(amount)
    if (number < 1) throw new Error(`${amount} is not a number`)
    if (KINDS[kind].test(name)) total += number
  }
  return String(total)
}

function navigate(text) {
  const [, steps] = match(text, / starting point\? (.+)\.\nOptions:\n- Yes\n- No$/)
  let [x, y] = [0, 0]
  let [aheadX, aheadY] = [0, 1]
  for (const step of steps.split(". ")) {
    if (step === "Turn left") [aheadX, aheadY] = [-aheadY, aheadX]
    else if (step === "Turn right") [aheadX, aheadY] = [aheadY, -aheadX]
    else if (step === "Turn around") [aheadX, aheadY] = [-aheadX, -aheadY]
    else if (step !== "Always face forward") {
      const [, count, side = "forward"] = match(
        step,
        /^Take (\d+) steps?(?: (forward|backward|left|right))?$/,
      )
      const [ahead, right] = { forward: [1, 0], backward: [-1, 0], left: [0, -1], right: [0, 1] }[
        side
      ]
      x += count * (ahead * aheadX + right * aheadY)
      y += count * (ahead * aheadY - right * aheadX)
    }
  }
  return x === 0 && y === 0 ? "yes" : "no"
}

/** Each "lies" in the chain changes the answer from yes to no, or from no to yes. */
function truthChain(text) {
  const [first, ...statements] = match(text, /^Question: (.+)$/)[1].split(/(?<=\.) /)
  const question = statements.pop()
  let [, speaker, claim] = match(first, /^(\w+) (tells the truth|lies)\.$/)
  let lies = claim === "lies" ? 1 : 0
  for (const statement of statements) {
    const found = match(statement, /^(\w+) says (\w+) (tells the truth|lies)\.$/)
    if (found[2] !== speaker) throw new Error(`not about ${speaker}: ${statement}`)
    ;[, speaker, , claim] = found
    if (claim === "lies") lies += 1
  }
  if (question !== `Does ${speaker} tell the truth?`)
    throw new Error(`not about ${speaker}: ${question}`)
  return lies % 2 === 0 ? "yes" : "no"
}

function multiplication(text) {
  const [, one, other] = match(text, /^What is (\d+) times (\d+)\?$/)
  return String(BigInt(one) * BigInt(other))
}

function sorting(text) {
  const [, words] = match(text, /^Sort the following words alphabetically: List: (.+)$/)
  return words.split(" ").sort().join(", ")
}

/** The calculation of each task family. It gives the answer in the form of `expected`. */
export const ANSWERS = {
  tracking,
  ordering,
  counting,
  navigate,
  "truth-chain": truthChain,
  multiplication,
  sorting,
}
