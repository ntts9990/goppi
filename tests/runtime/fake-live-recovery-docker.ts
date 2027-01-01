import { writeFile } from "node:fs/promises"
import { join } from "node:path"

/**
 * A Docker CLI for one recovery of a v6 pod whose containers are gone and whose socket volume is
 * left. It runs no container: a collector's `start` runs the program that the owner gave to
 * `create`, as a host process whose `/goppi/gateway` is `root`, where a real gateway program left
 * its ledger and slots. So the owner, both collectors and the journal are the product's own.
 */
export async function fakeLiveRecoveryDocker(
  directory: string,
  input: Readonly<{
    root: string
    engineId: string
    volume: string
    imageId: string
    socketLabels: Readonly<Record<string, string>>
  }>,
): Promise<string> {
  const state = join(directory, "docker-state.json")
  const preload = join(directory, "collector-preload.cjs")
  const program = join(directory, "docker.cjs")
  const executable = join(directory, "docker")
  // The two frequent answers come from the shell, since a recovery asks for them dozens of times.
  await writeFile(
    executable,
    `#!/bin/sh
case "$*" in
  *"info --format"*) printf '%s' '${JSON.stringify(input.engineId)}'; exit 0;;
  *"container inspect"*) [ -e '${state}' ] || { echo "Error response from daemon: No such container" >&2; exit 1; };;
esac
exec '${process.execPath}' '${program}' "$@"
`,
    { mode: 0o700 },
  )
  await writeFile(
    preload,
    `const fs = require('node:fs')
const root = ${JSON.stringify(input.root)}
const map = path => typeof path === 'string' && (path === '/goppi/gateway' || path.startsWith('/goppi/gateway/')) ? root + path.slice('/goppi/gateway'.length) : path
for (const name of ['openSync', 'lstatSync', 'statSync', 'readFileSync']) { const original = fs[name]; fs[name] = (path, ...rest) => original(map(path), ...rest) }
const readdir = fs.readdirSync
fs.readdirSync = (path, ...rest) => readdir(map(path), ...rest).filter(entry => (entry.name ?? entry) !== 'preload.cjs')
`,
  )
  await writeFile(
    program,
    `const fs = require('node:fs')
const { spawnSync } = require('node:child_process')
const statePath = ${JSON.stringify(state)}
const read = () => { try { return JSON.parse(fs.readFileSync(statePath, 'utf8')) } catch { return { container: null, volume: true } } }
const write = value => fs.writeFileSync(statePath, JSON.stringify(value))
const fail = text => { process.stderr.write(text + '\\n'); process.exit(1) }
let argv = process.argv.slice(2)
while (argv[0] === '--context' || argv[0] === '-c') argv = argv.slice(2)
if (argv[0] === 'container' && ['create', 'start', 'rm'].includes(argv[1])) argv = argv.slice(1)
const value = read()
const last = argv[argv.length - 1]
const labelsOf = args => Object.fromEntries(args.filter((_arg, index) => args[index - 1] === '--label').map(text => [text.slice(0, text.indexOf('=')), text.slice(text.indexOf('=') + 1)]))
if (argv[0] === 'create') {
  const id = 'c'.repeat(64)
  const entry = argv.indexOf('--entrypoint')
  write({ ...value, container: { id, name: argv[argv.indexOf('--name') + 1], argv: argv.slice(entry + 3), labels: labelsOf(argv) } })
  process.stdout.write(id + '\\n')
} else if (argv[0] === 'start') {
  const ran = spawnSync(process.execPath, ['--require', ${JSON.stringify(preload)}, ...value.container.argv], { env: {}, maxBuffer: 64 * 1024 * 1024 })
  process.stdout.write(ran.stdout, () => process.exit(ran.status ?? 1))
} else if (argv[0] === 'rm') { write({ ...value, container: null }); process.stdout.write(last + '\\n') }
else if (argv[0] === 'volume' && argv[1] === 'inspect') {
  if (last !== ${JSON.stringify(input.volume)} || !value.volume) fail('Error response from daemon: get ' + last + ': no such volume')
  process.stdout.write(JSON.stringify([{ Name: last, Labels: ${JSON.stringify(input.socketLabels)} }]))
} else if (argv[0] === 'volume' && argv[1] === 'rm') { write({ ...value, volume: false }); process.stdout.write(last + '\\n') }
else if (argv[0] === 'network') fail('Error response from daemon: network ' + last + ' not found')
else if (argv[0] === 'container' || argv[0] === 'inspect') {
  const found = value.container
  if (found === null || (last !== found.id && last !== found.name)) fail('Error response from daemon: No such container: ' + last)
  const epoch = '0001-01-01T00:00:00Z'
  process.stdout.write(JSON.stringify({ id: found.id, image_id: ${JSON.stringify(input.imageId)}, name: '/' + found.name, labels: found.labels, running: false, exit_code: 0, oom_killed: false, start_error: false, started_at: epoch, finished_at: epoch, created_at: '2026-11-18T00:00:00Z' }))
} else fail('unexpected docker command: ' + argv.join(' ').slice(0, 200))
`,
  )
  return executable
}
