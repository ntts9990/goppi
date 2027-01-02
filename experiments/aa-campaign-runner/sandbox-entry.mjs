// Runs inside the sandbox, which has no network. It connects the address of the model server,
// 127.0.0.1:11434, to the socket of the gate, and then runs one goppi command.
import { spawn } from "node:child_process"
import { connect, createServer } from "node:net"

const [socketPath, port, ...command] = process.argv.slice(2)

const relay = createServer((client) => {
  const gate = connect(socketPath)
  client.pipe(gate).pipe(client)
  client.on("error", () => gate.destroy())
  gate.on("error", () => client.destroy())
})
relay.listen(Number(port), "127.0.0.1", () => {
  const goppi = spawn(process.execPath, command, { stdio: "inherit" })
  goppi.on("exit", (code) => process.exit(code ?? 1))
})
