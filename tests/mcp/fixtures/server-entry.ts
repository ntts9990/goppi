import { runMcpServer } from "../../../src/mcp/server.js"

const exitCode = await runMcpServer(process.argv.slice(2))
process.exit(exitCode)
