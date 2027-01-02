import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import type { IsolatedProgramFile } from "../../src/runtime/isolated-program.js"

// The test side of fake-isolated-docker-cli.mjs: it installs the fake as an executable, writes its
// configuration and reads back what the fake recorded. See the script for what a "program" is.

const CLI = join(dirname(fileURLToPath(import.meta.url)), "fake-isolated-docker-cli.mjs")

/** A local image by repository digest, and the image ID the fake reports for it. */
export const FAKE_IMAGE = `node@sha256:${"ab".repeat(32)}`
export const FAKE_IMAGE_ID = `sha256:${"cd".repeat(32)}`

export type FakeIsolatedDockerConfig = Readonly<{
  images?: Readonly<
    Record<string, Readonly<{ id: string; architecture?: string; repoDigests?: readonly string[] }>>
  >
  /**
   * A call whose arguments, joined by spaces, match `match` is answered by the fault in place of
   * the fake: after `skip` matching calls, for `times` calls (always, when absent). `hang` makes
   * the call stay until its caller ends it. `delayMs` only holds the call back: the fake answers it
   * after that time.
   */
  faults?: readonly Readonly<{
    match: string
    skip?: number
    times?: number
    exit?: number
    stdout?: string
    stderr?: string
    hang?: boolean
    delayMs?: number
  }>[]
  /** Changes one field of the full inspection of the containers whose name matches. */
  inspectPatches?: readonly Readonly<{
    match: string
    path: readonly (string | number)[]
    value: unknown
  }>[]
  /** The `proxies` of the CLI's configuration file, by the names of the variables they become. */
  proxies?: Readonly<Record<string, string>>
  /** `container kill` answers success and the container stays running. */
  ignoreKill?: boolean
  /** Containers start, but `docker events` never reports it. */
  hideStartEvent?: boolean
}>

export type FakeIsolatedDocker = Readonly<{
  executable: string
  configure: (config: FakeIsolatedDockerConfig) => void
  /** Every call so far, as its arguments. */
  calls: () => string[][]
  /** The names of the containers and volumes that still exist. */
  leftovers: () => Readonly<{ containers: string[]; volumes: string[] }>
  /** The files of the one volume that exists, by path, as text. */
  volumeFiles: () => Record<string, string>
}>

export function createFakeIsolatedDocker(
  root: string,
  config: FakeIsolatedDockerConfig = {},
): FakeIsolatedDocker {
  const directory = join(root, "fake-docker")
  mkdirSync(directory, { recursive: true })
  const executable = join(directory, "docker")
  const configure = (next: FakeIsolatedDockerConfig): void =>
    writeFileSync(
      join(directory, "config.json"),
      JSON.stringify({ images: { [FAKE_IMAGE]: { id: FAKE_IMAGE_ID } }, ...next }),
    )
  configure(config)
  const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`
  writeFileSync(
    executable,
    `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(CLI)} ${quote(directory)} "$@"\n`,
  )
  chmodSync(executable, 0o755)
  const state = (): {
    containers: Record<string, { name: string }>
    volumes: Record<string, { files: Record<string, { data: string }> }>
  } =>
    existsSync(join(directory, "state.json"))
      ? JSON.parse(readFileSync(join(directory, "state.json"), "utf8"))
      : { containers: {}, volumes: {} }
  return {
    executable,
    configure,
    calls: () =>
      existsSync(join(directory, "log.jsonl"))
        ? readFileSync(join(directory, "log.jsonl"), "utf8")
            .split("\n")
            .filter((line) => line.length > 0)
            .map((line) => (JSON.parse(line) as { argv: string[] }).argv)
        : [],
    leftovers: () => ({
      containers: Object.values(state().containers).map((container) => container.name),
      volumes: Object.keys(state().volumes),
    }),
    volumeFiles: () =>
      Object.fromEntries(
        Object.values(state().volumes).flatMap((volume) =>
          Object.entries(volume.files).map(([path, file]) => [
            path,
            Buffer.from(file.data, "base64").toString("utf8"),
          ]),
        ),
      ),
  }
}

/** A fake program: the lines after `#!fake` are its directives. */
export function fakeProgram(...directives: string[]): string {
  return `${["#!fake", ...directives].join("\n")}\n`
}

/** Files for a new workspace, by path. A path that ends with `*` is an executable file without it. */
export function seedFiles(files: Readonly<Record<string, string>>): IsolatedProgramFile[] {
  return Object.entries(files).map(([name, text]) => ({
    path: name.replace(/\*$/u, ""),
    mode: name.endsWith("*") ? "100755" : "100644",
    bytes: Buffer.from(text),
  }))
}
