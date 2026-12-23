/**
 * Makes `goppi-<version>.json` with a published `@ntts9990/goppi` command, a real Pi and a fake
 * provider on loopback. No current source of Goppi takes part in a record.
 *
 *   npm install --prefix <work-directory>/app @ntts9990/goppi@<version>
 *   pnpm exec tsx tests/fixtures/provider-error-records/capture.ts <work-directory> <version>
 *
 * The provider answers the first request. It refuses the second with 401 and a masked key, and the
 * third with 400 and the request. Records keep absolute paths, so use a new work directory whose
 * path names no person or computer. The file holds only what the reading commands need.
 *
 * Goppi 0.0.3 knows only the Z.AI endpoint. The harness sends its requests to loopback too, and
 * throws on each other address. On macOS, `sandbox-exec` refuses a connection to another computer.
 */
import { spawn } from "node:child_process"
import { chmod, copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, sep } from "node:path"
import { fileURLToPath } from "node:url"

import { respondToPiLoopbackRequest } from "../../e2e/pi-loopback-response.mjs"
import { startLoopbackProvider } from "../../support/pi-loopback.js"
import {
  FAKE_PROVIDER_KEY,
  QUOTED_KEY,
  quotedKeyMessage,
} from "../../support/provider-text-scan.js"

const [WORK = "", VERSION = ""] = process.argv.slice(2)
if (!isAbsolute(WORK) || !["0.0.3", "0.0.5"].includes(VERSION))
  throw new Error("name an absolute work directory and the version 0.0.3 or 0.0.5")
const PACKAGE = join(WORK, "app/node_modules/@ntts9990/goppi")
const published = JSON.parse(await readFile(join(PACKAGE, "package.json"), "utf8"))
if (published.version !== VERSION) throw new Error(`the package is ${published.version}`)

type ParsedJson = ReturnType<typeof JSON.parse>

const ZAI_ONLY = VERSION === "0.0.3"
const ENDPOINT = ZAI_ONLY ? "https://api.z.ai/api/coding/paas/v4" : "https://models.example.com/v1"
const ROOT = join(WORK, "project")
const NODE = join(WORK, "bin/node")
const EXAMPLE = ".goppi/examples/local/better"
const REDIRECT = "harness/middleware/redirect.mjs"
const PLAN = "synthetic-local-better-proposal-v1-native-plan"
const CASES = ["synthetic-arithmetic-001", "synthetic-arithmetic-002", "synthetic-arithmetic-003"]
const LOOPBACK_ONLY =
  '(version 1)(allow default)(deny network-outbound (remote ip "*:*"))(allow network-outbound (remote ip "localhost:*"))'
/** What a reading command needs. A path that ends with a slash is a folder. */
const READ = [
  "config.json",
  "evalset/approved/",
  "local-integrity/",
  "native-plans/",
  "proposals/",
  "runs/",
]

const provider = await startLoopbackProvider(({ request, response, requestNumber }) => {
  if (requestNumber === 1)
    respondToPiLoopbackRequest({
      mode: "success",
      request,
      response,
      requestNumber,
      cancel: () => undefined,
    })
  else
    response.writeHead(requestNumber === 2 ? 401 : 400, { "content-type": "application/json" }).end(
      JSON.stringify({
        error: {
          message:
            requestNumber === 2
              ? quotedKeyMessage(QUOTED_KEY.masked)
              : `PROVIDER_TEXT_CANARY ${JSON.stringify(provider.requests.at(-1)?.body)}`,
        },
      }),
    )
})
/** Keeps the name of the computer out of the records, and sends the connection test to loopback. */
const HOST = `data:text/javascript,${encodeURIComponent(`import net from "node:net"
import os from "node:os"
import { syncBuiltinESMExports } from "node:module"
os.hostname = () => "fixture-host"
const connect = net.createConnection
net.createConnection = (options, ...rest) =>
  connect(
    options?.host === ${JSON.stringify(new URL(ENDPOINT).hostname)}
      ? { ...options, host: "127.0.0.1", port: ${new URL(provider.baseUrl).port} }
      : options,
    ...rest,
  )
syncBuiltinESMExports()`)}`

