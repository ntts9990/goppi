// Exchange contract containment and release-pin checks: eosa must still contain every file,
// schema, format and example of goppi's contract, and its copy must match its own pins.json.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"

import {
  checkCandidateRecord,
  checkVersions,
  PairError,
  parseArgs,
  parseReleaseArgs,
} from "../../scripts/check-published-pair.mjs"
import {
  contractContainmentProblems,
  contractDigest,
  factsContained,
  parseContractJson,
  parseContractJsonText,
} from "../../scripts/exchange-contract.mjs"
import { EOSA_PIN, eosaContractPinProblem } from "../../scripts/release-gate.mjs"

const fixturesRoot = fileURLToPath(new URL("../../fixtures", import.meta.url))
const currentContractBytes = await readFile(join(fixturesRoot, "exchange-contract/contract.json"))
const currentContract = JSON.parse(currentContractBytes)
const roots = []
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))))

const sha256 = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`

async function makeTempDir(prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

/** Build an eosa exchange-contract copy directory from a contract object and fixture bytes. */
async function buildEosaCopy(contract, { sourceFixtures = fixturesRoot, pinsOverride } = {}) {
  const copy = await makeTempDir("goppi-eosa-copy-")
  const directories = new Set(["exchange-contract", ...Object.keys(contract.files).map(dirname)])
  for (const directory of directories) await mkdir(join(copy, directory), { recursive: true })
  for (const relPath of Object.keys(contract.files)) {
    const data = await readFile(join(sourceFixtures, relPath))
    await writeFile(join(copy, relPath), data)
  }
  const raw = Buffer.from(`${JSON.stringify(contract, null, 2)}\n`)
  await writeFile(join(copy, "exchange-contract/contract.json"), raw)
  const pins = {
    schema: "eosa.goppi_exchange_contract_pins.v1",
    source_commit: "a".repeat(40),
    contract_version: contract.contract_version,
    contract_sha256: sha256(raw),
    ...pinsOverride,
  }
  await writeFile(join(copy, "pins.json"), `${JSON.stringify(pins, null, 2)}\n`)
  return { copy, raw, pins }
}

const added13 = [
  "paired-run-exchange.v4",
  "paired-binary-common-input.v2",
  "external-paired-exchange.v1",
]

/**
 * Derive the real older indexes: 1.0.0 (b8b78f89 without optional members, ad4900c5 with them),
 * 1.1.0 (2c7892f8) and 1.2.0 (4f07787b).
 */
function deriveHistoricalContract(version, { withOptional = true } = {}) {
  const clone = structuredClone(currentContract)
  clone.contract_version = version
  clone.formats = clone.formats.filter((fmt) => !added13.includes(fmt.id))
  for (const schema of [
    "goppi.paired_run_exchange.v4",
    "goppi.paired_run_exchange.manifest.v2",
    "goppi_eosa.paired_binary_common_input.v2",
    "goppi.external_paired_exchange.v1",
    "goppi.external_trajectory_exchange.v1",
  ]) {
    delete clone.schemas[`exchange-contract/schemas/${schema}.schema.json`]
    delete clone.files[`exchange-contract/schemas/${schema}.schema.json`]
  }
  for (const key of Object.keys(clone.files)) {
    if (added13.some((name) => key.startsWith(`exchange-contract/examples/${name}`)))
      delete clone.files[key]
  }
  if (version === "1.1.0" || version === "1.0.0") {
    clone.formats = clone.formats.filter(
      (fmt) => fmt.id !== "paired-binary-common.v3" && fmt.id !== "paired-binary-common-report.v3",
    )
    delete clone.schemas[
      "exchange-contract/schemas/goppi_eosa.paired_binary_common_result.v3.schema.json"
    ]
    delete clone.schemas[
      "exchange-contract/schemas/goppi_eosa.paired_binary_common_report.v3.schema.json"
    ]
    for (const fmt of clone.formats) {
      if (fmt.id === "paired-binary-common.v1")
        fmt.examples = fmt.examples.filter((ex) => ex.name !== "common-one-rule")
    }
    for (const key of Object.keys(clone.files)) {
      if (key.includes(".v3") || key.includes("-v3") || key.endsWith("/common-one-rule-v1.json"))
        delete clone.files[key]
    }
  }
  if (version === "1.0.0") {
    delete clone.schemas[
      "exchange-contract/schemas/goppi.baseline_case_exchange.v2.extended.schema.json"
    ]
    delete clone.schemas[
      "exchange-contract/schemas/goppi.paired_run_exchange.v2.extended.schema.json"
    ]
    for (const fmt of clone.formats) {
      if (fmt.id === "baseline-case-exchange.v2") {
        fmt.examples = fmt.examples.filter((ex) => ex.name === "mixed")
        delete fmt.examples[0].facts.usage
        delete fmt.examples[0].facts.cost_total
      }
      if (fmt.id === "paired-run-exchange.v2") {
        fmt.examples = fmt.examples.filter((ex) => ex.name !== "not-sent")
        for (const ex of fmt.examples) delete ex.facts.thinking_level
      }
      if (fmt.id === "evalset-authoring-exchange.v1" && !withOptional) {
        delete fmt.members["generation.json"].optional
        delete fmt.members["evalset-approval.json"].optional
      }
    }
    for (const key of Object.keys(clone.files)) {
      if (
        key.includes(".extended.") ||
        key.includes("/cost-unknown/") ||
        key.includes("/declared-cost/") ||
        key.includes("/not-sent")
      )
        delete clone.files[key]
    }
  }
  return clone
}

test("unchanged eosa copy passes containment", async () => {
  const { copy } = await buildEosaCopy(currentContract)
  assert.deepEqual(await contractContainmentProblems(currentContractBytes, copy), [])
})

test("deleted folder or deleted contract.json stops containment", async () => {
  const { copy } = await buildEosaCopy(currentContract)
  await rm(join(copy, "exchange-contract/contract.json"))
  const missingContract = await contractContainmentProblems(currentContractBytes, copy)
  assert.ok(missingContract.length > 0, "missing contract.json must fail")

  await rm(copy, { recursive: true, force: true })
  const missingDir = await contractContainmentProblems(currentContractBytes, copy)
  assert.ok(missingDir.length > 0, "deleted folder must fail")
})

test("removed format, removed example, or 1-byte file change stops containment", async () => {
  // Removed format (even when eosa updates its own pins.json cleanly)
  const droppedFormat = structuredClone(currentContract)
  droppedFormat.formats = droppedFormat.formats.slice(1)
  const { copy: noFormat } = await buildEosaCopy(droppedFormat)
  const formatProblems = await contractContainmentProblems(currentContractBytes, noFormat)
  assert.ok(
    formatProblems.some((p) => p.includes("baseline-case-exchange.v2")),
    formatProblems.join("\n"),
  )

  // Removed example (even when eosa updates its own pins.json cleanly)
  const droppedExample = structuredClone(currentContract)
  droppedExample.formats[0].examples = droppedExample.formats[0].examples.slice(1)
  const { copy: noExample } = await buildEosaCopy(droppedExample)
  const exampleProblems = await contractContainmentProblems(currentContractBytes, noExample)
  assert.ok(
    exampleProblems.some((p) => p.includes("mixed")),
    exampleProblems.join("\n"),
  )

  // 1-byte change on disk without updating contract.json
  const { copy: diskByte } = await buildEosaCopy(currentContract)
  const schemaPath = "exchange-contract/schemas/goppi.paired_run_exchange.v2.schema.json"
  await appendFile(join(diskByte, schemaPath), " ")
  const diskProblems = await contractContainmentProblems(currentContractBytes, diskByte)
  assert.ok(
    diskProblems.some((p) => p.includes(schemaPath)),
    diskProblems.join("\n"),
  )

  // 1-byte change ALSO re-pinned in eosa's contract.json + pins.json (must still fail against goppi!)
  const repinned = structuredClone(currentContract)
  const modifiedBytes = Buffer.concat([
    await readFile(join(fixturesRoot, schemaPath)),
    Buffer.from(" "),
  ])
  repinned.files[schemaPath] = { sha256: sha256(modifiedBytes), bytes: modifiedBytes.byteLength }
  const { copy: repinnedCopy } = await buildEosaCopy(repinned)
  await writeFile(join(repinnedCopy, schemaPath), modifiedBytes)
  const repinnedProblems = await contractContainmentProblems(currentContractBytes, repinnedCopy)
  assert.ok(
    repinnedProblems.some((p) => p.includes(schemaPath)),
    repinnedProblems.join("\n"),
  )
})

test("a new format that exists only in goppi stops containment", async () => {
  const goppiWithExtra = structuredClone(currentContract)
  goppiWithExtra.formats.push({
    ...structuredClone(currentContract.formats[0]),
    id: "future-only-in-goppi.v1",
  })
  const { copy } = await buildEosaCopy(currentContract)
  const problems = await contractContainmentProblems(
    Buffer.from(`${JSON.stringify(goppiWithExtra, null, 2)}\n`),
    copy,
  )
  assert.ok(
    problems.some((p) => p.includes("future-only-in-goppi.v1")),
    problems.join("\n"),
  )
})

test("bumping only contract_version to 2.0.0 without updating pins.json stops containment", async () => {
  const { copy } = await buildEosaCopy(currentContract)
  const bumped = structuredClone(currentContract)
  bumped.contract_version = "2.0.0"
  await writeFile(
    join(copy, "exchange-contract/contract.json"),
    `${JSON.stringify(bumped, null, 2)}\n`,
  )
  const problems = await contractContainmentProblems(currentContractBytes, copy)
  assert.ok(
    problems.some((p) => p.includes("not pins.json's")),
    problems.join("\n"),
  )

  // Same contract_version, only trailing whitespace changed -> only pins.json digest catches it.
  const { copy: whitespace } = await buildEosaCopy(currentContract)
  await appendFile(join(whitespace, "exchange-contract/contract.json"), "\n")
  const wsProblems = await contractContainmentProblems(currentContractBytes, whitespace)
  assert.ok(
    wsProblems.some((p) => p.includes("not pins.json's")),
    wsProblems.join("\n"),
  )
})

test("eosa raising version to 2.0.0 with matching pins.json while keeping goppi contract passes", async () => {
  const bumped = structuredClone(currentContract)
  bumped.contract_version = "2.0.0"
  bumped.formats[0].examples[0].facts.extra_eosa_fact = { checked: true }
  const { copy } = await buildEosaCopy(bumped)
  assert.deepEqual(await contractContainmentProblems(currentContractBytes, copy), [])
})

// The SHA-256 of each index file that goppi published. A new contract must extend the helper above.
const historicalContracts = [
  ["1.0.0", false, "0bed4d6fe42987f36fb04dc5ae74181acc9ee2addbc3c7b09462d8dfadeaf3d6"],
  ["1.0.0", true, "d53da7fb30286c0f8af99b6b356aacd262d2c698cab8b01cc9968012e786b5ef"],
  ["1.1.0", true, "6741720bedcd0352a23a4d1a5f5b38ab383c863f67aadccb5b5bd870e10f6efa"],
  ["1.2.0", true, "3a8ca383bdc6936ca74473532f56da02cac6bd984197354ddc4eff72fe810e1d"],
]

test("newer eosa copies contain each real historical goppi contract", async () => {
  const history = []
  for (const [version, withOptional, digest] of historicalContracts) {
    const contract = deriveHistoricalContract(version, { withOptional })
    const { copy, raw } = await buildEosaCopy(contract)
    assert.equal(sha256(raw), `sha256:${digest}`, `${version} is not the published index`)
    history.push({ version, copy, raw })
  }
  const { copy: current } = await buildEosaCopy(currentContract)
  for (const [index, { version, copy, raw }] of history.entries()) {
    for (const newer of [...history.slice(index).map((item) => item.copy), current])
      assert.deepEqual(await contractContainmentProblems(raw, newer), [], version)
    // The other direction misses what the newer contract added.
    assert.notDeepEqual(await contractContainmentProblems(currentContractBytes, copy), [])
  }
})

test("a copy without a 1.3.0 format or example stops although its pins match", async () => {
  for (const name of added13) {
    const noFormat = structuredClone(currentContract)
    noFormat.formats = noFormat.formats.filter((fmt) => fmt.id !== name)
    const { copy: formatCopy } = await buildEosaCopy(noFormat)
    assert.deepEqual(await contractContainmentProblems(currentContractBytes, formatCopy), [
      `format ${name}: missing from eosa's exchange contract`,
    ])

    const noExample = structuredClone(currentContract)
    const example = noExample.formats.find((fmt) => fmt.id === name).examples.pop().name
    const { copy: exampleCopy } = await buildEosaCopy(noExample)
    assert.deepEqual(await contractContainmentProblems(currentContractBytes, exampleCopy), [
      `format ${name}: example ${example} is missing from eosa's exchange contract`,
    ])
  }
})

