import assert from "node:assert/strict"
import dns from "node:dns"
import { syncBuiltinESMExports } from "node:module"
import net from "node:net"

const loopback = new Set(["127.0.0.1", "::1", "localhost"])
const lookup = dns.lookup
const connect = net.connect
// Guard the actual socket/DNS boundary before importing Pi; no remote provider can be reached.
dns.lookup = function (hostname, ...args) {
  assert.ok(loopback.has(hostname), `Paid/remote DNS forbidden: ${hostname}`)
  return lookup.call(this, hostname, ...args)
}
net.connect = function (...args) {
  const options = args[0]
  const host =
    typeof options === "object" && options !== null
      ? (options.host ?? "localhost")
      : typeof args[1] === "string"
        ? args[1]
        : "localhost"
  assert.ok(loopback.has(host), `Paid/remote socket forbidden: ${host}`)
  return connect.apply(this, args)
}
syncBuiltinESMExports()

Object.defineProperty(process.stdin, "isTTY", { value: process.stdin.isTTY, configurable: false })
const stdinTtyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY")
process.on("exit", () => {
  assert.deepEqual(
    Object.getOwnPropertyDescriptor(process.stdin, "isTTY"),
    stdinTtyDescriptor,
    "Pi launcher must not modify stdin terminal identity",
  )
})
