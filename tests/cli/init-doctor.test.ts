import { execFileSync, fork } from "node:child_process"
import { once } from "node:events"
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it, vi } from "vitest"
import { nativeNodeRefusal } from "../../src/application/assembly/try.js"
import { checkConfigMigration } from "../../src/application/config.js"
import { runCli } from "../../src/cli/run.js"
import { safeHostEnvironment } from "../../src/commands/environment.js"
import { sealProjectConfig } from "../../src/project/contracts.js"
import { openNonBlockingNoFollow } from "../../src/project/file-descriptors.js"
import {
  HOMEBREW_NODE_COMMANDS,
  machOExecutable,
  OFFICIAL_NODE_COMMANDS,
} from "../support/mach-o-fixture.js"
import { temporaryDirectory } from "../support/temporary-directory.js"

const fixtureDirectory = join(dirname(fileURLToPath(import.meta.url)), "../fixtures/cli")

// Passes every open through, so a test can make opening one file fail with an injected error.
vi.mock("../../src/project/file-descriptors.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/project/file-descriptors.js")>()
  return { ...actual, openNonBlockingNoFollow: vi.fn(actual.openNonBlockingNoFollow) }
})
const { openNonBlockingNoFollow: realOpenNonBlockingNoFollow } = await vi.importActual<
  typeof import("../../src/project/file-descriptors.js")
>("../../src/project/file-descriptors.js")