test("containment rejects malformed UTF-8 in either index and the copy pin", async () => {
  const badIndex = Buffer.concat([
    Buffer.from('{"extra":"'),
    Buffer.from([0xff]),
    Buffer.from('",'),
    currentContractBytes.subarray(1),
  ])
  const original = await buildEosaCopy(currentContract)
  assert.match((await contractContainmentProblems(badIndex, original.copy)).join(), /not JSON/)
  await writeFile(join(original.copy, "exchange-contract/contract.json"), badIndex)
  await writeFile(
    join(original.copy, "pins.json"),
    JSON.stringify({ ...original.pins, contract_sha256: sha256(badIndex) }),
  )
  assert.match(
    (await contractContainmentProblems(currentContractBytes, original.copy)).join(),
    /not JSON/,
  )
  const { copy, pins } = await buildEosaCopy(currentContract)
  await writeFile(
    join(copy, "pins.json"),
    Buffer.concat([
      Buffer.from('{"extra":"'),
      Buffer.from([0xff]),
      Buffer.from(`",${JSON.stringify(pins).slice(1)}`),
    ]),
  )
  assert.match((await contractContainmentProblems(currentContractBytes, copy)).join(), /not JSON/)
})

test("containment refuses differing JSON numbers that collapse in binary64", async () => {
  const { copy, raw, pins } = await buildEosaCopy(currentContract)
  const accepted = []
  for (const [left, right] of [
    ["9007199254740992", "9007199254740993"],
    ["1e400", "1e401"],
  ]) {
    const index = (token) =>
      Buffer.from(raw.toString().replace('"facts": {', `"facts": {"number": ${token},`))
    const copyIndex = index(right)
    await writeFile(join(copy, "exchange-contract/contract.json"), copyIndex)
    await writeFile(
      join(copy, "pins.json"),
      JSON.stringify({ ...pins, contract_sha256: sha256(copyIndex) }),
    )
    if ((await contractContainmentProblems(index(left), copy)).length === 0)
      accepted.push([left, right])
  }
  assert.deepEqual(accepted, [])
})

