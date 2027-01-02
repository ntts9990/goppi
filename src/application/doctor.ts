import { accessSync, constants } from "node:fs"
import { access, type FileHandle, readdir } from "node:fs/promises"
import { basename, delimiter, isAbsolute, resolve } from "node:path"

import { z } from "zod"

import { AutomationPolicySchema } from "../project/automation-policy.js"
import type { ProjectConfig } from "../project/contracts.js"
import { ProjectConfigSchema } from "../project/contracts.js"
import { printableText } from "../project/display-text.js"
import { ProjectError } from "../project/errors.js"
import {
  FileReadLimitError,
  openNonBlockingNoFollow,
  readFileAtMost,
} from "../project/file-descriptors.js"
import { GOPPI_LAYOUT } from "../project/layout.js"
import { resolveDockerExecutable } from "../runtime/docker-cli.js"
import {
  inspectFileNativeLinkage,
  locationDependentNodeRemediation,
  readFailureAdvice,
} from "../runtime/native-linkage.js"
import { inspectNativeExecutable, NativeMaterialError } from "../runtime/native-material.js"
import { isSupportedNativePlatform } from "../runtime/native-platform.js"
import { isSupportedNodeVersion, SUPPORTED_NODE_TEXT } from "../runtime/node-version.js"
import { gitTrackingChecks } from "./doctor-git-tracking.js"

export const DOCTOR_EXIT = { ready: 0, incomplete: 2, unsafe: 3 } as const

const PROJECT_CONTROL_MAX_BYTES = 64 * 1024

type CheckStatus = "pass" | "fail" | "advisory"

export type DoctorCheck = Readonly<{
  readonly category: "system" | "project" | "user"
  readonly code: string
  readonly status: CheckStatus
  readonly remediation_command?: string
  readonly fix_guide?: string
  readonly present?: boolean
  readonly detail?: string | number | boolean
}>

export type DoctorReport = Readonly<{
  readonly schema: "goppi.doctor.v1"
  readonly status: "ready" | "setup_incomplete" | "unsafe"
  readonly exit_code: 0 | 2 | 3
  readonly checks: readonly DoctorCheck[]
}>

export type DoctorContext = Readonly<{
  readonly root: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly platform: NodeJS.Platform
  readonly nodeVersion: string
}>

export async function diagnoseProject(context: DoctorContext): Promise<DoctorReport> {
  const checks: DoctorCheck[] = []
  checks.push(platformCheck(context.platform), nodeCheck(context.nodeVersion))
  if (isSupportedNativePlatform(context.platform))
    checks.push(await nodeLinkageCheck(context.platform, process.execPath))
  const config = await readConfig(context.root, checks)
  if (config !== undefined) {
    await inspectConfiguredProject(context, config, checks)
  }
  checks.push(...(await gitTrackingChecks(context.root)), ...userHandoffChecks(config))
  const status = checks.some((check) => check.status === "fail" && isUnsafe(check.code))
    ? "unsafe"
    : checks.some((check) => check.status === "fail")
      ? "setup_incomplete"
      : "ready"
  return {
    schema: "goppi.doctor.v1",
    status,
    exit_code: DOCTOR_EXIT[status === "setup_incomplete" ? "incomplete" : status],
    checks,
  }
}

async function readConfig(root: string, checks: DoctorCheck[]): Promise<ProjectConfig | undefined> {
  const path = resolve(root, GOPPI_LAYOUT.config)
  try {
    const parsed = ProjectConfigSchema.safeParse(
      JSON.parse(await readRegularProjectText(path, "config.json")),
    )
    if (!parsed.success) {
      checks.push(fail("project", "PROJECT_CONFIG_INVALID", "goppi config migrate --check"))
      return undefined
    }
    checks.push({ category: "project", code: "PROJECT_CONFIG_VALID", status: "pass" })
    return parsed.data
  } catch (cause) {
    if (cause instanceof FileReadLimitError) {
      checks.push(fail("project", "PROJECT_CONFIG_TOO_LARGE", "review .goppi/config.json"))
      return undefined
    }
    if (cause instanceof SyntaxError || cause instanceof ProjectError) {
      checks.push(fail("project", "PROJECT_CONFIG_INVALID", "goppi config migrate --check"))
      return undefined
    }
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
      checks.push(fail("project", "PROJECT_CONFIG_MISSING", "goppi init --target ./harness"))
      return undefined
    }
    throw cause
  }
}