describe("init and doctor CLI", () => {
  it.each([
    { operation: "config", target: "config.json", expectedCode: "PROJECT_CONFIG_INVALID" },
    { operation: "doctor", target: "config.json", expectedCode: "PROJECT_CONFIG_INVALID" },
    { operation: "doctor", target: "policy.json", expectedCode: "POLICY_INVALID" },
  ])(
    "$operation refuses a FIFO at .goppi/$target without waiting for a writer",
    async ({ operation, target, expectedCode }) => {
      const root = await readyProject()
      const path = join(root, ".goppi", target)
      await unlink(path)
      execFileSync("mkfifo", ["-m", "600", path])

      const result = await probeSpecialFile(root, operation)

      expect(result).toMatchObject({ status: "rejected", exitCode: 3 })
      expect(JSON.stringify(result)).toContain(expectedCode)
      expect((await lstat(path)).isFIFO()).toBe(true)
    },
  )

  it("keeps accepting regular config and policy files with mode 0644", async () => {
    const root = await readyProject()
    await Promise.all([
      chmod(join(root, ".goppi"), 0o755),
      chmod(join(root, ".goppi/config.json"), 0o644),
      chmod(join(root, ".goppi/policy.json"), 0o644),
    ])
    const output = outputCapture()

    const exitCode = await runCli(
      ["doctor", "--json"],
      context(root, output, { PATH: join(root, "bin") }),
    )

    expect(exitCode).toBe(0)
    expect(JSON.parse(output.stdout)).toMatchObject({ status: "ready" })
  })

  it.each([
    { version: "24.20.0", supported: true },
    { version: "24.0.0", supported: true },
    { version: "26.15.1", supported: true },
    { version: "26.16.0", supported: true },
    { version: "26.15.0", supported: false },
    { version: "26.0.0", supported: false },
    { version: "22.19.0", supported: false },
    { version: "25.2.0", supported: false },
    { version: "27.0.0", supported: false },
    { version: "24.invalid", supported: false },
  ])("reports Node $version support consistently", async ({ version, supported }) => {
    const root = await readyProject()
    const output = outputCapture()
    const exitCode = await runCli(["doctor", "--json"], {
      ...context(root, output, { PATH: join(root, "bin") }),
      nodeVersion: version,
    })

    expect(exitCode).toBe(supported ? 0 : 3)
    expect(JSON.parse(output.stdout).checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: supported ? "NODE_VERSION_SUPPORTED" : "NODE_VERSION_UNSUPPORTED",
          status: supported ? "pass" : "fail",
          ...(supported
            ? {}
            : { remediation_command: "use Node.js 24.x or 26.x (26.15.1 or later)" }),
        }),
      ]),
    )
  })

  it.each(["25.2.0", "26.15.0"])(
    "refuses Node %s before initial config binds its executable",
    async (version) => {
      const root = await mkdtemp(join(tmpdir(), "goppi-unsupported-init-"))
      await mkdir(join(root, "harness"))
      const original = Object.getOwnPropertyDescriptor(process.versions, "node")
      try {
        Object.defineProperty(process.versions, "node", { value: version, configurable: true })
        for (const format of ["--json-envelope", "--human"]) {
          const output = outputCapture()
          const exit = await runCli(["init", "--target", "harness", format], context(root, output))
          expect(exit).toBe(3)
          if (format === "--json-envelope") {
            expect(JSON.parse(output.stdout)).toMatchObject({
              status: "refused",
              data: {
                failure_code: "NODE_VERSION_UNSUPPORTED",
                remediation: expect.stringContaining("Use Node.js 24.x or 26.x (26.15.1 or later)"),
              },
            })
          } else {
            expect(output.stdout).toContain("NODE_VERSION_UNSUPPORTED")
            expect(output.stdout).toContain("Use Node.js 24.x or 26.x (26.15.1 or later)")
          }
          expect(output.stdout).not.toContain(root)
          expect(await readdir(root)).toEqual(["harness"])
        }
      } finally {
        if (original !== undefined) Object.defineProperty(process.versions, "node", original)
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it("initializes native project without Docker", async () => {
    // Given
    const root = await temporaryDirectory("goppi-native-init-")
    await mkdir(join(root, "harness"))
    const initialized = outputCapture()
    await runCli(["init", "--target", "harness"], context(root, initialized))
    // When
    const output = outputCapture()
    const exitCode = await runCli(
      ["doctor", "--json"],
      context(root, output, { PATH: "", GOPPI_DOCKER_EXECUTABLE: "/missing" }),
    )
    // Then
    expect(exitCode).toBe(0)
    expect(
      JSON.parse(await readFile(join(root, ".goppi/policy.json"), "utf8")).sandbox
        .container_required_for_automation,
    ).toBe(false)
    expect(
      JSON.parse(output.stdout).checks.filter((check: { code: string }) =>
        /DOCKER|CREDENTIAL|CONTAINER/.test(check.code),
      ),
    ).toEqual([])
  })

  it("creates deterministic templates without overwriting authored files", async () => {
    // Given
    const root = await temporaryDirectory("goppi-init-")
    await mkdir(join(root, "harness"))
    const first = outputCapture()
    await runCli(["init", "--target", "./harness"], context(root, first))
    const configPath = join(root, ".goppi/config.json")
    await writeFile(configPath, '{"authored":true}\n', "utf8")

    // When
    const second = outputCapture()
    const exitCode = await runCli(["init", "--target", "./different"], context(root, second))

    // Then
    expect(exitCode).toBe(0)
    expect(await readFile(configPath, "utf8")).toBe('{"authored":true}\n')
    expect(JSON.parse(second.stdout)).toMatchObject({
      command: "init",
      existing: expect.arrayContaining([".goppi/config.json"]),
    })
  })

  it("reports ready with fixture executables and redacts credential values", async () => {
    // Given
    const root = await readyProject()
    const output = outputCapture()

    // When
    const exitCode = await runCli(
      ["doctor", "--json"],
      context(root, output, {
        OPENAI_API_KEY: "must-never-appear",
        PATH: join(root, "bin"),
      }),
    )

    // Then
    expect(exitCode).toBe(0)
    expect(output.stdout).not.toContain("must-never-appear")
    const report = JSON.parse(output.stdout)
    expect(report.status).toBe("ready")
    expect(report.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "PI_EXECUTABLE_FOUND", status: "pass" }),
        expect.objectContaining({ code: "CREDENTIAL_OPENAI_PRESENT", present: true }),
      ]),
    )
  })

  it("names a Node.js that loads libnode next to itself as a setup gap with its remedy", async () => {
    // Given
    const root = await readyProject()
    const node = join(root, "bin", "homebrew-like-node")
    await writeFile(node, machOExecutable(HOMEBREW_NODE_COMMANDS), { mode: 0o755 })
    const original = Object.getOwnPropertyDescriptor(process, "execPath")
    try {
      Object.defineProperty(process, "execPath", { value: node, configurable: true })
      // When
      const json = outputCapture()
      const jsonExit = await runCli(
        ["doctor", "--json"],
        context(root, json, { PATH: join(root, "bin") }, "darwin"),
      )
      const human = outputCapture()
      const humanExit = await runCli(
        ["doctor", "--human"],
        context(root, human, { PATH: join(root, "bin") }, "darwin"),
      )
      // Then
      const guidance = expect.stringContaining(
        "loads @rpath/libnode.147.dylib from a path relative to its own location",
      )
      expect(jsonExit).toBe(2)
      expect(JSON.parse(json.stdout)).toMatchObject({ status: "setup_incomplete", exit_code: 2 })
      expect(JSON.parse(json.stdout).checks).toContainEqual({
        category: "system",
        code: "NODE_EXECUTABLE_LOCATION_DEPENDENT",
        status: "fail",
        fix_guide: guidance,
      })
      expect(humanExit).toBe(2)
      expect(human.stdout).toContain("NODE_EXECUTABLE_LOCATION_DEPENDENT")
      expect(human.stdout).toContain("from nodejs.org, nvm or fnm")
    } finally {
      if (original !== undefined) Object.defineProperty(process, "execPath", original)
    }
  })

  it("passes a verified self-contained Mach-O Node.js", async () => {
    const root = await readyProject()
    const node = join(root, "bin", "official-like-node")
    await writeFile(node, machOExecutable(OFFICIAL_NODE_COMMANDS), { mode: 0o755 })
    const original = Object.getOwnPropertyDescriptor(process, "execPath")
    try {
      Object.defineProperty(process, "execPath", { value: node, configurable: true })
      const output = outputCapture()
      const exitCode = await runCli(
        ["doctor", "--json"],
        context(root, output, { PATH: join(root, "bin") }, "darwin"),
      )
      expect(exitCode).toBe(0)
      expect(JSON.parse(output.stdout).checks).toContainEqual({
        category: "system",
        code: "NODE_EXECUTABLE_SELF_CONTAINED",
        status: "pass",
      })
    } finally {
      if (original !== undefined) Object.defineProperty(process, "execPath", original)
    }
  })

  it("verifies Linux linkage and reports unchecked ELF or unreadable executables", async () => {
    const root = await readyProject()
    const elfNode = join(root, "bin", "linux-node")
    await writeFile(
      elfNode,
      Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]), Buffer.alloc(57)]),
      { mode: 0o755 },
    )
    const unreadableNode = join(root, "bin", "unreadable-node")
    await writeFile(unreadableNode, machOExecutable(HOMEBREW_NODE_COMMANDS), { mode: 0o755 })
    await chmod(unreadableNode, 0o111)
    const original = Object.getOwnPropertyDescriptor(process, "execPath")
    try {
      // Linux platform injection (even when host process.execPath is macOS Mach-O)
      const linuxOut = outputCapture()
      const linuxExit = await runCli(
        ["doctor", "--json"],
        context(root, linuxOut, { PATH: join(root, "bin") }, "linux"),
      )
      expect(linuxExit).toBe(0)
      const linuxReport = JSON.parse(linuxOut.stdout)
      expect(linuxReport.status).toBe("ready")
      expect(linuxReport.checks).toContainEqual({
        category: "system",
        code: "NODE_EXECUTABLE_LINKAGE_VERIFIED",
        status: "pass",
      })
      expect(
        linuxReport.checks.some(
          (check: { code: string }) => check.code === "NODE_EXECUTABLE_SELF_CONTAINED",
        ),
      ).toBe(false)

      // ELF executable on darwin
      Object.defineProperty(process, "execPath", { value: elfNode, configurable: true })
      const elfOut = outputCapture()
      const elfExit = await runCli(
        ["doctor", "--json"],
        context(root, elfOut, { PATH: join(root, "bin") }, "darwin"),
      )
      expect(elfExit).toBe(0)
      const elfReport = JSON.parse(elfOut.stdout)
      expect(elfReport.checks).toContainEqual({
        category: "system",
        code: "NODE_EXECUTABLE_LINKAGE_UNCHECKED",
        status: "advisory",
        detail: "not_mach_o",
        fix_guide: expect.stringContaining("Mach-O"),
      })
      expect(
        elfReport.checks.some(
          (check: { code: string }) => check.code === "NODE_EXECUTABLE_SELF_CONTAINED",
        ),
      ).toBe(false)

      // Unreadable executable (EACCES) on darwin
      if (process.geteuid?.() !== 0) {
        Object.defineProperty(process, "execPath", { value: unreadableNode, configurable: true })
        const unreadableOut = outputCapture()
        const unreadableExit = await runCli(
          ["doctor", "--json"],
          context(root, unreadableOut, { PATH: join(root, "bin") }, "darwin"),
        )
        expect(unreadableExit).toBe(0)
        const unreadableReport = JSON.parse(unreadableOut.stdout)
        expect(unreadableReport.checks).toContainEqual({
          category: "system",
          code: "NODE_EXECUTABLE_LINKAGE_UNCHECKED",
          status: "advisory",
          detail: "unreadable",
          fix_guide: expect.stringContaining("could not be read"),
        })
        expect(
          unreadableReport.checks.some(
            (check: { code: string }) => check.code === "NODE_EXECUTABLE_SELF_CONTAINED",
          ),
        ).toBe(false)
      }
    } finally {
      if (original !== undefined) Object.defineProperty(process, "execPath", original)
      await chmod(unreadableNode, 0o600).catch(() => {})
    }
  })

  it("reports the same Linux linkage refusal as try", async () => {
    const root = await readyProject()
    const node = join(root, "bin", "invalid-linux-node")
    const bytes = Buffer.alloc(64)
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(bytes)
    bytes.writeBigUInt64LE(4096n, 32)
    bytes.writeUInt16LE(56, 54)
    bytes.writeUInt16LE(1, 56)
    await writeFile(node, bytes, { mode: 0o755 })
    const original = Object.getOwnPropertyDescriptor(process, "execPath")
    try {
      Object.defineProperty(process, "execPath", { value: node, configurable: true })
      const output = outputCapture()
      await runCli(
        ["doctor", "--json"],
        context(root, output, { PATH: join(root, "bin") }, "linux"),
      )
      expect(JSON.parse(output.stdout).checks).toContainEqual({
        category: "system",
        code: "NODE_EXECUTABLE_LOCATION_DEPENDENT",
        status: "fail",
        fix_guide: expect.stringContaining("cannot pin a library"),
      })
      await expect(nativeNodeRefusal(node)).resolves.toMatchObject({
        failure_code: "NODE_EXECUTABLE_LOCATION_DEPENDENT",
      })
    } finally {
      if (original !== undefined) Object.defineProperty(process, "execPath", original)
    }
  })

  it.each([
    ["EIO", "check that file and the disk it is on"],
    ["UNKNOWN", "check that file and the disk it is on"],
    [
      "EMFILE",
      "too many files are open, so close files other programs hold open or raise the limit (ulimit -n)",
    ],
    [
      "ENFILE",
      "too many files are open, so close files other programs hold open or raise the limit (ulimit -n)",
    ],
  ])(
    "reports a Node.js whose reading fails with %s as unchecked and keeps every other check",
    async (code, advice) => {
      const root = await readyProject()
      const node = join(root, "bin", "failing-node")
      await writeFile(node, machOExecutable(HOMEBREW_NODE_COMMANDS), { mode: 0o755 })
      const target = await realpath(node)
      const otherChecks = (report: { checks: { code: string }[] }) =>
        report.checks.filter((check) => !check.code.startsWith("NODE_EXECUTABLE_"))
      vi.mocked(openNonBlockingNoFollow).mockImplementation(async (path) => {
        if (path === target)
          throw Object.assign(new Error(`${code}: injected`), { code, syscall: "open" })
        return realOpenNonBlockingNoFollow(path)
      })
      const original = Object.getOwnPropertyDescriptor(process, "execPath")
      try {
        const baseline = outputCapture()
        await runCli(
          ["doctor", "--json"],
          context(root, baseline, { PATH: join(root, "bin") }, "darwin"),
        )
        Object.defineProperty(process, "execPath", { value: node, configurable: true })
        const output = outputCapture()
        const exitCode = await runCli(
          ["doctor", "--json"],
          context(root, output, { PATH: join(root, "bin") }, "darwin"),
        )
        expect(exitCode).toBe(0)
        const report = JSON.parse(output.stdout)
        expect(otherChecks(report)).toEqual(otherChecks(JSON.parse(baseline.stdout)))
        expect(report).toMatchObject({ schema: "goppi.doctor.v1", status: "ready", exit_code: 0 })
        expect(report.checks).toContainEqual({
          category: "system",
          code: "NODE_EXECUTABLE_LINKAGE_UNCHECKED",
          status: "advisory",
          detail: "read_failed",
          fix_guide: expect.stringContaining(
            `reading the Node.js executable failed with ${code}; ${advice}`,
          ),
        })
        expect(output.stdout).not.toContain("injected")
      } finally {
        if (original !== undefined) Object.defineProperty(process, "execPath", original)
        vi.mocked(openNonBlockingNoFollow).mockImplementation(realOpenNonBlockingNoFollow)
      }
    },
  )

  it("reports exact missing Pi code without changing project files", async () => {
    // Given
    const root = await readyProject()
    const before = await fingerprint(root)
    const output = outputCapture()

    // When
    const exitCode = await runCli(
      ["doctor", "--json"],
      context(root, output, { PATH: join(root, "empty-bin") }),
    )

    // Then
    expect(exitCode).toBe(2)
    expect(JSON.parse(output.stdout).checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "PI_EXECUTABLE_MISSING", status: "fail" }),
      ]),
    )
    expect(await fingerprint(root)).toEqual(before)
  })

  it("reports a configured OMP executable distinctly", async () => {
    // Given
    const root = await readyProject()
    const configPath = join(root, ".goppi/config.json")
    const config = JSON.parse(await readFile(configPath, "utf8"))
    const { content_digest: _digest, ...payload } = config
    await writeFile(
      configPath,
      `${JSON.stringify(sealProjectConfig({ ...payload, runner: { ...payload.runner, executable: "omp" } }))}\n`,
      "utf8",
    )
    await writeFile(join(root, "bin/omp"), await readFile(join(fixtureDirectory, "pi.mjs")))
    await chmod(join(root, "bin/omp"), 0o755)
    const output = outputCapture()

    // When
    const exitCode = await runCli(
      ["doctor", "--json"],
      context(root, output, { PATH: join(root, "bin") }),
    )

    // Then
    expect(exitCode).toBe(0)
    expect(output.stdout).toContain("OMP_EXECUTABLE_FOUND")
  })

  it("does not fail Pi/verifier executable checks for a Docker executor project, but still needs Docker", async () => {
    // Given: goppi init's own default policy (sandbox.container_required_for_automation: true)
    const root = await dockerExecutorProject()
    const output = outputCapture()

    // When: the host PATH has neither pi, goppi-verifier, nor docker
    const exitCode = await runCli(
      ["doctor", "--json"],
      context(root, output, { PATH: join(root, "no-such-bin") }),
    )

    // Then: readiness now depends on Docker itself, not on host pi/goppi-verifier
    expect(exitCode).toBe(2)
    const report = JSON.parse(output.stdout)
    expect(report.status).toBe("setup_incomplete")
    expect(report.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "PI_EXECUTABLE_NOT_APPLICABLE", status: "advisory" }),
        expect.objectContaining({ code: "VERIFIER_EXECUTABLE_NOT_APPLICABLE", status: "advisory" }),
        expect.objectContaining({ code: "DOCKER_EXECUTABLE_MISSING", status: "fail" }),
      ]),
    )
    expect(
      report.checks.some((check: { code: string }) =>
        ["PI_EXECUTABLE_MISSING", "VERIFIER_EXECUTABLE_MISSING"].includes(check.code),
      ),
    ).toBe(false)
  })

  it("reports ready for a Docker executor project once Docker is on PATH", async () => {
    // Given: goppi init's own default policy, plus a `docker` executable on host PATH. The env
    // goes through safeHostEnvironment, the same filter the real CLI entry applies before
    // doctor ever sees it (src/cli.ts).
    const root = await dockerExecutorProject()
    await mkdir(join(root, "bin"))
    await writeFile(join(root, "bin/docker"), await readFile(join(fixtureDirectory, "pi.mjs")))
    await chmod(join(root, "bin/docker"), 0o755)
    const output = outputCapture()

    // When
    const exitCode = await runCli(
      ["doctor", "--json"],
      context(root, output, safeHostEnvironment({ PATH: join(root, "bin") })),
    )

    // Then
    expect(exitCode).toBe(0)
    const report = JSON.parse(output.stdout)
    expect(report.status).toBe("ready")
    expect(report.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "PI_EXECUTABLE_NOT_APPLICABLE", status: "advisory" }),
        expect.objectContaining({ code: "VERIFIER_EXECUTABLE_NOT_APPLICABLE", status: "advisory" }),
        expect.objectContaining({ code: "DOCKER_EXECUTABLE_FOUND", status: "pass" }),
      ]),
    )
  })

  it("(A) reports FOUND for a valid GOPPI_DOCKER_EXECUTABLE even with no docker on PATH", async () => {
    // Given: a real, executable GOPPI_DOCKER_EXECUTABLE that is not reachable via PATH at all.
    // Routed through safeHostEnvironment, exactly as the real CLI entry does (src/cli.ts) before
    // handing env to doctor -- this is the path the round-1 fix silently dropped the variable on.
    const root = await dockerExecutorProject()
    const dockerPath = join(root, "custom-docker")
    await writeFile(dockerPath, await readFile(join(fixtureDirectory, "pi.mjs")))
    await chmod(dockerPath, 0o755)
    const output = outputCapture()

    // When
    const exitCode = await runCli(
      ["doctor", "--json"],
      context(
        root,
        output,
        safeHostEnvironment({
          PATH: join(root, "no-such-bin"),
          GOPPI_DOCKER_EXECUTABLE: dockerPath,
        }),
      ),
    )

    // Then
    expect(exitCode).toBe(0)
    expect(JSON.parse(output.stdout).checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "DOCKER_EXECUTABLE_FOUND", status: "pass" }),
      ]),
    )
  })

  it("(B) reports MISSING for a bad GOPPI_DOCKER_EXECUTABLE even with docker on PATH, matching the executor", async () => {
    // Given: `docker` really is on PATH, but GOPPI_DOCKER_EXECUTABLE names a path that does not
    // exist. createLocalDockerCommandPort / resolveDockerExecutable always prefer an explicitly
    // configured executable over a PATH search (src/runtime/docker-cli.ts), so the executor would
    // refuse too; doctor must agree, not report a false FOUND from the PATH fallback.
    const root = await dockerExecutorProject()
    await mkdir(join(root, "bin"))
    await writeFile(join(root, "bin/docker"), await readFile(join(fixtureDirectory, "pi.mjs")))
    await chmod(join(root, "bin/docker"), 0o755)
    const output = outputCapture()

    // When
    const exitCode = await runCli(
      ["doctor", "--json"],
      context(
        root,
        output,
        safeHostEnvironment({
          PATH: join(root, "bin"),
          GOPPI_DOCKER_EXECUTABLE: join(root, "no-such-docker"),
        }),
      ),
    )

    // Then
    expect(exitCode).toBe(2)
    expect(JSON.parse(output.stdout).checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "DOCKER_EXECUTABLE_MISSING", status: "fail" }),
      ]),
    )
  })

  it("reports MISSING when GOPPI_DOCKER_EXECUTABLE names a directory", async () => {
    // Given
    const root = await dockerExecutorProject()
    const output = outputCapture()
    // When
    const exitCode = await runCli(
      ["doctor", "--json"],
      context(root, output, safeHostEnvironment({ GOPPI_DOCKER_EXECUTABLE: root })),
    )
    // Then
    expect(exitCode).toBe(2)
    expect(JSON.parse(output.stdout).checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "DOCKER_EXECUTABLE_MISSING", status: "fail" }),
      ]),
    )
  })

  it("does not claim the configured executable itself runs inside the Docker image", async () => {
    // Given: the fix_guide must describe the sealed docker-plan's runner/verifier, not literally
    // assert that this project config's executable field is what runs inside the image.
    const root = await dockerExecutorProject()
    const output = outputCapture()

    // When
    await runCli(["doctor", "--json"], context(root, output, { PATH: join(root, "no-such-bin") }))

    // Then
    const report = JSON.parse(output.stdout)
    const check = report.checks.find(
      (candidate: { code: string }) => candidate.code === "PI_EXECUTABLE_NOT_APPLICABLE",
    )
    expect(check.fix_guide).toContain("sealed plan")
    expect(check.fix_guide).not.toMatch(/^pi runs inside/)
  })

  it("escapes control characters in a configured executable name shown in fix_guide", async () => {
    // Given: a project config whose runner executable smuggles a newline (schema-legal: an
    // internal control character survives .trim() and is not shell syntax)
    const root = await dockerExecutorProject()
    const configPath = join(root, ".goppi/config.json")
    const config = JSON.parse(await readFile(configPath, "utf8"))
    const { content_digest: _digest, ...payload } = config
    const trickyExecutable = "pi\nFAKE-ADVISORY-INJECTED-LINE"
    await writeFile(
      configPath,
      `${JSON.stringify(sealProjectConfig({ ...payload, runner: { ...payload.runner, executable: trickyExecutable } }))}\n`,
      "utf8",
    )
    const output = outputCapture()

    // When
    await runCli(["doctor", "--json"], context(root, output, { PATH: join(root, "no-such-bin") }))

    // Then: the raw newline must not reach the rendered text; it is escaped to `\x0a`
    const report = JSON.parse(output.stdout)
    const check = report.checks.find(
      (candidate: { code: string }) => candidate.code === "PI_EXECUTABLE_NOT_APPLICABLE",
    )
    expect(check.fix_guide).not.toContain("\n")
    expect(check.fix_guide).toContain("\\x0a")
  })

  it("still fails Pi/verifier executable checks for a host-path project", async () => {
    // Given: readyProject's sandbox.container_required_for_automation: false policy
    const root = await readyProject()
    const output = outputCapture()

    // When: the host PATH has neither pi nor goppi-verifier
    const exitCode = await runCli(
      ["doctor", "--json"],
      context(root, output, { PATH: join(root, "empty-bin") }),
    )

    // Then
    expect(exitCode).toBe(2)
    const report = JSON.parse(output.stdout)
    expect(report.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "PI_EXECUTABLE_MISSING", status: "fail" }),
        expect.objectContaining({ code: "VERIFIER_EXECUTABLE_MISSING", status: "fail" }),
      ]),
    )
  })

  it("reports user-owned handoffs with complete commands or non-executable guidance", async () => {
    // Given
    const root = await readyProject()
    const output = outputCapture()

    // When
    await runCli(["doctor", "--json"], context(root, output, { PATH: join(root, "bin") }))

    // Then
    const report = JSON.parse(output.stdout)
    const handoffs = report.checks.filter(
      (check: { category: string }) => check.category === "user",
    )
    expect(handoffs.map((check: { code: string }) => check.code)).toEqual([
      "USER_TARGET_HARNESS",
      "USER_VERIFIER_APPROVAL",
      "USER_PI_BUDGET",
      "USER_SCHEDULER_ACTIVATION",
    ])
    expect(
      handoffs.every((check: { remediation_command?: string; fix_guide?: string }) =>
        Boolean(check.remediation_command || check.fix_guide),
      ),
    ).toBe(true)
    expect(
      handoffs.find((check: { code: string }) => check.code === "USER_VERIFIER_APPROVAL"),
    ).toMatchObject({
      remediation_command: "goppi evalset approve --draft <draft-alias> --spec <approval-spec>",
    })
    expect(
      handoffs.find((check: { code: string }) => check.code === "USER_SCHEDULER_ACTIVATION"),
    ).toMatchObject({ fix_guide: expect.stringContaining("not available") })
    expect(output.stdout).not.toContain("goppi repeat --enable")
  })

  it.each([undefined, "OPENAI_API_KEY", "EXAMPLE_PROVIDER_API_KEY", "EXAMPLE_PROVIDER_API_KEY"])(
    "does not treat credential %s as an approved Pi execution budget",
    async (credential) => {
      const root = await readyProject()
      const output = outputCapture()
      const secret = "DOCTOR_BUDGET_SECRET_CANARY"
      const env = {
        PATH: join(root, "bin"),
        ...(credential === undefined ? {} : { [credential]: secret }),
      }
      await runCli(["doctor", "--json"], context(root, output, env))
      const report = JSON.parse(output.stdout)
      expect(report.checks).toContainEqual({
        category: "project",
        code: "BUDGETS_CONFIGURED",
        status: "advisory",
        fix_guide: expect.stringContaining("does not validate the case budgets"),
      })
      const budget = report.checks.find(
        (check: { code: string }) => check.code === "USER_PI_BUDGET",
      )
      expect(budget).toMatchObject({
        status: "advisory",
        fix_guide: expect.stringContaining("rollout_budget"),
      })
      expect(budget.remediation_command).toBeUndefined()
      expect(output.stdout + output.stderr).not.toContain(secret)
      const human = outputCapture()
      await runCli(["doctor", "--human"], context(root, human, env))
      expect(human.stdout).toContain("does not validate the case budgets")
      expect(human.stdout).toContain(
        "Credential presence does not establish an approved spending budget",
      )
      expect(human.stdout + human.stderr).not.toContain(secret)
    },
  )

  it.each(["darwin", "linux"] as const)(
    "keeps %s eligible for native execution",
    async (platform) => {
      const root = await readyProject()
      const output = outputCapture()

      const exit = await runCli(
        ["doctor", "--json"],
        context(root, output, { PATH: join(root, "bin") }, platform),
      )

      expect(exit).toBe(0)
      expect(JSON.parse(output.stdout)).toMatchObject({
        status: "ready",
        checks: expect.arrayContaining([
          { category: "system", code: "PLATFORM_SUPPORTED", status: "pass", detail: platform },
        ]),
      })
    },
  )

  it.each(["aix", "android", "freebsd", "openbsd", "sunos"] as const)(
    "refuses native readiness on unsupported %s",
    async (platform) => {
      const root = await readyProject()
      const output = outputCapture()

      const exit = await runCli(
        ["doctor", "--json"],
        context(root, output, { PATH: join(root, "bin") }, platform),
      )

      expect(exit).toBe(3)
      expect(JSON.parse(output.stdout)).toMatchObject({
        status: "unsafe",
        checks: expect.arrayContaining([
          expect.objectContaining({
            category: "system",
            code: "NATIVE_PLATFORM_UNSUPPORTED",
            status: "fail",
          }),
        ]),
      })
      expect(output.stdout).not.toContain("PLATFORM_SUPPORTED")
    },
  )

  it("returns unsafe for Windows", async () => {
    // Given
    const root = await readyProject()
    const windowsOutput = outputCapture()

    // When
    const windowsExit = await runCli(
      ["doctor", "--json"],
      context(root, windowsOutput, { PATH: join(root, "bin") }, "win32"),
    )

    // Then
    expect(windowsExit).toBe(3)
    expect(windowsOutput.stdout).toContain("WINDOWS_UNSUPPORTED")
    expect(windowsOutput.stdout).toContain("WSL2")
  })

  it("returns unsafe for invalid config digests", async () => {
    // Given
    const root = await readyProject()
    const configPath = join(root, ".goppi/config.json")
    const config = JSON.parse(await readFile(configPath, "utf8"))
    await writeFile(
      configPath,
      `${JSON.stringify({ ...config, target_root: "changed" })}\n`,
      "utf8",
    )
    const invalidOutput = outputCapture()

    // When
    const invalidExit = await runCli(
      ["doctor", "--json"],
      context(root, invalidOutput, { PATH: join(root, "bin") }),
    )

    // Then
    expect(invalidExit).toBe(3)
    expect(invalidOutput.stdout).toContain("PROJECT_CONFIG_INVALID")
  })

  it("checks migration without rewriting the project config", async () => {
    // Given
    const root = await temporaryDirectory("goppi-migrate-")
    await mkdir(join(root, ".goppi"))
    const configPath = join(root, ".goppi/config.json")
    const original = '{"schema":"goppi.project_config.v0","project_id":"legacy"}\n'
    await writeFile(configPath, original, "utf8")
    await Promise.all([chmod(join(root, ".goppi"), 0o755), chmod(configPath, 0o644)])
    const output = outputCapture()

    // When
    const exitCode = await runCli(["config", "migrate", "--check"], context(root, output))

    // Then
    expect(exitCode).toBe(2)
    expect(JSON.parse(output.stdout)).toMatchObject({
      kind: "migration_required",
      automatic: false,
    })
    expect(await readFile(configPath, "utf8")).toBe(original)
  })

  it("accepts a config at 64 KiB and refuses one byte more as a resource limit", async () => {
    const root = await readyProject()
    const configPath = join(root, ".goppi/config.json")
    const config = await readFile(configPath, "utf8")

    await writeFile(configPath, padJsonToBytes(config, 64 * 1024))
    await expect(checkConfigMigration(root)).resolves.toEqual({
      kind: "up_to_date",
      schema: "goppi.project_config.v1",
    })

    await writeFile(configPath, padJsonToBytes(config, 64 * 1024 + 1))
    const output = outputCapture()
    const exitCode = await runCli(["config", "migrate", "--check"], context(root, output))
    expect(exitCode).toBe(3)
    expect(JSON.parse(output.stdout)).toEqual({ application_code: "PROJECT_CONFIG_TOO_LARGE" })
  })

  it.each([
    { target: "config.json", expectedCode: "PROJECT_CONFIG_TOO_LARGE" },
    { target: "policy.json", expectedCode: "POLICY_TOO_LARGE" },
  ])("reports oversized $target as a resource limit", async ({ target, expectedCode }) => {
    const root = await readyProject()
    const path = join(root, ".goppi", target)
    await writeFile(path, padJsonToBytes(await readFile(path, "utf8"), 64 * 1024 + 1))
    const output = outputCapture()

    const exitCode = await runCli(
      ["doctor", "--json"],
      context(root, output, { PATH: join(root, "bin") }),
    )

    expect(exitCode).toBe(3)
    expect(JSON.parse(output.stdout)).toMatchObject({
      status: "unsafe",
      checks: expect.arrayContaining([
        expect.objectContaining({ code: expectedCode, status: "fail" }),
      ]),
    })
  })
})

