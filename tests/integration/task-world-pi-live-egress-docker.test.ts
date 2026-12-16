import { execFileSync, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"

import { afterAll, describe, expect, it } from "vitest"

import { taskWorldPiConnectRelayTestProfileSource } from "../../src/runtime/task-world-pi-connect-relay.js"
import { parseTaskWorldPiExchangeV2Slot } from "../../src/runtime/task-world-pi-exchange-v2.js"
import { taskWorldPiLiveGatewayTestProfileSource } from "../../src/runtime/task-world-pi-live-gateway.js"
import { scanForCredentialLeak } from "../../src/security/credential-leak-scan.js"
import {
  authority,
  chatRequest,
  SYNTHETIC_KEY,
  sseBody,
} from "../runtime/task-world-pi-live-harness.js"
import {
  EXAMPLE_CREDENTIAL_ENV,
  EXAMPLE_ENDPOINT,
  EXAMPLE_MODEL,
} from "../support/provider-selection.js"

// Opt-in: proves on a real Docker daemon that the gateway's only route to the fake upstream is the
// relay. Every resource is named goppi-tr3f1-<random> and removed afterwards; nothing contacts any external provider.
const enabled = process.env["GOPPI_DOCKER_TESTS"] === "1"
const IMAGE = "node:24.20.0-alpine"
const prefix = `goppi-tr3f1-${randomBytes(4).toString("hex")}`
const names = {
  internal: `${prefix}-int`,
  external: `${prefix}-ext`,
  volume: `${prefix}-gw`,
  upstream: `${prefix}-upstream`,
  relay: `${prefix}-relay`,
  gateway: `${prefix}-gateway`,
}
const CANDIDATE_UID = 61_000
const RESPONSE = sseBody("docker-live-ok")

function docker(args: readonly string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}

function waitForLog(container: string, text: string): void {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const logs = spawnSync("docker", ["logs", container], { encoding: "utf8" })
    if (logs.stdout.includes(text)) return
    execFileSync("sleep", ["0.1"])
  }
  throw new Error(`${container} not ready`)
}

const upstreamSource = (certificate: ReturnType<typeof authority.issue>) =>
  [
    'const https = require("node:https")',
    `const body = ${JSON.stringify(RESPONSE)}`,
    `https.createServer({ key: ${JSON.stringify(certificate.keyPem)}, cert: ${JSON.stringify(certificate.certPem)} }, (request, response) => {`,
    "  const chunks = []",
    "  request.on('data', chunk => chunks.push(chunk))",
    "  request.on('end', () => { process.stdout.write(`call ${request.headers.authorization === 'Bearer ' + process.argv[1] ? 'keyed' : 'unkeyed'}\\n`); response.writeHead(200, { 'content-type': 'text/event-stream' }).end(body) })",
    "}).listen(8443, () => process.stdout.write('upstream-ready\\n'))",
  ].join("\n")

const candidateSource = [
  'const http = require("node:http")',
  `const body = ${JSON.stringify(JSON.stringify(chatRequest("docker")))}`,
  "const request = http.request({ socketPath: '/goppi/gateway/proxy.sock', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' } }, response => { const chunks = []; response.on('data', chunk => chunks.push(chunk)); response.on('end', () => process.stdout.write(JSON.stringify({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }))) })",
  "request.on('error', () => process.exit(9))",
  "request.end(body)",
].join("\n")

const probeSource =
  "const socket = require('node:net').connect(Number(process.argv[2]), process.argv[1]); socket.setTimeout(3000, () => process.exit(7)); socket.on('connect', () => process.exit(0)); socket.on('error', () => process.exit(7))"

