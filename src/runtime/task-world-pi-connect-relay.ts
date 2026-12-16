import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { parseOpenAiCompatibleEndpoint } from "../contracts/pi-provider.js"

export const TASK_WORLD_PI_CONNECT_RELAY_READY = "goppi-relay-ready" as const

export type TaskWorldPiConnectRelayInput = Readonly<{
  /** Operator-declared canonical HTTPS endpoint whose exact `host:port` this relay admits. */
  endpoint: string
  /** TCP port the relay listens on, on every interface of its container. */
  listenPort: number
  /** Absolute limit from accepting a connection to receiving its complete CONNECT head. */
  headerTimeoutMs: number
  /** Idle limit for an established tunnel; the gateway's request timeout ends it earlier. */
  idleTimeoutMs: number
}>

type RelayDial = Readonly<{ host: string; port: number }>

/**
 * Relay program for the gateway's only egress. It admits exactly `CONNECT <host>:<port> HTTP/1.1`
 * for the policy's declared HTTPS endpoint authority, resolves and dials that host itself, and
 * then copies TLS ciphertext both ways. It never reads, logs or stores tunnel bytes and holds no
 * credential.
 *
 * It listens on every interface because its internal-network address is assigned only when the
 * container starts. The runner must therefore attach the relay's egress network to this attempt
 * alone, with no other container on it, so only the internal-network gateway can reach the relay.
 */
export function taskWorldPiConnectRelaySource(input: TaskWorldPiConnectRelayInput): string {
  const allowed = parseOpenAiCompatibleEndpoint(input.endpoint)
  return connectRelaySource(input, { host: allowed.host, port: allowed.port }, allowed)
}

/**
 * @internal Test profile: identical program text except the dialed address, so loopback tests can
 * place a fake upstream behind the same admission rules. Production callers use the function above.
 */
export function taskWorldPiConnectRelayTestProfileSource(
  input: TaskWorldPiConnectRelayInput,
  dial: RelayDial,
): string {
  const allowed = parseOpenAiCompatibleEndpoint(input.endpoint)
  return connectRelaySource(input, dial, allowed)
}

export function taskWorldPiConnectRelaySourceDigest(source: string): string {
  return calculateLengthPrefixedSha256(["goppi:task-world-pi-connect-relay-source:v1", source])
}

