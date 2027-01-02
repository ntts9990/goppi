// The offline half of the exchange contract lock: the contract lists the exact bytes of its files,
// and goppi stays red until eosa has accepted those bytes. docs/EXCHANGE_CONTRACT.md has the steps.
import assert from "node:assert/strict"
import { appendFile, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"

import { acceptedEosaCommit, runExchangeContract } from "../../scripts/exchange-contract.mjs"

const fixturesRoot = fileURLToPath(new URL("../../fixtures", import.meta.url))
const contractBytes = await readFile(join(fixturesRoot, "exchange-contract/contract.json"))
const contract = JSON.parse(contractBytes)
const roots = []
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))))

async function run(mode, root, network) {
  const lines = []
  const exit = await runExchangeContract(mode, {
    fixturesRoot: root,
    network,
    write: (line) => lines.push(line),
  })
  return { exit, lines }
}

/** Run the online check with a fake clock. Each answer is a response, or an error to throw. */
async function runOnline(answers, { requestMs = 0 } = {}) {
  const waits = []
  let requests = 0
  let time = Date.parse("2026-12-22T00:00:00Z")
  const { exit, lines } = await run("check-eosa", fixturesRoot, {
    now: () => time,
    wait: async (milliseconds) => {
      waits.push(milliseconds)
      time += milliseconds
    },
    fetchImplementation: async (_url, options) => {
      assert.equal(options.redirect, "error")
      const answer = answers[Math.min(requests, answers.length - 1)]
      requests += 1
      time += requestMs
      if (answer instanceof Error) throw answer
      return answer()
    },
  })
  return { exit, problem: lines[0], waits, requests }
}

const status = (code, headers) => () => new Response("", { status: code, headers })

async function copyOfFixtures() {
  const root = await mkdtemp(join(tmpdir(), "goppi-exchange-contract-"))
  roots.push(root)
  const directories = new Set(["exchange-contract", ...Object.keys(contract.files).map(dirname)])
  for (const directory of directories)
    await cp(join(fixturesRoot, directory), join(root, directory), { recursive: true })
  return root
}

test("the contract lists its exact files, and eosa accepted these bytes", async () => {
  const { exit, lines } = await run("check", fixturesRoot)
  assert.deepEqual({ exit, problems: lines.slice(0, -1) }, { exit: 0, problems: [] })
})

test("the document lists the contract version, each format and each schema digest", async () => {
  const document = await readFile(
    new URL("../../docs/EXCHANGE_CONTRACT.md", import.meta.url),
    "utf8",
  )
  assert.ok(document.includes(`Contract version: \`${contract.contract_version}\`.`))
  for (const { id } of contract.formats) assert.ok(document.includes(`| \`${id}\` |`), id)
  for (const [path, { owner }] of Object.entries(contract.schemas)) {
    const digest = contract.files[path].sha256.slice("sha256:".length)
    assert.ok(document.includes(`| \`${path}\` | ${owner} | \`${digest}\` |`), path)
  }
})

test("a changed goppi format fails until eosa accepts the new contract", async () => {
  const root = await copyOfFixtures()
  const schema = "exchange-contract/schemas/goppi.paired_run_exchange.v2.schema.json"
  await appendFile(join(root, schema), " ")
  assert.deepEqual((await run("check", root)).lines.slice(0, -1), [
    `exchange contract: ${schema}: bytes differ from the contract`,
  ])
  // A new contract digest does not help: the recorded eosa acceptance names the old one.
  assert.equal((await run("write", root)).exit, 0)
  const { exit, lines } = await run("check", root)
  assert.equal(exit, 1)
  assert.match(lines[0], /^exchange contract: eosa accepted contract sha256:[0-9a-f]{64}, not /)
  assert.equal(lines.length, 2)
})

