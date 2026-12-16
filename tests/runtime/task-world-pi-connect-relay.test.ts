import net from "node:net"

import { describe, expect, it } from "vitest"

import {
  taskWorldPiConnectRelaySource,
  taskWorldPiConnectRelaySourceDigest,
  taskWorldPiConnectRelayTestProfileSource,
} from "../../src/runtime/task-world-pi-connect-relay.js"
import { EXAMPLE_ENDPOINT } from "../support/provider-selection.js"

import { freePort, startProgram, startTcp } from "./task-world-pi-live-harness.js"

/** Starts the relay against a loopback target that answers `upstream-ok` and counts connections. */
async function withRelay(
  run: (port: number, target: { connections: number; received: Buffer[] }) => Promise<void>,
  headerTimeoutMs = 10_000,
): Promise<{ stdout: Buffer; stderr: Buffer }> {
  const state = { connections: 0, received: [] as Buffer[] }
  const target = await startTcp((socket) => {
    state.connections += 1
    socket.on("data", (chunk: Buffer) => {
      state.received.push(chunk)
      socket.write("upstream-ok")
    })
  })
  const port = await freePort()
  const relay = await startProgram(
    taskWorldPiConnectRelayTestProfileSource(
      { endpoint: EXAMPLE_ENDPOINT, listenPort: port, headerTimeoutMs, idleTimeoutMs: 5_000 },
      { host: "127.0.0.1", port: target.port },
    ),
    { env: {}, ready: "goppi-relay-ready\n" },
  )
  try {
    await run(port, state)
  } finally {
    await relay.stop()
    await target.close()
  }
  return { stdout: relay.stdout(), stderr: relay.stderr() }
}

/** Sends raw request bytes and returns everything the relay writes until it closes or goes quiet. */
function exchange(port: number, request: string | Buffer, then?: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1")
    const chunks: Buffer[] = []
    let sentThen = false
    const done = () => resolve(Buffer.concat(chunks).toString("latin1"))
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk)
      if (then !== undefined && !sentThen && Buffer.concat(chunks).includes("\r\n\r\n")) {
        sentThen = true
        socket.write(then)
      }
      if (Buffer.concat(chunks).toString("latin1").endsWith("upstream-ok")) socket.destroy()
    })
    socket.on("error", () => undefined)
    socket.on("close", done)
    socket.setTimeout(2_000, () => socket.destroy())
    socket.write(request)
  })
}

