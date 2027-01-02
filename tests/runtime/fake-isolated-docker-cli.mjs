// A stateful stand-in for the Docker CLI, for the owners of an isolated program run. It implements
// only the commands those owners issue and derives `container inspect` from the create argv the way
// Docker reports it (see task-world-pi-inspection.fixture.json). It never runs a container, and it
// never runs a byte of a "program" on the host: a program is a file in the fake volume that starts
// with the line `#!fake`, and each further line is one directive that this script interprets.
//
//   out TEXT | err TEXT        one line on stdout or stderr
//   out-stdin | out-args       the stdin as it arrived, or the arguments as JSON
//   out-env                    the environment that the container has, as JSON
//   out-file PATH              the bytes of a volume file; $1..$9 in PATH are arguments
//   write PATH MODE TEXT       a volume file (MODE 644 or 755) with TEXT and a newline
//   copy FROM TO MODE          a copy of a volume file
//   fill PAGES                 one more volume file of that many 4 KiB pages
//   took MS                    Docker reports that the run took MS
//   exit CODE                  the program ends itself
//   signal NAME                a signal ends the program; `unknown` is one without a name
//   oom                        SIGKILL ends the program, and Docker reports an OOM kill
//   lose-launcher CODE         the container ends with CODE and without the launcher's report
//   flood BYTES                BYTES on stdout, then the program stays
//   hang                       the program stays until the container is killed
//
// Like the launcher, it reports a signal and a status of 128 or more in one line on stderr. The
// events of the containers are lines of events.jsonl, which `docker events` follows.
//
// Usage: node fake-isolated-docker-cli.mjs STATE_DIRECTORY DOCKER_ARGUMENTS...