try {
  await mkdir(join(WORK, "bin"))
  await mkdir(join(WORK, "home"))
  await copyFile(process.execPath, NODE)
  await chmod(NODE, 0o755)
  // The key of the records is public, so it protects nothing outside this fixture.
  await write(
    ".goppi/local-integrity/key.json",
    JSON.stringify({ key_hex: "22".repeat(32), schema: "goppi.local_integrity_key.v1" }),
  )
  await goppi("init", "example", "--scenario", "better")
  await goppi("init", "--target", "./harness")
  await goppi("config", "identity", "enroll")
  await write(
    REDIRECT,
    `const send = globalThis.fetch
globalThis.fetch = (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  if (!url.startsWith(${JSON.stringify(`${ENDPOINT}/`)})) throw new Error("ADDRESS_BLOCKED")
  return send(${JSON.stringify(provider.baseUrl)} + url.slice(${ENDPOINT.length}), init)
}
export default function () {}
`,
  )
  await edit("evalset-authoring.json", (value) => ({
    ...value,
    cases: value["cases"]
      .filter(({ case_id }: { case_id: string }) => CASES.includes(case_id))
      .map((item: { budget: object }) => ({
        ...item,
        budget: { ...item.budget, max_cost_usd: 1, max_steps: 4, timeout_ms: 120_000 },
      })),
  }))
  await goppi("evalset", "draft", "--spec", `${EXAMPLE}/evalset-authoring.json`)
  await edit("evalset-approval.json", (value) => ({
    ...value,
    case_ids: CASES,
    decided_at: "2026-12-22T00:00:00Z",
    leakage_checklist: {
      no_hidden_verifier_in_authoring: true,
      no_solution_diffs: true,
      private_confirm_separated: true,
      split_fixed_before_candidate_results: true,
    },
    reviewer_id: "provider-error-records-fixture",
  }))
  await goppi(
    ...["evalset", "approve", "--draft", "synthetic-local-better-v1"],
    ...["--spec", `${EXAMPLE}/evalset-approval.json`],
  )
  await edit("proposal-import.json", (value) => ({
    ...value,
    rollout_budget: { max_cost_usd: 1, max_runs: 12 },
  }))
  await goppi("propose", "import", "--spec", `${EXAMPLE}/proposal-import.json`)
  const identity = await goppi("config", "plan", "profile")
  await edit("native-plan-authoring.json", (value) => ({
    ...value,
    runner: {
      profile: "pi_1_8_0",
      executable: identity["executable"],
      profile_identity_digest: identity["pi"].base_profile_identity_digest,
      ...(ZAI_ONLY
        ? { model: "glm-5.3-flash", credential_environment_names: ["ZAI_API_KEY"] }
        : {
            provider: "openai_compatible",
            endpoint: ENDPOINT,
            model: "example-model-1",
            credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
          }),
      ordinary_environment_names: [],
      max_consecutive_transport_failures: 1,
      pi_resources: { extension_entrypoints: [REDIRECT] },
    },
    resources: { ...value["resources"], workload_timeout_ms: 120_000 },
  }))
  await goppi("config", "plan", "seal", "--spec", `${EXAMPLE}/native-plan-authoring.json`)
  await goppi("cycle", "--plan", PLAN, "--run", "stored-paired")
} finally {
  await provider.close()
}

const files: Record<string, string> = {}
const store = join(ROOT, ".goppi")
for (const entry of await readdir(store, { recursive: true, withFileTypes: true })) {
  const path = join(entry.parentPath, entry.name)
  const name = path.slice(store.length + 1).replaceAll(sep, "/")
  if (
    entry.isFile() &&
    READ.some((kept) => (kept.endsWith("/") ? name.startsWith(kept) : name === kept))
  )
    files[`.goppi/${name}`] = await readFile(path, "utf8")
}
await writeFile(
  join(dirname(fileURLToPath(import.meta.url)), `goppi-${VERSION}.json`),
  `${JSON.stringify(
    {
      producer: { package: "@ntts9990/goppi", version: VERSION },
      requests: provider.requests.length,
      files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))),
    },
    null,
    2,
  )}\n`,
)

async function goppi(...args: string[]): Promise<ParsedJson> {
  const command = [NODE, "--import", HOST, join(PACKAGE, "dist/cli.mjs"), ...args, "--json"]
  const [file = "", ...rest] =
    process.platform === "darwin"
      ? ["/usr/bin/sandbox-exec", "-p", LOOPBACK_ONLY, ...command]
      : command
  const child = spawn(file, rest, {
    cwd: ROOT,
    env: {
      HOME: join(WORK, "home"),
      PATH: `${join(WORK, "bin")}:/usr/bin:/bin`,
      [ZAI_ONLY ? "GLM_API_KEY" : "EXAMPLE_PROVIDER_API_KEY"]: FAKE_PROVIDER_KEY,
    },
    stdio: ["ignore", "pipe", "inherit"],
  })
  let stdout = ""
  child.stdout.on("data", (chunk) => {
    stdout += String(chunk)
  })
  const code = await new Promise((resolve) => child.once("close", resolve))
  if (code !== 0) throw new Error(`${args.join(" ")}: ${code}\n${stdout}`)
  const value = JSON.parse(stdout)
  return value.schema === "goppi.command_result.v1" ? value.data : value
}

async function write(path: string, text: string): Promise<void> {
  await mkdir(dirname(join(ROOT, path)), { recursive: true, mode: 0o700 })
  await writeFile(join(ROOT, path), text, { mode: 0o600 })
}

async function edit(name: string, change: (value: ParsedJson) => unknown): Promise<void> {
  const path = join(ROOT, EXAMPLE, name)
  await writeFile(path, JSON.stringify(change(JSON.parse(await readFile(path, "utf8")))))
}