test("exchange JSON preserves value across numeric spellings and Unicode escapes", () => {
  const read = (value) => parseContractJson(Buffer.from(value))
  for (const [left, right] of [
    ["1", "1.0"],
    ["1", "1e0"],
    ["0", "0e400"],
    ["0.000005600000000000001", "5600000000000001e-21"],
    ['"😀"', '"\\ud83d\\ude00"'],
  ])
    assert.deepEqual(read(left), read(right))
  for (const [left, right] of [
    ["false", "0"],
    ["true", "1"],
    ['"é"', '"e\\u0301"'],
    ["9007199254740991", "9007199254740990"],
  ])
    assert.notDeepEqual(read(left), read(right))
  assert.equal(read("-9007199254740991"), -9007199254740991)
  assert.equal(read("5e-324"), Number.MIN_VALUE)
  assert.deepEqual(read('[{"a":1},{"a":2},"{\\"a\\":3}"]'), [{ a: 1 }, { a: 2 }, '{"a":3}'])
  assert.deepEqual(read('{"é":1,"e\\u0301":2}'), { é: 1, é: 2 })
  assert.doesNotThrow(() => read(`${"[".repeat(128)}0${"]".repeat(128)}`))
})

test("exchange JSON rejects ambiguous data before schema checks", () => {
  for (const [value, reason] of [
    ["9007199254740992", /safe range/],
    ["-9007199254740992", /safe range/],
    ["1e400", /non-finite/],
    ["-1e400", /non-finite/],
    ["1e-400", /changes value/],
    ["-1e-400", /changes value/],
    [`1e-${"1".repeat(4301)}`, /changes value/],
    ["9007199254740991.5", /safe range/],
    ["0.10000000000000001", /changes value/],
    ["4e-324", /changes value/],
    ["-0", /negative zero/],
    ["-0.0e4", /negative zero/],
    ['{"a":1,"\\u0061":2}', /duplicate/],
    ['{"\\ud800":1}', /surrogate/],
    ['"\\udc00"', /surrogate/],
    ["\uFEFF{}", /BOM/],
    [`${"[".repeat(129)}0${"]".repeat(129)}`, /nested too deeply/],
  ])
    assert.throws(() => parseContractJson(Buffer.from(value)), reason, value)
  const atLimit = "{}".padEnd(1_048_576, " ")
  assert.deepEqual(parseContractJsonText(atLimit), {})
  assert.throws(() => parseContractJsonText(`${atLimit} `), /exceeds 1048576 bytes/)
})