describe("CONNECT relay program", () => {
  it("admits only the exact declared authority and relays bytes only after connecting", async () => {
    const output = await withRelay(async (port, target) => {
      const answer = await exchange(
        port,
        "CONNECT api.example-provider.test:443 HTTP/1.1\r\nHost: api.example-provider.test:443\r\nConnection: close\r\n\r\n",
        "tls-ciphertext",
      )
      expect(answer).toBe("HTTP/1.1 200 Connection Established\r\n\r\nupstream-ok")
      expect(target.connections).toBe(1)
      expect(Buffer.concat(target.received).toString()).toBe("tls-ciphertext")
      // RFC 3986 3.2.2: the host compares case-insensitively.
      expect(
        await exchange(port, "CONNECT API.EXAMPLE-PROVIDER.TEST:443 HTTP/1.1\r\n\r\n", "x"),
      ).toMatch(/^HTTP\/1\.1 200 /u)
    })
    expect(output.stdout.toString()).toBe("goppi-relay-ready\n")
    expect(output.stderr.byteLength).toBe(0)
  })

  it.each([
    ["another host", "CONNECT evil.example:443 HTTP/1.1\r\n\r\n", "403 Forbidden"],
    ["another port", "CONNECT api.example-provider.test:80 HTTP/1.1\r\n\r\n", "403 Forbidden"],
    [
      "a trailing-dot host",
      "CONNECT api.example-provider.test.:443 HTTP/1.1\r\n\r\n",
      "403 Forbidden",
    ],
    [
      "a leading-zero port",
      "CONNECT api.example-provider.test:0443 HTTP/1.1\r\n\r\n",
      "403 Forbidden",
    ],
    ["userinfo", "CONNECT user@api.example-provider.test:443 HTTP/1.1\r\n\r\n", "403 Forbidden"],
    [
      "a different Host field",
      "CONNECT api.example-provider.test:443 HTTP/1.1\r\nHost: evil.example:443\r\n\r\n",
      "403 Forbidden",
    ],
    [
      "absolute-form GET",
      "GET http://api.example-provider.test/ HTTP/1.1\r\nHost: api.example-provider.test\r\n\r\n",
      "405 Method Not Allowed",
    ],
    [
      "a lowercase method",
      "connect api.example-provider.test:443 HTTP/1.1\r\n\r\n",
      "405 Method Not Allowed",
    ],
    [
      "HTTP/1.0",
      "CONNECT api.example-provider.test:443 HTTP/1.0\r\n\r\n",
      "505 HTTP Version Not Supported",
    ],
    [
      "a malformed request line",
      "CONNECT  api.example-provider.test:443 HTTP/1.1\r\n\r\n",
      "400 Bad Request",
    ],
    [
      "obsolete line folding",
      "CONNECT api.example-provider.test:443 HTTP/1.1\r\nX-A: b\r\n c\r\n\r\n",
      "400 Bad Request",
    ],
    [
      "oversized header fields",
      `CONNECT api.example-provider.test:443 HTTP/1.1\r\nX-Pad: ${"a".repeat(5_000)}\r\n\r\n`,
      "431 Request Header Fields Too Large",
    ],
    [
      "an unterminated oversized head",
      `CONNECT api.example-provider.test:443 HTTP/1.1\r\nX-Pad: ${"a".repeat(5_000)}`,
      "431 Request Header Fields Too Large",
    ],
  ])("refuses %s with a fixed status and never dials", async (_name, request, status) => {
    await withRelay(async (port, target) => {
      const answer = await exchange(port, request)
      expect(answer).toBe(`HTTP/1.1 ${status}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`)
      expect(target.connections).toBe(0)
    })
  })

  it("closes a connection whose head is still incomplete at the absolute header deadline", async () => {
    await withRelay(async (port, target) => {
      const head = Buffer.from("CONNECT api.example-provider.test:443 HTTP/1.1\r\nX-Slow: ")
      const started = Date.now()
      const closedAfter = await new Promise<number>((resolve) => {
        const socket = net.connect(port, "127.0.0.1")
        socket.on("error", () => undefined)
        let sent = 0
        // One byte every 100 ms would keep an idle timer alive indefinitely.
        const trickle = setInterval(() => {
          if (!socket.destroyed)
            socket.write(head.subarray(sent % head.byteLength, (sent % head.byteLength) + 1))
          sent += 1
        }, 100)
        socket.on("close", () => {
          clearInterval(trickle)
          resolve(Date.now() - started)
        })
      })
      expect(closedAfter).toBeGreaterThanOrEqual(900)
      expect(closedAfter).toBeLessThan(3_000)
      expect(target.connections).toBe(0)
    }, 1_000)
  })

  it("answers 502 when its own resolution of the host fails", async () => {
    const port = await freePort()
    const relay = await startProgram(
      taskWorldPiConnectRelayTestProfileSource(
        {
          endpoint: EXAMPLE_ENDPOINT,
          listenPort: port,
          headerTimeoutMs: 10_000,
          idleTimeoutMs: 5_000,
        },
        { host: "goppi-tr3f1.invalid", port: 443 },
      ),
      { env: {}, ready: "goppi-relay-ready\n" },
    )
    try {
      expect(await exchange(port, "CONNECT api.example-provider.test:443 HTTP/1.1\r\n\r\n")).toBe(
        "HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
      )
    } finally {
      await relay.stop()
    }
  })

  it("bounds concurrent connections", async () => {
    await withRelay(async (port) => {
      const idle = await Promise.all(
        Array.from(
          { length: 4 },
          () =>
            new Promise<net.Socket>((resolve) => {
              const socket = net.connect(port, "127.0.0.1", () => resolve(socket))
              socket.on("error", () => undefined)
            }),
        ),
      )
      await new Promise((resolve) => setTimeout(resolve, 50))
      try {
        expect(await exchange(port, "CONNECT api.example-provider.test:443 HTTP/1.1\r\n\r\n")).toBe(
          "HTTP/1.1 503 Service Unavailable\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
        )
      } finally {
        for (const socket of idle) socket.destroy()
      }
    })
  })

  it("binds the production dial target to the admitted endpoint and differs from the test profile only there", () => {
    const input = {
      endpoint: EXAMPLE_ENDPOINT,
      listenPort: 18_080,
      headerTimeoutMs: 10_000,
      idleTimeoutMs: 120_000,
    }
    const production = taskWorldPiConnectRelaySource(input).split("\n")
    expect(production).toContain(`const dialHost = ${JSON.stringify("api.example-provider.test")}`)
    expect(production).toContain("const dialPort = 443")
    const test = taskWorldPiConnectRelayTestProfileSource(input, {
      host: "127.0.0.1",
      port: 9,
    }).split("\n")
    const differing = production.flatMap((line, index) =>
      line === test[index] ? [] : [[line, test[index]]],
    )
    expect(differing).toEqual([
      ['const dialHost = "api.example-provider.test"', 'const dialHost = "127.0.0.1"'],
      ["const dialPort = 443", "const dialPort = 9"],
    ])
    expect(taskWorldPiConnectRelaySourceDigest(production.join("\n"))).toMatch(
      /^sha256:[a-f0-9]{64}$/u,
    )
    expect(() =>
      taskWorldPiConnectRelaySource({
        endpoint: EXAMPLE_ENDPOINT,
        listenPort: 0,
        headerTimeoutMs: 10_000,
        idleTimeoutMs: 120_000,
      }),
    ).toThrow("TASK_WORLD_PI_CONNECT_RELAY_CONFIG_INVALID")
  })
})