async function inspectConfiguredProject(
  context: DoctorContext,
  config: ProjectConfig,
  checks: DoctorCheck[],
): Promise<void> {
  const target = resolve(context.root, config.target_root)
  checks.push(
    await accessiblePathCheck(context.root, "PROJECT_ROOT"),
    await accessiblePathCheck(resolve(context.root, ".goppi"), "GOPPI_DIRECTORY"),
    await accessiblePathCheck(target, "TARGET_HARNESS"),
  )
  const policyOutcome = await policyCheck(context.root)
  checks.push(
    executableCheck(
      config.runner.executable,
      context,
      runnerKind(config.runner.executable),
      policyOutcome.dockerExecutor,
    ),
    executableCheck(config.verifier.executable, context, "VERIFIER", policyOutcome.dockerExecutor),
  )
  checks.push(policyOutcome.check)
  if (policyOutcome.dockerExecutor) {
    checks.push(dockerExecutableCheck(context))
  }
  checks.push(await approvedEvalsetCheck(context.root))
  checks.push({
    category: "project",
    code: "BUDGETS_CONFIGURED",
    status: "advisory",
    fix_guide:
      "Project budget defaults are configured; this does not validate the case budgets or proposal rollout_budget used by a sealed evaluation plan.",
  })
  if (config.runner.executable !== process.execPath) {
    for (const credential of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"] as const) {
      const present = Boolean(context.env[credential])
      checks.push({
        category: "project",
        code: `CREDENTIAL_${credential.replace("_API_KEY", "")}_${present ? "PRESENT" : "MISSING"}`,
        status: present ? "pass" : "advisory",
        present,
      })
    }
  }
  if (policyOutcome.dockerExecutor) {
    const containerReady = environmentValue(context.env, "GOPPI_CONTAINER_READY") === "1"
    checks.push({
      category: "project",
      code: containerReady ? "CONTAINER_CAPABILITY_PRESENT" : "CONTAINER_CAPABILITY_UNCONFIRMED",
      status: containerReady ? "pass" : "advisory",
      detail: containerReady,
    })
  }
}

function executableCheck(
  name: string,
  context: DoctorContext,
  kind: "OMP" | "PI" | "VERIFIER",
  dockerExecutor: boolean,
): DoctorCheck {
  if (dockerExecutor) {
    // The project's policy declares sandbox.container_required_for_automation: execution runs
    // the sealed docker-plan's runner/verifier inside its own images, not this project config's
    // executable field directly, so a host PATH lookup for `name` does not apply here and must
    // not be reported as a failure. (Whether Docker itself is available is dockerExecutableCheck.)
    const role = kind === "VERIFIER" ? "verifier" : "runner"
    return {
      category: "project",
      code: `${kind}_EXECUTABLE_NOT_APPLICABLE`,
      status: "advisory",
      fix_guide: `This project's policy requires the Docker executor (sandbox.container_required_for_automation: true): execution uses the sealed plan's ${role} inside its images, not this project's configured ${role} executable (${printableText(name)}); host PATH is not checked.`,
    }
  }
  const found = executablePath(name, context.root, environmentValue(context.env, "PATH") ?? "")
  return found === undefined
    ? fail("project", `${kind}_EXECUTABLE_MISSING`, `configure ${kind.toLowerCase()} executable`)
    : { category: "project", code: `${kind}_EXECUTABLE_FOUND`, status: "pass" }
}

/**
 * Under a Docker-executor policy, doctor's readiness must not rest only on the host PATH
 * executable checks it just marked not-applicable above -- otherwise a default project with no
 * Docker installed at all would report `ready`. This checks only that GOPPI_DOCKER_EXECUTABLE
 * (if set) or `docker` resolves to an executable file; it never invokes Docker.
 *
 * Resolution goes through resolveDockerExecutable -- the same function the live Docker executor
 * itself uses (src/runtime/docker-cli.ts) -- rather than doctor's own executablePath, so an
 * absolute vs. relative GOPPI_DOCKER_EXECUTABLE resolves identically here and at execution time.
 */
function dockerExecutableCheck(context: DoctorContext): DoctorCheck {
  const name = environmentValue(context.env, "GOPPI_DOCKER_EXECUTABLE") ?? "docker"
  const found = resolveDockerExecutable(name, environmentValue(context.env, "PATH") ?? "") !== null
  return found
    ? { category: "project", code: "DOCKER_EXECUTABLE_FOUND", status: "pass" }
    : fail(
        "project",
        "DOCKER_EXECUTABLE_MISSING",
        "install Docker (Docker Desktop on macOS/Windows, Docker Engine on Linux), or set GOPPI_DOCKER_EXECUTABLE to its path",
      )
}

function runnerKind(executable: string): "OMP" | "PI" {
  return basename(executable).toLowerCase().includes("omp") ? "OMP" : "PI"
}