test("containment accepts both contract indexes at the limit", async () => {
  const { copy, raw, pins } = await buildEosaCopy(currentContract)
  const atLimit = Buffer.concat([raw, Buffer.alloc(1_048_576 - raw.length, " ")])
  const oversized = Buffer.concat([atLimit, Buffer.from(" ")])
  for (const [payload, expected] of [
    [atLimit, []],
    [oversized, ["eosa exchange-contract/contract.json: exceeds 1048576 bytes"]],
  ]) {
    await writeFile(join(copy, "exchange-contract/contract.json"), payload)
    await writeFile(
      join(copy, "pins.json"),
      JSON.stringify({ ...pins, contract_sha256: sha256(payload) }),
    )
    assert.deepEqual(await contractContainmentProblems(atLimit, copy), expected)
  }
  assert.deepEqual(await contractContainmentProblems(oversized, copy), [
    "goppi contract.json: exceeds 1048576 bytes",
  ])
})

test("containment reports deeply nested facts and invalid example paths", async () => {
  const nested = `${'{"n":'.repeat(20_000)}0${"}".repeat(20_000)}`
  const { copy, raw, pins } = await buildEosaCopy(currentContract)
  const deep = Buffer.from(raw.toString().replace('"facts": {', `"facts": {"deep":${nested},`))
  await writeFile(join(copy, "exchange-contract/contract.json"), deep)
  await writeFile(
    join(copy, "pins.json"),
    JSON.stringify({ ...pins, contract_sha256: sha256(deep) }),
  )
  assert.match((await contractContainmentProblems(deep, copy)).join(), /nested too deeply/)
  const invalid = structuredClone(currentContract)
  for (const path of [{ toString: null }, "a\ud800"]) {
    invalid.formats[0].examples[0].path = path
    assert.match(
      (await contractContainmentProblems(Buffer.from(JSON.stringify(invalid)), copy)).join(),
      /not a relative contract path|unpaired surrogate/,
    )
  }
})