import { randomBytes } from "node:crypto"
import {
  appendFileSync,
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { constants } from "node:os"
import { join } from "node:path"

const [directory, ...argv] = process.argv.slice(2)
const STATE = join(directory, "state.json")
const CONFIG = join(directory, "config.json")
const EVENTS = join(directory, "events.jsonl")
const ZERO = "0001-01-01T00:00:00Z"
const PAGE = 4096
const VOLUME_PAGES = 32769
const VOLUME_INODES = 10002

const config = JSON.parse(readFileSync(CONFIG, "utf8"))
const state = existsSync(STATE)
  ? JSON.parse(readFileSync(STATE, "utf8"))
  : { volumes: {}, containers: {}, faults: {} }
const persist = () => {
  const temporary = `${STATE}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify(state))
  renameSync(temporary, STATE)
}
// The descriptors stay blocking, so every byte is written before the process ends.
const emit = (descriptor, data) => {
  const bytes = Buffer.from(data)
  let offset = 0
  while (offset < bytes.length) {
    try {
      offset += writeSync(descriptor, bytes, offset)
    } catch (cause) {
      if (cause.code !== "EAGAIN") throw cause
    }
  }
}
const done = (stdout = "", code = 0, stderr = "") => {
  persist()
  emit(1, stdout)
  if (stderr.length > 0) emit(2, stderr.endsWith("\n") ? stderr : `${stderr}\n`)
  process.exit(code)
}
const daemon = (message) => done("", 1, `Error response from daemon: ${message}`)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
/** Docker's report of what it did. The state is written first, as a look after the event shows it. */
const publish = (action, container) => {
  persist()
  if (action === "start" && config.hideStartEvent === true) return
  const event = { Type: "container", Action: action, Actor: { ID: container.id } }
  appendFileSync(EVENTS, `${JSON.stringify(event)}\n`)
}

appendFileSync(join(directory, "log.jsonl"), `${JSON.stringify({ argv })}\n`)

// A fault answers a matching call in place of the fake, as often as `times` says.
const call = argv.join(" ")
for (const [index, fault] of (config.faults ?? []).entries()) {
  if (!new RegExp(fault.match, "u").test(call)) continue
  const seen = state.faults[index] ?? 0
  if (seen < (fault.skip ?? 0) + (fault.times ?? Number.POSITIVE_INFINITY)) {
    state.faults[index] = seen + 1
    if (seen < (fault.skip ?? 0)) continue
    if (fault.delayMs !== undefined) {
      persist()
      await sleep(fault.delayMs)
      continue
    }
    if (fault.hang === true) {
      persist()
      setInterval(() => {}, 1 << 30)
      await new Promise(() => {})
    }
    done(fault.stdout ?? "", fault.exit ?? 1, fault.stderr ?? "Error response from daemon: fault")
  }
}

const find = (reference) =>
  state.containers[reference] ??
  Object.values(state.containers).find((container) => container.name === reference)
const noContainer = (reference) => daemon(`No such container: ${reference}`)

function parseCreate(args) {
  const parsed = {
    labels: {},
    mounts: [],
    tmpfs: {},
    env: [],
    capDrop: [],
    securityOpt: [],
    readOnly: false,
    interactive: false,
  }
  const valued = new Set([
    "--pull",
    "--name",
    "--label",
    "--user",
    "--memory",
    "--memory-swap",
    "--cpus",
    "--pids-limit",
    "--log-driver",
    "--mount",
    "--tmpfs",
    "--env",
    "--workdir",
    "--entrypoint",
    "--cap-drop",
    "--security-opt",
    "--network",
  ])
  let index = 0
  while (index < args.length && args[index].startsWith("--")) {
    const flag = args[index]
    if (flag === "--read-only" || flag === "--interactive") {
      parsed[flag === "--read-only" ? "readOnly" : "interactive"] = true
      index += 1
      continue
    }
    if (!valued.has(flag)) done("", 125, `fake docker: unsupported create flag ${flag}`)
    const value = args[index + 1]
    index += 2
    if (flag === "--label") {
      const [key, ...rest] = value.split("=")
      parsed.labels[key] = rest.join("=")
    } else if (flag === "--mount") {
      const mount = { readonly: false }
      for (const field of value.split(",")) {
        const [key, ...rest] = field.split("=")
        if (key === "readonly") mount.readonly = true
        else mount[key] = rest.join("=")
      }
      parsed.mounts.push(mount)
    } else if (flag === "--tmpfs") {
      const [path, ...options] = value.split(":")
      parsed.tmpfs[path] = options.join(":")
    } else if (flag === "--env") parsed.env.push(value)
    else if (flag === "--cap-drop") parsed.capDrop.push(value)
    else if (flag === "--security-opt") parsed.securityOpt.push(value)
    else parsed[flag.slice(2)] = value
  }
  parsed.image = args[index]
  parsed.cmd = args.slice(index + 1)
  return parsed
}

function inspection(container) {
  const { parsed } = container
  const value = {
    Id: container.id,
    Created: container.createdAt,
    Image: container.imageId,
    Name: `/${container.name}`,
    State: {
      Running: container.running,
      ExitCode: container.exitCode,
      OOMKilled: container.oomKilled === true,
      Error: container.startError === true ? "failed to start" : "",
      StartedAt: container.startedAt ?? ZERO,
      FinishedAt: container.finishedAt ?? ZERO,
    },
    Config: {
      User: parsed.user ?? "",
      Env: [...parsed.env, ...(config.images[parsed.image]?.env ?? [])],
      Entrypoint: parsed.entrypoint === undefined ? null : [parsed.entrypoint],
      Cmd: parsed.cmd,
      WorkingDir: parsed.workdir ?? "",
      OpenStdin: parsed.interactive,
      Labels: parsed.labels,
    },
    HostConfig: {
      Binds: null,
      ReadonlyRootfs: parsed.readOnly,
      NetworkMode: parsed.network ?? "bridge",
      Privileged: false,
      Memory: Number(parsed.memory ?? 0),
      MemorySwap: Number(parsed["memory-swap"] ?? 0),
      NanoCpus: Number(parsed.cpus ?? 0) * 1_000_000_000,
      PidsLimit: parsed["pids-limit"] === undefined ? null : Number(parsed["pids-limit"]),
      CapAdd: null,
      CapDrop: parsed.capDrop.length > 0 ? parsed.capDrop : null,
      SecurityOpt: parsed.securityOpt.length > 0 ? parsed.securityOpt : null,
      LogConfig: { Type: parsed["log-driver"] ?? "json-file", Config: {} },
      ...(Object.keys(parsed.tmpfs).length > 0 ? { Tmpfs: parsed.tmpfs } : {}),
      Mounts: parsed.mounts.map((mount) => ({
        Type: mount.type,
        Source: mount.src,
        Target: mount.dst,
        ...(mount.readonly ? { ReadOnly: true } : {}),
      })),
    },
    Mounts: parsed.mounts.map((mount) => ({
      Type: mount.type,
      Name: mount.src,
      Source: `/var/lib/docker/volumes/${mount.src}/_data`,
      Destination: mount.dst,
      Driver: "local",
      Mode: "z",
      RW: !mount.readonly,
      Propagation: "",
    })),
    NetworkSettings: { Networks: { [parsed.network ?? "bridge"]: {} } },
  }
  // What a daemon, a plugin or an image could make of the create: the tests change one field.
  for (const patch of config.inspectPatches ?? []) {
    if (!new RegExp(patch.match, "u").test(container.name)) continue
    let target = value
    for (const key of patch.path.slice(0, -1)) target = target[key]
    target[patch.path.at(-1)] = patch.value
  }
  return value
}

const usage = (volume) => {
  const files = Object.values(volume.files)
  const directories = new Set()
  for (const path of Object.keys(volume.files)) {
    const segments = path.split("/")
    for (let index = 1; index < segments.length; index += 1)
      directories.add(segments.slice(0, index).join("/"))
  }
  return {
    pages: files.reduce((sum, file) => sum + Math.ceil(file.size / PAGE), 0),
    entries: files.length + directories.size,
  }
}

if (argv[0] === "version") done("29.9.2\n")

// It runs beside the other calls, so it only reads.
if (argv[0] === "events") {
  const filters = argv.filter((_, index) => argv[index - 1] === "--filter")
  const until = Date.parse(argv[argv.indexOf("--until") + 1])
  let read = 0
  for (;;) {
    const lines = existsSync(EVENTS) ? readFileSync(EVENTS, "utf8").split("\n").slice(0, -1) : []
    for (const line of lines.slice(read)) {
      const { Action, Actor } = JSON.parse(line)
      if (filters.includes(`container=${Actor.ID}`) && filters.includes(`event=${Action}`))
        emit(1, `${line}\n`)
    }
    read = lines.length
    if (Date.now() >= until) process.exit(0)
    await sleep(10)
  }
}

if (argv[0] === "image" && argv[1] === "inspect") {
  const image = config.images[argv[2]]
  if (image === undefined) done("[]\n", 1, `Error response from daemon: No such image: ${argv[2]}`)
  done(
    `${JSON.stringify([
      {
        Id: image.id,
        Os: "linux",
        Architecture: image.architecture ?? "amd64",
        RepoDigests: image.repoDigests ?? [argv[2]],
      },
    ])}\n`,
  )
}

if (argv[0] === "volume") {
  const name = argv.at(-1)
  if (argv[1] === "create") {
    const volume = { labels: {}, options: {}, files: {} }
    for (let index = 2; index < argv.length - 1; index += 2) {
      const [key, ...rest] = argv[index + 1].split("=")
      if (argv[index] === "--label") volume.labels[key] = rest.join("=")
      if (argv[index] === "--opt") volume.options[key] = rest.join("=")
    }
    state.volumes[name] ??= volume
    done(`${name}\n`)
  }
  const volume = state.volumes[name]
  if (volume === undefined) daemon(`get ${name}: no such volume`)
  if (argv[1] === "inspect")
    done(
      `${JSON.stringify([
        { Name: name, Driver: "local", Options: volume.options, Labels: volume.labels },
      ])}\n`,
    )
  if (argv[1] === "rm") {
    const user = Object.values(state.containers).find((container) =>
      container.parsed.mounts.some((mount) => mount.src === name),
    )
    if (user !== undefined) daemon(`remove ${name}: volume is in use - [${user.id}]`)
    delete state.volumes[name]
    done(`${name}\n`)
  }
}

if (argv[0] === "create") {
  const parsed = parseCreate(argv.slice(1))
  // The CLI adds each proxy of its configuration file, in upper and lower case, unless the call
  // names that variable, with or without a value (docker/cli v29 ParseProxyConfig).
  const named = new Set(parsed.env.map((entry) => entry.split("=")[0]))
  for (const [name, value] of Object.entries(config.proxies ?? {}))
    for (const variable of [name, name.toLowerCase()])
      if (!named.has(variable)) parsed.env.push(`${variable}=${value}`)
  const image = config.images[parsed.image]
  if (image === undefined) daemon(`No such image: ${parsed.image}`)
  if (find(parsed.name) !== undefined)
    daemon(`Conflict. The container name "/${parsed.name}" is already in use by container "x".`)
  for (const mount of parsed.mounts)
    if (state.volumes[mount.src] === undefined) daemon(`get ${mount.src}: no such volume`)
  const id = randomBytes(32).toString("hex")
  state.containers[id] = {
    id,
    name: parsed.name,
    imageId: image.id,
    parsed,
    running: false,
    exitCode: 0,
    createdAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
  }
  publish("create", state.containers[id])
  done(`${id}\n`)
}

if (argv[0] === "container" && argv[1] === "inspect") {
  const formatted = argv[2] === "--format"
  const reference = formatted ? argv[4] : argv[2]
  const container = find(reference)
  if (container === undefined)
    done(formatted ? "" : "[]\n", 1, `Error response from daemon: No such container: ${reference}`)
  const value = inspection(container)
  if (!formatted) done(`${JSON.stringify([value])}\n`)
  // The one template the container owners use, answered field by field.
  const labels = {}
  for (const [, key] of argv[3].matchAll(/\(index \.Config\.Labels "([^"]+)"\)/gu))
    labels[key] = value.Config.Labels[key] ?? null
  done(
    `${JSON.stringify({
      id: value.Id,
      image_id: value.Image,
      name: value.Name,
      labels,
      running: value.State.Running,
      exit_code: value.State.ExitCode,
      oom_killed: value.State.OOMKilled,
      start_error: value.State.Error !== "",
      started_at: value.State.StartedAt,
      finished_at: value.State.FinishedAt,
      created_at: value.Created,
    })}\n`,
  )
}

if (argv[0] === "container" && argv[1] === "kill") {
  const container = find(argv[2])
  if (container === undefined) noContainer(argv[2])
  if (!container.running) daemon(`Container ${container.id} is not running`)
  if (config.ignoreKill !== true) {
    container.running = false
    container.exitCode = 137
    container.finishedAt = new Date().toISOString()
    publish("die", container)
  }
  done(`${argv[2]}\n`)
}

if (argv[0] === "container" && argv[1] === "rm") {
  const container = find(argv[3])
  // As the CLI since 20.10: an absent container is no error under --force.
  if (container !== undefined) {
    delete state.containers[container.id]
    if (container.running) publish("die", container)
    publish("destroy", container)
  }
  done(container === undefined ? "" : `${argv[3]}\n`)
}

if (argv[0] === "exec") {
  const interactive = argv[1] === "-i"
  const [holderName, , , source] = argv.slice(interactive ? 4 : 3)
  const holder = find(holderName)
  if (holder === undefined) noContainer(holderName)
  if (!holder.running) daemon(`container ${holder.id} is not running`)
  const volume = state.volumes[holder.parsed.mounts[0].src]
  if (source.includes("statfsSync")) {
    const used = usage(volume)
    done(
      `${JSON.stringify({
        bsize: PAGE,
        blocks: VOLUME_PAGES,
        bfree: VOLUME_PAGES - used.pages,
        files: VOLUME_INODES,
        ffree: VOLUME_INODES - 1 - used.entries,
      })}\n`,
    )
  }
  if (!interactive) done("", 99, "fake docker: unsupported exec program")
  // The seed: a preamble line, directory and file frames, and an end line.
  if (Object.keys(volume.files).length > 0)
    done(`${JSON.stringify({ ok: false, code: "volume_not_empty" })}\n`, 1)
  const stream = readFileSync(0)
  let offset = 0
  let entries = 0
  for (;;) {
    const end = stream.indexOf(10, offset)
    if (end < 0) done(`${JSON.stringify({ ok: false, code: "stream_truncated" })}\n`, 1)
    const frame = JSON.parse(stream.subarray(offset, end).toString("utf8"))
    offset = end + 1
    if (frame.type === "end") break
    if (frame.type === "dir") entries += 1
    if (frame.type !== "file") continue
    entries += 1
    volume.files[frame.path] = {
      mode: frame.mode,
      size: frame.size,
      data: stream.subarray(offset, offset + frame.size).toString("base64"),
    }
    offset += frame.size
  }
  done(`${JSON.stringify({ ok: true, entries })}\n`)
}

if (argv[0] === "start") {
  const attached = argv.includes("--attach")
  const container = find(argv.at(-1))
  if (container === undefined) noContainer(argv.at(-1))
  container.startedAt = new Date().toISOString()
  container.running = true
  publish("start", container)
  if (!attached) done(`${container.id}\n`)
  await runProgram(container)
}

done("", 125, `fake docker: unsupported command ${call}`)

/** The launcher's line on stderr. */
function report(text) {
  return Buffer.from(`goppi-isolated-program: ${text}\n`)
}

function notStarted(container, code) {
  end(container, code === "ENOENT" ? 127 : 126, [], [report(`not started: ${code}`)])
}

function end(container, exitCode, stdout, stderr, options = {}) {
  container.running = false
  container.exitCode = exitCode
  container.oomKilled = options.oom === true
  container.finishedAt =
    options.tookMs === undefined
      ? new Date().toISOString()
      : new Date(Date.parse(container.startedAt) + options.tookMs).toISOString()
  if (options.oom === true) publish("oom", container)
  publish("die", container)
  emit(1, Buffer.concat(stdout))
  emit(2, Buffer.concat(stderr))
  process.exit(exitCode)
}

async function runProgram(container) {
  const { parsed } = container
  // The command is the launcher: -e SOURCE -- DIRECTORY PROGRAM ARGUMENTS...
  const directory = parsed.cmd[3]
  let [program, ...args] = parsed.cmd.slice(4)
  const mount = parsed.mounts.find((entry) => entry.dst === directory)
  const volume = state.volumes[mount.src]
  const direct = program.includes("/")
  // A name without a slash is an interpreter of the image, which reads its first argument.
  if (!direct) {
    if (program !== "node" && program !== "sh") notStarted(container, "ENOENT")
    program = args[0] ?? ""
    args = args.slice(1)
  }
  const inVolume = (path) => {
    const absolute = path.startsWith("/") ? path : `${directory}/${path}`
    const segments = []
    for (const segment of absolute.split("/")) {
      if (segment === "" || segment === ".") continue
      if (segment === "..") segments.pop()
      else segments.push(segment)
    }
    const root = directory.slice(1)
    return segments[0] === root ? segments.slice(1).join("/") : null
  }
  const path = inVolume(program)
  const file = path === null ? undefined : volume.files[path]
  if (file === undefined) notStarted(container, "ENOENT")
  if (direct && (file.mode & 0o111) === 0) notStarted(container, "EACCES")
  const lines = Buffer.from(file.data, "base64").toString("utf8").split("\n")
  if (lines[0] !== "#!fake") notStarted(container, direct ? "ENOEXEC" : "ENOENT")
  const stdout = []
  const stderr = []
  let tookMs
  const fail = (code, message) =>
    end(container, code, stdout, [...stderr, Buffer.from(`${message}\n`)], { tookMs })
  const store = (target, mode, bytes, size = bytes.length) => {
    const destination = inVolume(target)
    // Outside the volume only the container's own /tmp is writable, and it ends with the container.
    if (destination === null) {
      if (target.startsWith("/tmp/")) return
      fail(30, `read-only file system: ${target}`)
    }
    if (mount.readonly) fail(30, `read-only file system: ${target}`)
    volume.files[destination] = { mode, size, data: bytes.toString("base64") }
    const used = usage(volume)
    if (used.pages > VOLUME_PAGES || used.entries > VOLUME_INODES - 1) {
      delete volume.files[destination]
      fail(28, `no space left on device: ${target}`)
    }
  }
  for (const line of lines.slice(1)) {
    const [directive, ...words] = line.split(" ")
    const rest = words.join(" ")
    if (directive === "" || directive.startsWith("#")) continue
    if (directive === "out") stdout.push(Buffer.from(`${rest}\n`))
    else if (directive === "err") stderr.push(Buffer.from(`${rest}\n`))
    // Only this program reads its stdin; the others end with it unread.
    else if (directive === "out-stdin") stdout.push(readFileSync(0))
    else if (directive === "out-args") stdout.push(Buffer.from(`${JSON.stringify(args)}\n`))
    // An entry without a value removes that variable, as the daemon does.
    else if (directive === "out-env")
      stdout.push(
        Buffer.from(`${JSON.stringify(parsed.env.filter((entry) => entry.includes("=")))}\n`),
      )
    else if (directive === "out-file") {
      const named = inVolume(
        rest.replace(/\$([1-9])/gu, (_, digit) => args[Number(digit) - 1] ?? ""),
      )
      const found = named === null ? undefined : volume.files[named]
      if (found === undefined) fail(2, `no such file: ${rest}`)
      stdout.push(Buffer.from(found.data, "base64"))
    } else if (directive === "write")
      store(words[0], Number.parseInt(words[1], 8), Buffer.from(`${words.slice(2).join(" ")}\n`))
    else if (directive === "copy") {
      const from = inVolume(words[0])
      const found = from === null ? undefined : volume.files[from]
      if (found === undefined) fail(2, `no such file: ${words[0]}`)
      store(words[1], Number.parseInt(words[2], 8), Buffer.from(found.data, "base64"))
    } else if (directive === "fill")
      // Only the size counts: the fake keeps no bytes for it.
      store(`fill-${randomBytes(4).toString("hex")}`, 0o644, Buffer.alloc(0), Number(rest) * PAGE)
    else if (directive === "took") tookMs = Number(rest)
    else if (directive === "exit") {
      if (Number(rest) >= 128) stderr.push(report(`status: ${rest}`))
      end(container, Number(rest), stdout, stderr, { tookMs })
    } else if (directive === "signal" || directive === "oom") {
      const oom = directive === "oom"
      const name = oom ? "SIGKILL" : rest
      stderr.push(report(`signal: ${name}`))
      end(container, 128 + (constants.signals[name] ?? 0), stdout, stderr, { oom, tookMs })
    } else if (directive === "lose-launcher")
      end(container, Number(rest), stdout, stderr, { tookMs })
    else if (directive === "flood" || directive === "hang") {
      emit(1, Buffer.concat(stdout))
      emit(2, Buffer.concat(stderr))
      if (directive === "flood") emit(1, Buffer.alloc(Number(rest), "x"))
      // The container stays running until a kill; this CLI ends only when its caller ends it.
      setInterval(() => {}, 1 << 30)
      await new Promise(() => {})
    } else fail(64, `fake docker: unknown directive ${directive}`)
  }
  end(container, 0, stdout, stderr, { tookMs })
}
