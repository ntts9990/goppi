import type { Unit } from "./campaign-plan.js"
import { digestOf } from "./digest.js"
import { openFakeModel } from "./fake-model.js"
import { createGoppiProvider, type GoppiProviderInput } from "./goppi-provider.js"
import type { UnitReport } from "./provider.js"

/**
 * The identifier of a session, which goppi puts into the path of its work directory. A goppi after
 * 0.0.5 puts a shorter one below the directory of the user.
 */
const IDENTIFIER = /[0-9a-f]{64}|(?<=\/goppi-\d+\/)[0-9a-f]{16}(?=\/)/g
/** Words that would tell the model which arm it is in. */
const TELLING_WORDS = ["arm", "baseline", "candidate", "incumbent", "first", "second"]

/**
 * Runs one bundle, arm `a` and then arm `b`, against a fake model, and compares what the model got.
 * The two arms have the same condition only when nothing but the identifier is different. Every
 * request must also have the same system text, and the text of its task as the only other text. So
 * no request can hold the expected answer.
 */
export async function checkRequests(
  provider: Omit<GoppiProviderInput, "upstreamPort" | "authorizedBy">,
  unit: Unit,
  signal: AbortSignal,
) {
  const received: string[] = []
  const fake = await openFakeModel({
    model: provider.project.rule.model,
    respond: (_question, request) => {
      received.push(request)
      return { text: "an answer" }
    },
  })
  try {
    const approval = "no approval, a fake model"
    const input = { ...provider, upstreamPort: fake.port, authorizedBy: approval }
    const { prepare, run } = createGoppiProvider(input)
    const arms: string[][] = []
    for (const [index, arm] of ["a", "b"].entries()) {
      const armRun = { ...unit, index: index + 1, arm }
      await prepare(armRun, signal)
      requireComplete(await run(armRun, signal))
      arms.push(received.splice(0))
    }
    const [a = [], b = []] = arms
    return compareRequests(provider.project.tasks, [a, b])
  } finally {
    await fake.close()
  }
}

function requireComplete({ violation, early_end }: UnitReport): void {
  if (violation !== null || early_end !== null)
    throw new Error(`REQUESTS_INCOMPLETE: ${violation?.detail ?? early_end?.detail}`)
}

/** Compares the requests of two arm runs that had the same tasks in the same order. */
export function compareRequests(
  tasks: readonly Readonly<{ id: string; instruction: string }>[],
  arms: readonly [readonly string[], readonly string[]],
) {
  const [a, b] = arms.map((requests) =>
    requests.map((request) => request.replace(IDENTIFIER, "<identifier>")),
  )
  const all = [...(a ?? []), ...(b ?? [])]
  const systemTexts = [...new Set(all.map((request) => messagesOf(request)[0]?.text ?? ""))]
  const words: readonly string[] =
    systemTexts
      .join("\n")
      .toLowerCase()
      .match(/[a-z]+/g) ?? []
  const compared = tasks.map(({ id, instruction }, index) => {
    const request = a?.[index] ?? ""
    const [system, user, ...more] = messagesOf(request)
    const asked = system?.role === "system" && user?.role === "user" && user.text === instruction
    return {
      task_id: id,
      same: request === b?.[index] && asked && more.length === 0,
      request_sha256: digestOf(request),
    }
  })
  const found = TELLING_WORDS.filter((word) => words.includes(word))
  return {
    requests_for_each_arm: arms.map((requests) => requests.length),
    same_condition:
      compared.every(({ same }) => same) &&
      all.length === 2 * tasks.length &&
      systemTexts.length === 1 &&
      found.length === 0,
    tasks: compared,
    system_texts: systemTexts.map(digestOf),
    paths: [...new Set(systemTexts.join("\n").match(/(?<![\w.<])\/[\w@+.<>/-]+/g))],
    telling_words: { searched: TELLING_WORDS, found },
  }
}

/** The messages of a request. Pi sends a text as a string or as a list of parts. */
function messagesOf(request: string): { role: string; text: string }[] {
  if (request === "") return []
  const { messages } = JSON.parse(request) as {
    messages: { role: string; content: string | { text?: string }[] }[]
  }
  return messages.map(({ role, content }) => ({
    role,
    text: typeof content === "string" ? content : content.map(({ text }) => text ?? "").join(""),
  }))
}