test("factsContained keeps boolean and numeric types distinct and requires all goppi keys", () => {
  assert.equal(
    factsContained({ a: 1, b: { c: 0 } }, { a: 1, b: { c: 0, extra: true }, d: 2 }),
    true,
  )
  assert.equal(factsContained({ a: 1 }, { a: true }), false)
  assert.equal(factsContained({ a: 0 }, { a: false }), false)
  assert.equal(factsContained({ a: 1, b: 2 }, { a: 1 }), false)
  assert.equal(factsContained({ a: [1, 2] }, { a: [1, 2, 3] }), false)
})

test("paths escaping the contract folder or traversing symlinks are safely refused", async () => {
  const outside = await makeTempDir("goppi-outside-")
  const secretFile = join(outside, "secret.json")
  const secretBytes = Buffer.from('{"secret":true}\n')
  await writeFile(secretFile, secretBytes)

  // Path traversal in goppi contract
  const escapeGoppi = structuredClone(currentContract)
  escapeGoppi.files["../outside/secret.json"] = {
    sha256: sha256(secretBytes),
    bytes: secretBytes.byteLength,
  }
  const { copy } = await buildEosaCopy(currentContract)
  const escapeProblems = await contractContainmentProblems(
    Buffer.from(`${JSON.stringify(escapeGoppi, null, 2)}\n`),
    copy,
  )
  assert.ok(
    escapeProblems.some((p) => p.includes("relative contract path")),
    escapeProblems.join("\n"),
  )

  // Symlink for a file inside eosa copy
  const { copy: symFileCopy } = await buildEosaCopy(currentContract)
  const schemaPath = "exchange-contract/schemas/goppi.paired_run_exchange.v2.schema.json"
  await rm(join(symFileCopy, schemaPath))
  await symlink(join(fixturesRoot, schemaPath), join(symFileCopy, schemaPath))
  const symFileProblems = await contractContainmentProblems(currentContractBytes, symFileCopy)
  assert.ok(
    symFileProblems.some((p) => p.includes("symbolic link")),
    symFileProblems.join("\n"),
  )

  // Symlink for an intermediate directory inside eosa copy
  const { copy: symDirCopy } = await buildEosaCopy(currentContract)
  const schemasDir = join(symDirCopy, "exchange-contract/schemas")
  await rm(schemasDir, { recursive: true, force: true })
  await symlink(join(fixturesRoot, "exchange-contract/schemas"), schemasDir)
  const symDirProblems = await contractContainmentProblems(currentContractBytes, symDirCopy)
  assert.ok(
    symDirProblems.some((p) => p.includes("symbolic link")),
    symDirProblems.join("\n"),
  )

  // Symlink for contract.json itself
  const { copy: symIndexCopy } = await buildEosaCopy(currentContract)
  const idxPath = join(symIndexCopy, "exchange-contract/contract.json")
  await rm(idxPath)
  await symlink(join(fixturesRoot, "exchange-contract/contract.json"), idxPath)
  const symIndexProblems = await contractContainmentProblems(currentContractBytes, symIndexCopy)
  assert.ok(
    symIndexProblems.some((p) => p.includes("symbolic link")),
    symIndexProblems.join("\n"),
  )

  // Symlink for pins.json itself
  const { copy: symPinsCopy } = await buildEosaCopy(currentContract)
  const pinsReal = join(outside, "pins.json")
  await cp(join(symPinsCopy, "pins.json"), pinsReal)
  await rm(join(symPinsCopy, "pins.json"))
  await symlink(pinsReal, join(symPinsCopy, "pins.json"))
  const symPinsProblems = await contractContainmentProblems(currentContractBytes, symPinsCopy)
  assert.ok(
    symPinsProblems.some((p) => p.includes("symbolic link")),
    symPinsProblems.join("\n"),
  )
})