function executablePath(name: string, root: string, pathValue: string): string | undefined {
  const candidates =
    name.includes("/") || isAbsolute(name)
      ? [resolve(root, name)]
      : pathValue
          .split(delimiter)
          .filter(Boolean)
          .map((directory) => resolve(directory, name))
  return candidates.find(isExecutable)
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch (cause) {
    if (cause instanceof Error && "code" in cause) {
      return false
    }
    throw cause
  }
}

async function accessiblePathCheck(path: string, prefix: string): Promise<DoctorCheck> {
  try {
    await access(path, constants.R_OK | constants.W_OK)
    return { category: "project", code: `${prefix}_ACCESSIBLE`, status: "pass" }
  } catch {
    return fail("project", `${prefix}_INACCESSIBLE`, "goppi init --target ./harness")
  }
}

type PolicyOutcome = Readonly<{
  readonly check: DoctorCheck
  /**
   * Whether policy.sandbox.container_required_for_automation is true, i.e. the project's
   * runner and verifier are expected to run only inside the Docker executor's images. When
   * the policy cannot be read, this defaults to false (the pre-existing host-path behavior)
   * so an unreadable policy fails closed rather than silently hiding a real problem.
   */
  readonly dockerExecutor: boolean
}>

async function policyCheck(root: string): Promise<PolicyOutcome> {
  try {
    const policy = AutomationPolicySchema.parse(
      JSON.parse(await readRegularProjectText(resolve(root, GOPPI_LAYOUT.policy), "policy.json")),
    )
    return {
      check: {
        category: "project",
        code: policy.scheduler.enabled ? "SCHEDULER_ENABLED" : "SCHEDULER_DISABLED",
        status: policy.scheduler.enabled ? "pass" : "advisory",
        detail: policy.scheduler.enabled,
      },
      dockerExecutor: policy.sandbox.container_required_for_automation,
    }
  } catch (cause) {
    if (cause instanceof FileReadLimitError) {
      return {
        check: fail("project", "POLICY_TOO_LARGE", "review .goppi/policy.json"),
        dockerExecutor: false,
      }
    }
    if (
      cause instanceof z.ZodError ||
      cause instanceof SyntaxError ||
      cause instanceof ProjectError
    ) {
      return {
        check: fail("project", "POLICY_INVALID", "review .goppi/policy.json"),
        dockerExecutor: false,
      }
    }
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
      return {
        check: fail("project", "POLICY_MISSING", "goppi init --target ./harness"),
        dockerExecutor: false,
      }
    }
    throw cause
  }
}

async function readRegularProjectText(path: string, artifact: string): Promise<string> {
  let handle: FileHandle | undefined
  try {
    handle = await openNonBlockingNoFollow(path)
    if (!(await handle.stat()).isFile()) throw new ProjectError("PATH_INVALID", { artifact })
    const bytes = await readFileAtMost(handle, PROJECT_CONTROL_MAX_BYTES)
    return bytes.toString("utf8")
  } catch (cause) {
    if (cause instanceof ProjectError) throw cause
    if (cause instanceof Error && "code" in cause && cause.code === "ELOOP") {
      throw new ProjectError("PATH_SYMLINK_REJECTED", { artifact }, { cause })
    }
    throw cause
  } finally {
    await handle?.close()
  }
}

async function approvedEvalsetCheck(root: string): Promise<DoctorCheck> {
  let files: readonly string[]
  try {
    files = await readdir(resolve(root, GOPPI_LAYOUT.evalsetApproved))
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
      return fail("project", "APPROVED_EVALSET_PATH_MISSING", "goppi init --target ./harness")
    }
    throw cause
  }
  return {
    category: "project",
    code: files.length > 0 ? "APPROVED_EVALSET_PRESENT" : "APPROVED_EVALSET_EMPTY",
    status: files.length > 0 ? "pass" : "advisory",
    detail: files.length,
  }
}

function userHandoffChecks(config: ProjectConfig | undefined): DoctorCheck[] {
  return [
    userCheck("USER_TARGET_HARNESS", "goppi init --target ./harness", config !== undefined),
    userCheck(
      "USER_VERIFIER_APPROVAL",
      "goppi evalset approve --draft <draft-alias> --spec <approval-spec>",
      false,
    ),
    {
      category: "user",
      code: "USER_PI_BUDGET",
      status: "advisory",
      fix_guide:
        "Review case budgets and proposal rollout_budget, then seal the reviewed plan before running a cycle. Credential presence does not establish an approved spending budget; doctor does not verify one.",
    },
    {
      category: "user",
      code: "USER_SCHEDULER_ACTIVATION",
      status: "advisory",
      fix_guide:
        "Scheduler activation is not available in this CLI release. Use an explicit sealed plan for each evaluation.",
    },
  ]
}

