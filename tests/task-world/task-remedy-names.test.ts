import { existsSync, readdirSync, readFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"

import { type TaskFailure, taskRemedy } from "../../src/application/task-world/task-remedy.js"
import * as texts from "../../src/application/task-world/task-remedy-text.js"
import { runTaskCli } from "../../src/cli/task.js"

/*
 * Every sentence must name things that exist and steps that can work. The checks read each sentence
 * in both languages, so a new sentence is checked without a new test.
 */

const ROOT = resolve(import.meta.dirname, "../..")
const PACKAGE = "node_modules/@ntts9990/goppi/"

function sentences(value: unknown, path = ""): (readonly [string, texts.RemedyText])[] {
  if (typeof value !== "object" || value === null) return []
  if ("en" in value && "ko" in value) return [[path, value as texts.RemedyText]]
  return Object.entries(value).flatMap(([key, entry]) => sentences(entry, `${path}/${key}`))
}
const all = sentences({ ...texts })

/** The options of each `goppi task` command, read from the help the commands print. */
const commands = new Map<string, Set<string>>()
/** Every name in the source outside the sentences: file fields, states and codes. */
const names = new Set<string>()

async function readHelp(argv: readonly string[]): Promise<void> {
  let help = ""
  await runTaskCli(argv, {
    cwd: ROOT,
    stdout: (part) => {
      help += part
    },
    stderr: () => {},
  })
  const usage = help.slice(0, help.indexOf("\n\n"))
  for (const block of usage.split(/(?=goppi task )/u).slice(1)) {
    const command = /^goppi (task(?: test)? [a-z]+)/u.exec(block)?.[1]
    if (command === undefined) continue
    commands.set(command, new Set(block.match(/--[a-z][a-z-]*/gu) ?? []))
  }
}

beforeAll(async () => {
  await readHelp(["--help"])
  await readHelp(["test", "--help"])
  for (const entry of readdirSync(join(ROOT, "src"), { recursive: true, encoding: "utf8" })) {
    if (!entry.endsWith(".ts") || basename(entry).startsWith("task-remedy")) continue
    const source = readFileSync(join(ROOT, "src", entry), "utf8")
    for (const name of source.match(/\b[a-z]+(?:_[a-z0-9]+)+\b/gu) ?? []) names.add(name)
  }
})

afterEach(() => {
  vi.unstubAllEnvs()
})

const packaged: readonly string[] = JSON.parse(
  readFileSync(join(ROOT, "package.json"), "utf8"),
).files

/** What a sentence tells a person to use that is not there. */
function problems(text: string): string[] {
  const found: string[] = []
  const sources: Readonly<Record<string, Readonly<{ source: string }>>> = texts.TASK_IMAGE_SOURCES

  // A clause that pulls must name its image, and every image it names must be one to pull.
  for (const clause of text.split(/[;,]|\.(?= |$)/u)) {
    if (!/\bpull|내려받|풀 ?(?:하|받)/iu.test(clause)) continue
    const images = Object.keys(sources).filter((field) =>
      new RegExp(`(?<![a-z_])${field}(?![a-z_])`, "u").test(clause),
    )
    if (images.length === 0) found.push(`pulls an image without its field: ${clause.trim()}`)
    for (const image of images)
      if (sources[image]?.source !== "pulled") found.push(`pulls the built image ${image}`)
  }

  const options = new Set([...commands.values()].flatMap((known) => [...known]))
  for (const [, command = "", tail = ""] of text.matchAll(
    /goppi (task(?: test)?(?: (?!test\b)[a-z]+)?)((?: --[a-z][a-z-]*)*)/gu,
  )) {
    const known = commands.get(command)
    // `goppi task --help` and `goppi task test --help` print the help itself.
    if (
      known === undefined &&
      !(
        command
          .split(" ")
          .at(-1)
          ?.match(/^(?:task|test)$/u) && / --help/u.test(tail)
      )
    )
      found.push(`no command goppi ${command}`)
    for (const option of tail.match(/--[a-z][a-z-]*/gu) ?? [])
      if (option !== "--help" && known !== undefined && !known.has(option))
        found.push(`goppi ${command} has no ${option}`)
  }
  for (const option of text.match(/(?<![\w-])--[a-z][a-z-]*/gu) ?? [])
    if (option !== "--help" && !options.has(option)) found.push(`no option ${option}`)

  // Files of goppi: by the path in the installed package, or by a name that ends like one.
  for (const [path] of text.matchAll(
    /(?:[\w@.-]+\/)+[\w@.-]*\w|\b[\w-]+\.(?:sh|[cm]?[jt]s|md|json)\b/gu,
  )) {
    const inside = path.startsWith(PACKAGE) ? path.slice(PACKAGE.length) : path
    if (!existsSync(join(ROOT, inside))) found.push(`no file ${path}`)
    else if (!packaged.some((entry) => inside === entry || inside.startsWith(`${entry}/`)))
      found.push(`${path} is not in the package`)
  }

  for (const name of text.replaceAll(PACKAGE, "").match(/\b[a-z]+(?:_[a-z0-9]+)+\b/gu) ?? [])
    if (!names.has(name)) found.push(`no name ${name}`)
  return found
}

/** Tables a run can answer from after it used the grant: the same command can never work again. */
const AFTER_THE_RUN = {
  RUN_DOCKER_REMEDIES: texts.RUN_DOCKER_REMEDIES,
  RUN_GATE_REMEDIES: texts.RUN_GATE_REMEDIES,
  RUN_OUTCOME_REMEDIES: texts.RUN_OUTCOME_REMEDIES,
  RUN_PROVIDER_REMEDIES: texts.RUN_PROVIDER_REMEDIES,
  PROVIDER_CONTACT_REMEDIES: texts.PROVIDER_CONTACT_REMEDIES,
  HTTP_REMEDIES: texts.HTTP_REMEDIES,
  RUN_FALLBACK_REMEDY: texts.RUN_FALLBACK_REMEDY,
  ATTEMPT_STEP_REMEDIES: texts.ATTEMPT_STEP_REMEDIES,
  FINISHED_ATTEMPT_REMEDIES: texts.FINISHED_ATTEMPT_REMEDIES,
  GRANT_UNKNOWN_REMEDY: texts.GRANT_UNKNOWN_REMEDY,
}
const REPEATS =
  /same (?:goppi task run )?command|repeat (?:your|the) command|goppi task run again|같은 (?:goppi task run )?명령|goppi task run[을를]? 다시/iu

describe("the names in the task remedies", () => {
  it("reads the commands and names it compares with", () => {
    expect([...commands.keys()]).toEqual(
      expect.arrayContaining(["task create", "task run", "task evaluate", "task test create"]),
    )
    expect(commands.get("task run")).toContain("--grant-file")
    expect(commands.get("task create")).not.toContain("--grant-file")
    expect(names.size).toBeGreaterThan(1000)
    expect(all.length).toBeGreaterThan(150)
  })

  it("exist, and no sentence pulls an image that a person builds", () => {
    const wrong = all.flatMap(([path, { en, ko }]) =>
      [en, ko].flatMap((text) => problems(text).map((problem) => `${path}: ${problem}`)),
    )
    expect(wrong).toEqual([])
  })

  it("declares the build script of every built image, and it is in the package", () => {
    for (const image of Object.values(texts.TASK_IMAGE_SOURCES))
      if (image.source === "built") {
        expect(problems(`Run bash ${PACKAGE}${image.script} again.`)).toEqual([])
        expect(readFileSync(join(ROOT, "docs/TASK_QUICKSTART.md"), "utf8")).toContain(
          `\nbash ${PACKAGE}${image.script}\n`,
        )
      }
  })

  it.each([
    ["Run docker pull with the pi_image_repo_digest value.", "pulls the built image"],
    ["정책 파일의 pi_image_repo_digest 값으로 docker pull을 실행하세요.", "pulls the built image"],
    ["정책 파일의 pi_image_repo_digest 이미지를 내려받으세요.", "pulls the built image"],
    ["Run docker pull with both image values from the policy file.", "without its field"],
    ["정책 파일의 두 이미지 값으로 docker pull을 실행하세요.", "without its field"],
    ["Run goppi task rebuild.", "no command goppi task rebuild"],
    ["goppi task test make를 실행하세요.", "no command goppi task test make"],
    ["Run goppi task show --private.", "goppi task show has no --private"],
    ["--image에 경로를 쓰세요.", "no option --image"],
    ["Run bash node_modules/@ntts9990/goppi/docker/pi-1.7.0/build-and-inspect.sh.", "no file"],
    ["build-image.sh를 실행하세요.", "no file"],
    ["Run bash scripts/install-quality-hook.sh.", "is not in the package"],
    ["Set pi_image_digest in the policy file.", "no name pi_image_digest"],
  ])("would not accept: %s", (text, problem) => {
    expect(problems(text).join("\n")).toContain(problem)
  })
})

describe("the steps in the task remedies", () => {
  it("never repeat the command after a run, in both languages", () => {
    const after = sentences(AFTER_THE_RUN)
    expect(after.length).toBeGreaterThan(80)
    for (const [path, { en, ko }] of after)
      for (const text of [en, ko]) expect(text, path).not.toMatch(REPEATS)
    for (const wrong of ["Then run the same command again.", "같은 명령을 다시 실행하세요."])
      expect(wrong).toMatch(REPEATS)
  })

  it("never repeat a command whose grant is used, in both languages", () => {
    for (const locale of ["C", "ko_KR.UTF-8"]) {
      vi.stubEnv("LC_ALL", locale)
      for (const code of Object.keys(texts.RUN_REFUSAL_REMEDIES)) {
        // Reading the same evidence once more can work; the sentence says what to do if not.
        if (code === "execution_evidence_invalid") continue
        for (const nextAction of [
          "resolve_unstarted_claim",
          "recover_attempt",
          "evaluate_attempt",
          "preserve_evidence",
        ]) {
          const failure: TaskFailure = {
            action: "run",
            code,
            refused: true,
            grantConsumption: "consumed",
            nextAction,
          }
          expect(taskRemedy(failure), `${locale} ${code} ${nextAction}`).not.toMatch(REPEATS)
        }
      }
    }
  })

  it("are the same step in both languages", () => {
    for (const [path, { en, ko }] of all) {
      expect(/같은 (?:goppi task \w+ )?명령/u.test(ko), path).toBe(
        /same (?:goppi task \w+ )?command/iu.test(en),
      )
      expect(/새 과제/u.test(ko), path).toBe(/new task/u.test(en))
    }
  })
})