function padJsonToBytes(source: string, bytes: number): string {
  const size = Buffer.byteLength(source)
  if (size > bytes) throw new Error("fixture exceeds requested size")
  return `${source}${" ".repeat(bytes - size)}`
}

async function probeSpecialFile(root: string, operation: string): Promise<unknown> {
  const child = fork(
    fileURLToPath(new URL("./fixtures/config-doctor-special-reader.ts", import.meta.url)),
    [root, operation],
    {
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: { ...process.env, OMX_ROOT: undefined, OMX_STATE_ROOT: undefined },
    },
  )
  const exited = once(child, "exit")
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("CLI reader startup timed out")), 5000)
      child.on("message", (message: { kind: string }) => {
        if (message.kind === "ready") {
          clearTimeout(timeout)
          timeout = setTimeout(() => resolve({ status: "hung" }), 1500)
        } else if (message.kind === "result") resolve(message)
      })
      child.once("error", reject)
      child.once("exit", () => reject(new Error("CLI reader exited without result")))
    })
  } finally {
    clearTimeout(timeout)
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    await exited
  }
}

type Capture = { stdout: string; stderr: string }

function outputCapture(): Capture {
  return { stdout: "", stderr: "" }
}

function context(
  cwd: string,
  capture: Capture,
  env: Readonly<Record<string, string | undefined>> = {},
  platform: NodeJS.Platform = process.platform,
) {
  return {
    cwd,
    env,
    platform,
    nodeVersion: process.versions.node,
    stdout: (text: string) => {
      capture.stdout += text
    },
    stderr: (text: string) => {
      capture.stderr += text
    },
  }
}