function userCheck(code: string, remediation: string, ready: boolean): DoctorCheck {
  return {
    category: "user",
    code,
    status: ready ? "pass" : "advisory",
    remediation_command: remediation,
  }
}

function environmentValue(
  environment: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  return environment[name]
}

function platformCheck(platform: NodeJS.Platform): DoctorCheck {
  if (isSupportedNativePlatform(platform))
    return { category: "system", code: "PLATFORM_SUPPORTED", status: "pass", detail: platform }
  return fail(
    "system",
    platform === "win32" ? "WINDOWS_UNSUPPORTED" : "NATIVE_PLATFORM_UNSUPPORTED",
    platform === "win32"
      ? "Native Windows is unsupported; use macOS or Linux. WSL2 compatibility is unverified."
      : "Native execution requires macOS or Linux.",
  )
}

function nodeCheck(version: string): DoctorCheck {
  return isSupportedNodeVersion(version)
    ? { category: "system", code: "NODE_VERSION_SUPPORTED", status: "pass", detail: version }
    : fail("system", "NODE_VERSION_UNSUPPORTED", `use ${SUPPORTED_NODE_TEXT}`)
}

/**
 * Native runner, verifier and profile processes run a private copy of the Node.js that runs goppi,
 * which a Node.js loading libnode next to itself (Homebrew's node) cannot be. Only Mach-O
 * executables on macOS and ELF executables on Linux are checked before native execution.
 */
async function nodeLinkageCheck(
  platform: NodeJS.Platform,
  executable: string,
): Promise<DoctorCheck> {
  if (platform !== "darwin") {
    try {
      await inspectNativeExecutable(executable)
      return { category: "system", code: "NODE_EXECUTABLE_LINKAGE_VERIFIED", status: "pass" }
    } catch (cause) {
      if (cause instanceof NativeMaterialError && cause.code === "EXECUTABLE_LOCATION_DEPENDENT")
        return {
          category: "system",
          code: "NODE_EXECUTABLE_LOCATION_DEPENDENT",
          status: "fail",
          fix_guide: `Goppi cannot pin a library used by this Node.js (${executable}). Use a supported ${SUPPORTED_NODE_TEXT} binary with available libraries.`,
        }
    }
    return {
      category: "system",
      code: "NODE_EXECUTABLE_LINKAGE_UNCHECKED",
      status: "advisory",
      detail: "not_mach_o",
      fix_guide: "Node.js dynamic-library linkage could not be checked on this host.",
    }
  }
  const inspection = await inspectFileNativeLinkage(executable)
  if (inspection.kind === "self_contained") {
    return { category: "system", code: "NODE_EXECUTABLE_SELF_CONTAINED", status: "pass" }
  }
  if (inspection.kind === "location_dependent") {
    try {
      await inspectNativeExecutable(executable)
      return { category: "system", code: "NODE_EXECUTABLE_LIBRARY_CLOSURE_PINNED", status: "pass" }
    } catch {
      /* Keep the existing refusal when the closure cannot be pinned. */
    }
    return {
      category: "system",
      code: "NODE_EXECUTABLE_LOCATION_DEPENDENT",
      status: "fail",
      fix_guide: locationDependentNodeRemediation(executable, inspection.library),
    }
  }
  return {
    category: "system",
    code: "NODE_EXECUTABLE_LINKAGE_UNCHECKED",
    status: "advisory",
    detail: inspection.reason,
    fix_guide:
      inspection.reason === "read_failed"
        ? `Node.js dynamic-library linkage was not checked because reading the Node.js executable failed with ${inspection.code}; ${readFailureAdvice(inspection.code)}.`
        : inspection.reason === "unreadable"
          ? "Node.js dynamic-library linkage was not checked because the Node.js executable could not be read."
          : "Node.js dynamic-library linkage was not checked because the executable is not a well-formed Mach-O binary; only Mach-O executables are inspected.",
  }
}

function fail(category: "system" | "project", code: string, remediation: string): DoctorCheck {
  return { category, code, status: "fail", remediation_command: remediation }
}

function isUnsafe(code: string): boolean {
  return [
    "NODE_VERSION_UNSUPPORTED",
    "POLICY_INVALID",
    "POLICY_TOO_LARGE",
    "PROJECT_CONFIG_INVALID",
    "PROJECT_CONFIG_TOO_LARGE",
    "WINDOWS_UNSUPPORTED",
    "NATIVE_PLATFORM_UNSUPPORTED",
  ].includes(code)
}