// Request syntax follows RFC 9112 3 and 5 (request line and field lines, CRLF only, no obsolete
// line folding) and RFC 9110 5.1/5.5 (field names are tokens, values exclude CR, LF and NUL). The
// method token and the HTTP version are case-sensitive (RFC 9110 9.1, RFC 9112 2.3); the
// authority-form target (RFC 9112 3.2.3) compares its host case-insensitively (RFC 3986 3.2.2) and
// its port as the exact decimal declared by the endpoint. A trailing-dot host, userinfo, IPv6
// literal or any other authority refuses. A Host field, when present, must name the same authority.
function connectRelaySource(
  input: TaskWorldPiConnectRelayInput,
  dial: RelayDial,
  allowed: Readonly<{ host: string; port: number }>,
): string {
  if (
    !Number.isSafeInteger(input.listenPort) ||
    input.listenPort < 1 ||
    input.listenPort > 65_535 ||
    !Number.isSafeInteger(input.headerTimeoutMs) ||
    input.headerTimeoutMs < 100 ||
    input.headerTimeoutMs > 60_000 ||
    !Number.isSafeInteger(input.idleTimeoutMs) ||
    input.idleTimeoutMs < 1_000 ||
    input.idleTimeoutMs > 1_200_000 ||
    !/^[a-z0-9.-]{1,253}$/u.test(dial.host) ||
    !Number.isSafeInteger(dial.port) ||
    dial.port < 1 ||
    dial.port > 65_535
  )
    throw new TypeError("TASK_WORLD_PI_CONNECT_RELAY_CONFIG_INVALID")
  return [
    'const net = require("node:net")',
    `const allowedHost = ${JSON.stringify(allowed.host)}`,
    `const allowedPort = ${JSON.stringify(String(allowed.port))}`,
    `const dialHost = ${JSON.stringify(dial.host)}`,
    `const dialPort = ${dial.port}`,
    `const listenPort = ${input.listenPort}`,
    `const idleTimeoutMs = ${input.idleTimeoutMs}`,
    "const maxHeaderBytes = 4096",
    "const maxFieldLines = 32",
    "const maxConnections = 4",
    `const headerTimeoutMs = ${input.headerTimeoutMs}`,
    "const connectTimeoutMs = 15000",
    "process.on('uncaughtException', () => process.exit(70))",
    "const token = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u",
    "const fieldLine = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[\\t ]*([^\\r\\n\\0]*?)[\\t ]*$/u",
    "const sameAuthority = value => { const colon = value.lastIndexOf(':'); return colon > 0 && value.slice(0, colon).toLowerCase() === allowedHost && value.slice(colon + 1) === allowedPort }",
    "const admit = head => {",
    "  const lines = head.split('\\r\\n')",
    "  const parts = lines[0].split(' ')",
    "  if (parts.length !== 3 || !token.test(parts[0]) || !/^HTTP\\/\\d\\.\\d$/u.test(parts[2])) return '400 Bad Request'",
    "  if (parts[0] !== 'CONNECT') return '405 Method Not Allowed'",
    "  if (parts[2] !== 'HTTP/1.1') return '505 HTTP Version Not Supported'",
    "  if (!sameAuthority(parts[1])) return '403 Forbidden'",
    "  if (lines.length - 1 > maxFieldLines) return '431 Request Header Fields Too Large'",
    "  for (const line of lines.slice(1)) {",
    "    const field = fieldLine.exec(line)",
    "    if (field === null) return '400 Bad Request'",
    "    if (field[1].toLowerCase() === 'host' && !sameAuthority(field[2])) return '403 Forbidden'",
    "  }",
    "  return null",
    "}",
    "const refuse = (client, status) => { client.removeAllListeners('data'); client.end(`HTTP/1.1 ${status}\\r\\ncontent-length: 0\\r\\nconnection: close\\r\\n\\r\\n`); client.setTimeout(1000, () => client.destroy()) }",
    "let open = 0",
    "const server = net.createServer(client => {",
    "  client.on('error', () => client.destroy())",
    "  if (open >= maxConnections) { refuse(client, '503 Service Unavailable'); return }",
    "  open += 1",
    "  client.once('close', () => { open -= 1 })",
    // A deadline from acceptance, not an idle timer: trickled header bytes cannot extend it.
    "  const headerDeadline = setTimeout(() => client.destroy(), headerTimeoutMs)",
    "  client.once('close', () => clearTimeout(headerDeadline))",
    "  let buffered = Buffer.alloc(0)",
    "  client.on('data', chunk => {",
    "    buffered = Buffer.concat([buffered, chunk])",
    "    const end = buffered.indexOf('\\r\\n\\r\\n')",
    "    if (end === -1 ? buffered.byteLength > maxHeaderBytes : end + 4 > maxHeaderBytes) { refuse(client, '431 Request Header Fields Too Large'); return }",
    "    if (end === -1) return",
    "    client.removeAllListeners('data')",
    "    client.pause()",
    "    clearTimeout(headerDeadline)",
    "    const verdict = admit(buffered.subarray(0, end).toString('latin1'))",
    "    if (verdict !== null) { refuse(client, verdict); return }",
    "    const early = buffered.subarray(end + 4)",
    "    let connected = false",
    "    const upstream = net.connect({ host: dialHost, port: dialPort })",
    "    upstream.setTimeout(connectTimeoutMs, () => upstream.destroy())",
    "    upstream.on('error', () => upstream.destroy())",
    "    upstream.once('close', () => { if (connected) client.destroy(); else refuse(client, '502 Bad Gateway') })",
    "    client.once('close', () => upstream.destroy())",
    "    upstream.once('connect', () => {",
    "      connected = true",
    "      client.setTimeout(idleTimeoutMs, () => client.destroy())",
    "      upstream.setTimeout(idleTimeoutMs, () => upstream.destroy())",
    "      client.write('HTTP/1.1 200 Connection Established\\r\\n\\r\\n')",
    "      if (early.byteLength > 0) upstream.write(early)",
    "      client.pipe(upstream)",
    "      upstream.pipe(client)",
    "      client.resume()",
    "    })",
    "  })",
    "})",
    `server.listen(listenPort, '0.0.0.0', () => process.stdout.write(${JSON.stringify(`${TASK_WORLD_PI_CONNECT_RELAY_READY}\n`)}))`,
  ].join("\n")
}