/**
 * A project configured for the host-path executor: its policy declares
 * sandbox.container_required_for_automation: false, so doctor still checks the runner and
 * verifier executables against the host PATH, and host fixtures are installed for it to find.
 */
async function readyProject(): Promise<string> {
  const root = await temporaryDirectory("goppi-doctor-")
  await Promise.all([mkdir(join(root, "harness")), mkdir(join(root, "bin"))])
  const output = outputCapture()
  await runCli(["init", "--target", "./harness"], context(root, output))
  await setContainerRequiredForAutomation(root, false)
  await configureLegacyCommands(root)
  for (const name of ["pi", "goppi-verifier"]) {
    const source = join(fixtureDirectory, name === "pi" ? "pi.mjs" : "verifier.mjs")
    const target = join(root, "bin", name)
    await writeFile(target, await readFile(source))
    await chmod(target, 0o755)
  }
  return root
}

/**
 * A project configured for the Docker executor path (goppi init's own default): its policy
 * declares sandbox.container_required_for_automation: true, so the runner and verifier run
 * inside the Docker executor's images and doctor must not check them against the host PATH.
 */
async function dockerExecutorProject(): Promise<string> {
  const root = await temporaryDirectory("goppi-doctor-docker-")
  await mkdir(join(root, "harness"))
  const output = outputCapture()
  await runCli(["init", "--target", "./harness"], context(root, output))
  await setContainerRequiredForAutomation(root, true)
  await configureLegacyCommands(root)
  return root
}