test("eosaContractPinProblem stops when goppi contract hash or path in pins.json is missing, broken, or different", () => {
  const pin = { ...EOSA_PIN, commit: "f".repeat(40) }
  const candidate = { version: "0.0.7", commit: "a".repeat(40) }
  const digest = contractDigest(currentContractBytes)
  const makePins = (release) => JSON.stringify({ release })

  assert.equal(
    eosaContractPinProblem(
      makePins({
        goppi_version: "0.0.7",
        source_commit: candidate.commit,
        tarball_sha256: "d".repeat(64),
        exchange_contract_path: "goppi-exchange-contract.json",
        exchange_contract_sha256: digest,
      }),
      digest,
      pin,
      candidate,
    ),
    undefined,
  )

  for (const [label, pinsText] of [
    ["not json", "{"],
    ["null", "null"],
    ["missing release", JSON.stringify({})],
    ["missing hash", makePins({ exchange_contract_path: "goppi-exchange-contract.json" })],
    ["missing path", makePins({ exchange_contract_sha256: digest })],
    [
      "bad hash format",
      makePins({
        exchange_contract_path: "goppi-exchange-contract.json",
        exchange_contract_sha256: "0".repeat(64),
      }),
    ],
    [
      "array hash",
      makePins({
        exchange_contract_path: "goppi-exchange-contract.json",
        exchange_contract_sha256: [digest],
      }),
    ],
    [
      "different hash",
      makePins({
        exchange_contract_path: "goppi-exchange-contract.json",
        exchange_contract_sha256: `sha256:${"0".repeat(64)}`,
      }),
    ],
    [
      "escaping path",
      makePins({
        exchange_contract_path: "../outside.json",
        exchange_contract_sha256: digest,
      }),
    ],
  ]) {
    const problem = eosaContractPinProblem(pinsText, digest, pin, candidate)
    assert.equal(typeof problem, "string", label)
    assert.ok(problem.length > 0, label)
  }
})