test("added, removed and unlisted files fail", async () => {
  const root = await copyOfFixtures()
  const examples = "exchange-contract/examples"
  await rm(join(root, examples, "evalset-authoring-exchange.v1/pending/generation.json"))
  await writeFile(join(root, examples, "note.txt"), "unlisted\n")
  assert.deepEqual((await run("check", root)).lines.slice(0, -1).sort(), [
    `exchange contract: ${examples}/evalset-authoring-exchange.v1/pending/generation.json: missing`,
    `exchange contract: ${examples}/evalset-authoring-exchange.v1/pending/generation.json: no format uses this file`,
    `exchange contract: ${examples}/note.txt: not in the contract`,
  ])
})

test("writing an unchanged contract keeps its bytes", async () => {
  const root = await copyOfFixtures()
  await run("write", root)
  assert.deepEqual(await readFile(join(root, "exchange-contract/contract.json")), contractBytes)
})

test("the online check reads the recorded eosa commit and compares its bytes", async () => {
  const acceptance = JSON.parse(
    await readFile(join(fixturesRoot, "exchange-contract/eosa-acceptance.json"), "utf8"),
  )
  const urls = []
  const same = await run("check-eosa", fixturesRoot, {
    fetchImplementation: async (url) => {
      urls.push(url)
      return new Response(contractBytes)
    },
  })
  assert.equal(same.exit, 0)
  assert.deepEqual(urls, [
    `https://raw.githubusercontent.com/ntts9990/eosa/${acceptance.commit}/${acceptance.path}`,
  ])
  const changed = await runOnline([() => new Response("{}")])
  assert.deepEqual({ exit: changed.exit, requests: changed.requests }, { exit: 1, requests: 1 })
  assert.match(changed.problem, /contract\.json has sha256:[0-9a-f]{64}, not sha256:/)
})

test("the online check passes after a short network failure", async () => {
  const { exit, waits } = await runOnline([
    new Error("connection reset"),
    status(503),
    status(429),
    () => new Response(contractBytes),
  ])
  assert.deepEqual({ exit, waits }, { exit: 0, waits: [5_000, 15_000, 30_000] })
})

test("the online check stops after four requests", async () => {
  const { exit, problem, waits, requests } = await runOnline([status(503)])
  assert.deepEqual({ exit, requests }, { exit: 1, requests: 4 })
  assert.deepEqual(waits, [5_000, 15_000, 30_000])
  assert.match(problem, /cannot read .* \(requests: 4\): HTTP 503$/)
})

test("the online check does not repeat a request that cannot pass", async () => {
  for (const code of [403, 404]) {
    const { exit, problem, requests } = await runOnline([status(code)])
    assert.deepEqual({ exit, requests }, { exit: 1, requests: 1 })
    assert.match(problem, new RegExp(`cannot read .*: HTTP ${code}$`))
  }
})

test("the online check obeys Retry-After", async () => {
  const pass = () => new Response(contractBytes)
  for (const [value, wait] of [
    ["20", 20_000],
    ["Tue, 22 Dec 2026 00:00:40 GMT", 40_000],
    ["1", 5_000],
    ["Mon, 21 Dec 2026 00:00:00 GMT", 5_000],
    ["soon", 5_000],
  ]) {
    const { exit, waits } = await runOnline([status(429, { "retry-after": value }), pass])
    assert.deepEqual({ exit, waits }, { exit: 0, waits: [wait] }, value)
  }
})

test("the online check stops before a wait that passes its time limit", async () => {
  const later = await runOnline([status(429, { "retry-after": "3600" })])
  assert.deepEqual({ exit: later.exit, waits: later.waits }, { exit: 1, waits: [] })
  assert.match(later.problem, /: HTTP 429\. A wait of 3600000 ms passes the limit of 90000 ms$/)
  // Three requests of 20 seconds and two waits use 80 of the 90 seconds.
  const slow = await runOnline([new Error("timeout")], { requestMs: 20_000 })
  assert.deepEqual({ exit: slow.exit, waits: slow.waits }, { exit: 1, waits: [5_000, 15_000] })
  assert.match(slow.problem, /requests: 3\): timeout\. A wait of 30000 ms passes the limit/)
})