async function setContainerRequiredForAutomation(root: string, required: boolean): Promise<void> {
  const policyPath = join(root, ".goppi/policy.json")
  const policy = JSON.parse(await readFile(policyPath, "utf8"))
  await writeFile(
    policyPath,
    `${JSON.stringify({
      ...policy,
      sandbox: { ...policy.sandbox, container_required_for_automation: required },
    })}\n`,
    "utf8",
  )
}

async function fingerprint(root: string): Promise<readonly string[]> {
  const files = await walk(root)
  return Promise.all(
    files.map(async (path) => `${path.slice(root.length + 1)}:${await readFile(path, "hex")}`),
  )
}

async function walk(directory: string): Promise<readonly string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const nested = await Promise.all(
    entries.map((entry) => {
      const path = join(directory, entry.name)
      return entry.isDirectory() ? walk(path) : [path]
    }),
  )
  return nested.flat().sort((left, right) => left.localeCompare(right))
}

async function configureLegacyCommands(root: string): Promise<void> {
  const path = join(root, ".goppi/config.json")
  const { content_digest: _digest, ...config } = JSON.parse(await readFile(path, "utf8"))
  await writeFile(
    path,
    JSON.stringify(
      sealProjectConfig({
        ...config,
        runner: { ...config.runner, executable: "pi", argv: ["--mode", "json", "-p"] },
        verifier: { ...config.verifier, executable: "goppi-verifier" },
      }),
    ),
  )
}