test("check-published-pair refuses array commits, array hashes, and array versions", () => {
  const ref = "a".repeat(40)
  const hash = "b".repeat(64)
  const versions = checkVersions("0.0.6", "0.0.6", "0.0.6", "candidate")
  const arrRef = [ref]
  const fixture = {
    schema: "eosa.goppi_execution_v2_fixture_pins.v1",
    source_commit: arrRef,
    producer: { goppi_version: "0.0.6" },
    members: { "paired/manifest.json": { sha256: `sha256:${hash}` } },
    goppi_tarball_sha256: "d".repeat(64),
  }
  const record = {
    release: { goppi_version: "0.0.6", source_commit: arrRef, tarball_sha256: hash },
    candidate_verification: {
      schema: "eosa.goppi_candidate_verification.v1",
      status: "match",
      goppi_version: "0.0.6",
      source_commit: arrRef,
      tarball_sha256: hash,
      package_json_sha256: "e".repeat(64),
    },
  }
  assert.throws(() => checkCandidateRecord(record, fixture, versions, hash), PairError)
  assert.throws(
    () => checkCandidateRecord(record, { ...fixture, source_commit: ref }, versions, hash),
    PairError,
  )
  assert.throws(() => checkVersions(["0.0.6"], "0.0.6", "0.0.6"), PairError)
  assert.throws(
    () => parseArgs(["--goppi", "0.0.6", "--eosa", "0.0.6", "--eosa-ref", [ref]]),
    PairError,
  )
  assert.throws(
    () => parseReleaseArgs(["--tag", "v0.0.6", "--eosa-ref", [ref], "--goppi-sha256", hash]),
    PairError,
  )
})