describe.skipIf(!enabled)("live gateway egress through the CONNECT relay on Docker", () => {
  afterAll(() => {
    for (const container of [names.gateway, names.relay, names.upstream])
      spawnSync("docker", ["rm", "-f", container], { stdio: "ignore" })
    for (const network of [names.internal, names.external])
      spawnSync("docker", ["network", "rm", network], { stdio: "ignore" })
    spawnSync("docker", ["volume", "rm", names.volume], { stdio: "ignore" })
  })

  it("reaches the fake upstream only through the relay and delivers over the socket volume", () => {
    docker(["network", "create", "--internal", names.internal])
    docker(["network", "create", names.external])
    docker(["volume", "create", names.volume])

    docker([
      "run",
      "-d",
      "--name",
      names.upstream,
      "--network",
      names.external,
      "--network-alias",
      "goppi-fake-upstream",
      IMAGE,
      "node",
      "-e",
      upstreamSource(authority.issue("api.example-provider.test")),
      SYNTHETIC_KEY,
    ])
    waitForLog(names.upstream, "upstream-ready")

    docker([
      "create",
      "--name",
      names.relay,
      "--network",
      names.internal,
      "--read-only",
      "--cap-drop",
      "ALL",
      "--user",
      "65534:65534",
      IMAGE,
      "node",
      "-e",
      taskWorldPiConnectRelayTestProfileSource(
        {
          endpoint: EXAMPLE_ENDPOINT,
          listenPort: 8080,
          headerTimeoutMs: 10_000,
          idleTimeoutMs: 30_000,
        },
        { host: "goppi-fake-upstream", port: 8443 },
      ),
    ])
    docker(["network", "connect", names.external, names.relay])
    docker(["start", names.relay])
    waitForLog(names.relay, "goppi-relay-ready")

    docker([
      "run",
      "-d",
      "--name",
      names.gateway,
      "--network",
      names.internal,
      "--cap-drop",
      "ALL",
      "--cap-add",
      "CHOWN",
      "--read-only",
      "-v",
      `${names.volume}:/goppi/gateway`,
      "-e",
      `${EXAMPLE_CREDENTIAL_ENV}=${SYNTHETIC_KEY}`,
      IMAGE,
      "node",
      "-e",
      taskWorldPiLiveGatewayTestProfileSource(
        {
          profile: "pi_live_openai_compatible_v1",
          taskId: `task-${"c".repeat(32)}`,
          attemptId: `pi-${"d".repeat(32)}`,
          endpoint: EXAMPLE_ENDPOINT,
          credentialEnvName: EXAMPLE_CREDENTIAL_ENV,
          model: EXAMPLE_MODEL,
          candidateUid: CANDIDATE_UID,
          relay: { host: names.relay, port: 8080 },
          maxRequests: 2,
          maxRequestBytes: 64 * 1024,
          maxOutputTokens: 512,
          requestTimeoutMs: 10_000,
          deadlineMs: 120_000,
        },
        authority.certPem,
      ),
    ])
    waitForLog(names.gateway, "goppi-gateway-ready")

    // The gateway has no direct route to the upstream's bridge address.
    const upstreamAddress = docker([
      "inspect",
      "-f",
      `{{(index .NetworkSettings.Networks "${names.external}").IPAddress}}`,
      names.upstream,
    ]).trim()
    const direct = spawnSync("docker", [
      "exec",
      names.gateway,
      "node",
      "-e",
      probeSource,
      upstreamAddress,
      "8443",
    ])
    expect(direct.status).toBe(7)

    const candidate = docker([
      "run",
      "--rm",
      "--network",
      "none",
      "--user",
      `${CANDIDATE_UID}:${CANDIDATE_UID}`,
      "--read-only",
      "--cap-drop",
      "ALL",
      "-v",
      `${names.volume}:/goppi/gateway`,
      IMAGE,
      "node",
      "-e",
      candidateSource,
    ])
    expect(JSON.parse(candidate)).toEqual({ status: 200, body: RESPONSE })
    expect(docker(["logs", names.upstream])).toContain("call keyed")

    const ledger = docker([
      "run",
      "--rm",
      "--network",
      "none",
      "-v",
      `${names.volume}:/g:ro`,
      IMAGE,
      "cat",
      "/g/requests.ndjson",
    ])
    const states = ledger
      .trimEnd()
      .split("\n")
      .map((line) => (JSON.parse(line) as { state: string }).state)
    expect(states).toEqual([
      "started",
      "admitted",
      "forward_intent",
      "http_response_received",
      "response_settled",
    ])
    const slot = docker([
      "run",
      "--rm",
      "--network",
      "none",
      "-v",
      `${names.volume}:/g:ro`,
      IMAGE,
      "cat",
      "/g/000001-response.slot",
    ])
    expect(parseTaskWorldPiExchangeV2Slot(Buffer.from(slot))?.state).toBe("recorded")

    const logs = (container: string) => {
      const result = spawnSync("docker", ["logs", container], { encoding: "utf8" })
      return `${result.stdout}${result.stderr}`
    }
    expect(logs(names.gateway)).toBe("goppi-gateway-ready\n")
    expect(logs(names.relay)).toBe("goppi-relay-ready\n")
    const channels = [ledger, slot, candidate, logs(names.relay), logs(names.gateway)]
    for (const channel of channels)
      expect(scanForCredentialLeak([SYNTHETIC_KEY], [Buffer.from(channel)]).status).toBe("clean")
  }, 120_000)
})