test("the online check reports the cause of a connection error", async () => {
  const address = new AggregateError([], "")
  address.code = "ECONNREFUSED"
  for (const [cause, text] of [
    [new Error("getaddrinfo ENOTFOUND raw.githubusercontent.com"), "getaddrinfo ENOTFOUND .*"],
    [new Error("unexpected redirect"), "unexpected redirect"],
    [address, "ECONNREFUSED"],
  ]) {
    const { exit, problem } = await runOnline([new TypeError("fetch failed", { cause })])
    assert.equal(exit, 1)
    assert.match(problem, new RegExp(`\\(requests: 4\\): fetch failed: ${text}$`))
  }
})

test("the online check stops when the body is too large", async () => {
  let sent = 0
  const endless = () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          sent += 65_536
          controller.enqueue(new Uint8Array(65_536))
        },
      }),
    )
  const { exit, problem, requests } = await runOnline([endless])
  assert.deepEqual({ exit, requests }, { exit: 1, requests: 1 })
  assert.match(problem, /: more than 1048576 bytes$/)
  assert.ok(sent < 2_000_000, `read ${sent} bytes`)
})

test("the online check reads no other repository", async () => {
  const root = await copyOfFixtures()
  const path = join(root, "exchange-contract/eosa-acceptance.json")
  const acceptance = JSON.parse(await readFile(path, "utf8"))
  await writeFile(path, JSON.stringify({ ...acceptance, repository: "https://example.com/other" }))
  const { exit, lines } = await run("check-eosa", root, {
    fetchImplementation: async () => assert.fail("no request is expected"),
  })
  assert.equal(exit, 1)
  assert.deepEqual(lines.slice(0, -1), [
    "exchange contract: eosa-acceptance.json: unknown repository",
    `exchange contract: eosa-acceptance.json: refuse to read example.com/other@${acceptance.commit}`,
  ])
})

test("a contract file without a JSON object stops with its name, not with a crash", async () => {
  for (const name of ["contract.json", "eosa-acceptance.json"]) {
    const root = await copyOfFixtures()
    const file = join(root, "exchange-contract", name)
    for (const text of ["null", "[]", '"text"', "1"]) {
      await writeFile(file, text)
      const problem = `fixtures/exchange-contract/${name} is not a JSON object`
      assert.deepEqual(await acceptedEosaCommit(root), { problem })
      const { exit, lines } = await run("check", root)
      assert.equal(exit, 1)
      assert.deepEqual(lines.slice(0, -1), [`exchange contract: ${problem}`])
    }
    await writeFile(file, "{")
    assert.match((await run("check", root)).lines[0], new RegExp(`${name} is not JSON: `))
  }
})

test("a recorded commit that is not a string is refused, also before a read of eosa", async () => {
  const root = await copyOfFixtures()
  const path = join(root, "exchange-contract/eosa-acceptance.json")
  const acceptance = JSON.parse(await readFile(path, "utf8"))
  for (const commit of [[acceptance.commit], { 0: acceptance.commit }, null, 1]) {
    await writeFile(path, JSON.stringify({ ...acceptance, commit }))
    const problem = "eosa-acceptance.json: commit must be 40 lowercase hex characters"
    assert.deepEqual(await acceptedEosaCommit(root), { problem })
    const { exit, lines } = await run("check-eosa", root, {
      fetchImplementation: async () => assert.fail("no request is expected"),
    })
    assert.equal(exit, 1)
    assert.equal(lines[0], `exchange contract: ${problem}`)
    assert.match(lines[1], /refuse to read /)
  }
})

test("an unknown mode is refused", async () => {
  await assert.rejects(
    run("update", fixturesRoot),
    /^Error: Usage: node scripts\/exchange-contract/,
  )
})
