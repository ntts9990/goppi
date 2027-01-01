import { createHash } from "node:crypto"
import { readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { renderBaselineDiscovery } from "../../../src/application/baseline-discovery/presentation.js"
import { inspectBaselineDiscovery } from "../../../src/application/baseline-discovery/service.js"
import type { PiDeclaredModel } from "../../../src/contracts/pi-declared-model.js"
import { type FakeProviderRequest, toolResultCount } from "../../support/fake-openai-provider.js"
import { grayPng } from "../../support/png.js"
import { EXAMPLE_CREDENTIAL_ENV } from "../../support/provider-selection.js"
import {
  type FakeProviderProject,
  fakeProviderProject,
  prepareBaseline,
} from "./fake-provider-project.js"

export const NOT_SENT = "(tool image omitted: model does not support images)"
const SMALL = grayPng(8, 8)
const LATE = grayPng(9, 9)
const WIDE = grayPng(2100, 20)
/** After Pi made it smaller, its text form in the events of Pi is larger than the stdout limit. */
const LARGE = grayPng(3000, 1000)
/** Names that no record of Goppi uses by itself. */
export const FILES = {
  small: ["private-chart-7431.png", SMALL],
  wide: ["private-plan-9052.png", WIDE],
  late: ["private-late-5180.png", LATE],
  large: ["private-map-3318.png", LARGE],
  words: ["note-placeholder.txt", NOT_SENT],
  resized: ["note-resized.txt", "[Image: original 3000x1000, displayed at 2000x667. Multiply.]"],
  broken: ["private-broken-6627.png", SMALL.subarray(0, 40)],
} as const
type File = keyof typeof FILES

/** A real Pi opens the files of `opens`, one in each response, and then gives its answer. */
export async function imageProject(
  input: Readonly<{
    exploreCases: number
    opens: (request: FakeProviderRequest) => readonly File[]
    extension?: string | undefined
    /** The model that the plan declares. The default states no input types. */
    declaredModel?: PiDeclaredModel
    endpoint?: string
    costCapUsd?: number
    /** One run of each case, and an improvement rule that three pairs can meet. */
    threePairsRule?: boolean
    provider?: Partial<Parameters<typeof fakeProviderProject>[0]["provider"]>
    onCleanup: (cleanup: () => Promise<void>) => void
  }>,
): Promise<FakeProviderProject> {
  let root = ""
  const next = (request: FakeProviderRequest) => input.opens(request)[toolResultCount(request)]
  const { finish } = input.provider ?? {}
  const setup = await fakeProviderProject({
    provider: {
      usage: () => ({ prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 }),
      readPath: (request) => {
        const file = next(request)
        return file === undefined ? undefined : join(root, FILES[file][0])
      },
      ...input.provider,
      // The answer after the last file can end in another way.
      finish: (request) =>
        next(request) === undefined ? (finish?.(request) ?? "stop") : "tool_calls",
    },
    costCapUsd: input.costCapUsd ?? 1,
    exploreCases: input.exploreCases,
    ...(input.threePairsRule === undefined ? {} : { threePairsRule: input.threePairsRule }),
    ...(input.endpoint === undefined ? {} : { endpoint: input.endpoint }),
    ...(input.declaredModel !== undefined
      ? { runner: { declared_model: input.declaredModel } }
      : input.endpoint !== undefined
        ? { runner: { declared_model: undefined } }
        : {}),
    ...(input.extension === undefined ? {} : { extension: input.extension }),
    onCleanup: input.onCleanup,
  })
  root = setup.root
  for (const [name, content] of Object.values(FILES)) await writeFile(join(root, name), content)
  return setup
}

export async function baseline(setup: FakeProviderProject) {
  const result = await (await prepareBaseline(setup, "audit_private")).execute()
  const view = await inspectBaselineDiscovery({ projectRoot: setup.root, alias: result.alias })
  return { result, view, text: renderBaselineDiscovery(view) ?? "" }
}

/** Gives each case the files of its place in the order of the first requests. */
export function byCase(files: readonly (readonly File[])[]) {
  const seen: string[] = []
  return ({ body }: FakeProviderRequest): readonly File[] => {
    const name =
      /synthetic-arithmetic-\d{3}/u.exec(JSON.stringify(body["messages"] ?? body["input"]))?.[0] ??
      ""
    if (!seen.includes(name)) seen.push(name)
    return files[seen.indexOf(name)] ?? []
  }
}

export async function readFiles(root: string): Promise<ReadonlyMap<string, string>> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  const files = entries.filter((entry) => entry.isFile())
  return new Map(
    await Promise.all(
      files.map(async (file) => {
        const path = join(file.parentPath, file.name)
        return [path.slice(root.length + 1), await readFile(path, "latin1")] as const
      }),
    ),
  )
}

/** The name, the bytes and the digest of an image that a record, a screen or an export must not hold. */
export function imageTraces(text: string): readonly string[] {
  return [FILES.small, FILES.wide, FILES.late, FILES.large, FILES.broken].flatMap(([name, bytes]) =>
    [
      name,
      bytes.toString("base64").slice(0, 60),
      createHash("sha256").update(bytes).digest("hex"),
    ].filter((trace) => text.includes(trace)),
  )
}

/**
 * An extension that declares the model of the plan again, now as a model that accepts images. `when`
 * is the code that calls `acceptImages(ctx)` at some time.
 */
export function imageModelExtension(when: string): string {
  return `import { readFileSync } from "node:fs"
const acceptImages = (pi, { model }) =>
  pi.registerProvider(model.provider, {
    baseUrl: model.baseUrl,
    apiKey: "$${EXAMPLE_CREDENTIAL_ENV}",
    api: model.api,
    models: [{ ...model, input: ["text", "image"] }],
  })
export default function (pi) {
${when}
}
`
}

/** The bytes of each image in the last request of each attempt, which holds the complete conversation. */
export function sentImages(requests: readonly FakeProviderRequest[]): readonly Buffer[] {
  return requests
    .filter((_request, index) => {
      const next = requests[index + 1]
      return next === undefined || toolResultCount(next) === 0
    })
    .flatMap(requestImages)
}

/** Both APIs give an image as a data URL: in `image_url` or, for Chat Completions, in its `url`. */
export function requestImages({ body }: FakeProviderRequest): readonly Buffer[] {
  return [...JSON.stringify(body).matchAll(/"data:image\/[a-z]+;base64,([^"]*)"/gu)].map(
    ([, data]) => Buffer.from(data ?? "", "base64"),
  )
}
