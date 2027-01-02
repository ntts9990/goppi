import { execFile, execFileSync } from "node:child_process"
import {
  access,
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it, vi } from "vitest"
import { inventoryHarness } from "../../../src/application/live-execution/harness-snapshot.js"
import * as native from "../../../src/application/live-execution/native-snapshot.js"
import { ensurePrivateProjectDirectory } from "../../../src/project/artifacts.js"

const execFileAsync = promisify(execFile)
const snapshotFilesUrl = pathToFileURL(
  join(import.meta.dirname, "../../../src/application/live-execution/native-snapshot-files.ts"),
).href

describe("native snapshot", () => {
  it.skipIf(process.platform === "win32")(
    "rejects a snapshot leaf exchanged for a FIFO without waiting for a writer",
    async () => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "goppi-native-snapshot-fifo-")))
      try {
        await chmod(root, 0o755)
        const name = "system-prompt.md"
        execFileSync("mkfifo", ["-m", "444", join(root, name)])
        const script = `
          import { Dirent } from "node:fs";
          import { readSnapshotFiles } from ${JSON.stringify(snapshotFilesUrl)};

          const originalIsFile = Dirent.prototype.isFile;
          Dirent.prototype.isFile = function () {
            return this.name === "system-prompt.md" || originalIsFile.call(this);
          };
          try {
            await readSnapshotFiles(process.argv[1]);
            process.stdout.write(JSON.stringify({ status: "accepted" }));
          } catch (error) {
            process.stdout.write(JSON.stringify({ status: "rejected", message: error?.message }));
          }
        `

        const { stdout } = await execFileAsync(
          process.execPath,
          ["--import", "tsx", "--input-type=module", "--eval", script, root],
          { timeout: 2000, killSignal: "SIGKILL" },
        )
        expect(JSON.parse(stdout)).toEqual({
          status: "rejected",
          message: "NATIVE_SNAPSHOT_FILE_INVALID",
        })
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it.each(["grows", "shrinks"] as const)(
    "rejects a snapshot leaf that %s after its descriptor stat",
    async (change) => {
      const root = await mkdtemp(join(tmpdir(), "goppi-native-snapshot-growth-"))
      try {
        const target = join(root, "system-prompt.md")
        await writeFile(target, "a")
        const script = `
        import { chmod, open } from "node:fs/promises";
        import { readStableUtf8File } from ${JSON.stringify(snapshotFilesUrl)};

        const target = process.argv[1];
        const change = process.argv[2];
        const writer = await open(target, "r+");
        await chmod(target, 0o444);
        const fileHandlePrototype = Object.getPrototypeOf(writer);
        const originalRead = fileHandlePrototype.read;
        let changed = false;
        fileHandlePrototype.read = async function (...args) {
          if (!changed) {
            changed = true;
            if (change === "grows") await writer.write("b", 1);
            else await writer.truncate(0);
            await writer.sync();
          }
          return Reflect.apply(originalRead, this, args);
        };
        try {
          await readStableUtf8File(target, 0o444);
          process.stdout.write(JSON.stringify({ status: "accepted" }));
        } catch (error) {
          process.stdout.write(JSON.stringify({ status: "rejected", message: error?.message }));
        } finally {
          fileHandlePrototype.read = originalRead;
          await writer.close();
        }
      `

        const { stdout } = await execFileAsync(
          process.execPath,
          ["--import", "tsx", "--input-type=module", "--eval", script, target, change],
          { timeout: 2000, killSignal: "SIGKILL" },
        )
        expect(JSON.parse(stdout)).toEqual({
          status: "rejected",
          message: "NATIVE_SNAPSHOT_FILE_CHANGED",
        })
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it("publishes and reopens exact native bytes and refuses source mutation", async () => {
    const root = await mkdtemp(join(tmpdir(), "native-snapshot-"))
    try {
      await mkdir(join(root, "harness", "system-prompt"), { recursive: true })
      await writeFile(join(root, "harness", "system-prompt", "main.md"), "hello\n")
      const inventory = await inventoryHarness(root, "harness")
      const runRoot = await ensurePrivateProjectDirectory(
        root,
        `.goppi/workspaces/${"a".repeat(64)}`,
      )
      const snapshot = await native.exportNativeBaselineSnapshot(runRoot, inventory)
      const reopened = await native.validateNativeHarnessSnapshot(root, snapshot.reference)
      const beforeRetry = await stat(join(reopened.sourcePath, "system-prompt", "main.md"), {
        bigint: true,
      })
      expect(reopened.manifest.schema).toBe("goppi.native_harness_snapshot_manifest.v1")
      expect(reopened.sourcePath).toBe(join(runRoot, "baseline"))
      expect(await native.exportNativeBaselineSnapshot(runRoot, inventory)).toEqual(snapshot)
      const afterRetry = await stat(join(reopened.sourcePath, "system-prompt", "main.md"), {
        bigint: true,
      })
      expect({ dev: afterRetry.dev, ino: afterRetry.ino }).toEqual({
        dev: beforeRetry.dev,
        ino: beforeRetry.ino,
      })
      await chmod(join(reopened.sourcePath, "system-prompt", "main.md"), 0o644)
      await writeFile(join(reopened.sourcePath, "system-prompt", "main.md"), "changed\n")
      await chmod(join(reopened.sourcePath, "system-prompt", "main.md"), 0o444)
      await expect(native.validateNativeHarnessSnapshot(root, snapshot.reference)).rejects.toThrow(
        "SNAPSHOT_IDENTITY_MISMATCH",
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

it("prepares both native arms from approved example assets without Docker", async () => {
  const root = await mkdtemp(join(tmpdir(), "native-preparation-"))
  try {
    const { createLocalCommandPort } = await import(
      "../../../src/application/live-execution/command.js"
    )
    const { fillLocalExampleApproval } = await import(
      "../../../src/application/live-execution/example.js"
    )
    const { prepareLocalNativeCycle } = await import(
      "../../../src/application/live-execution/native-preparation.js"
    )
    const { loadLocalNativeCyclePlan } = await import(
      "../../../src/application/live-execution/native-plan.js"
    )
    const { resolveLocalReference } = await import(
      "../../../src/application/live-execution/references.js"
    )
    const execute = createLocalCommandPort({ dockerExecutable: join(root, "absent-docker") })
    const command = (name: "init" | "evalset" | "propose" | "config", args: readonly string[]) =>
      execute({
        schema: "goppi.command_request.v1",
        command: name,
        args,
        format: "json",
        host: { kind: "cli", trusted: true, has_ui: false },
        system: { cwd: root, env: {}, node_version: "24.20.0", platform: process.platform },
      })
    expect((await command("init", ["example", "--scenario", "better"])).status).toBe("success")
    const { initializeProject } = await import("../../../src/application/init.js")
    await initializeProject(root, "harness")
    const prefix = ".goppi/examples/local/better"
    expect(
      (await command("evalset", ["draft", "--spec", `${prefix}/evalset-authoring.json`])).status,
    ).toBe("success")
    await fillLocalExampleApproval(root, {
      scenario: "better",
      approval: { reviewer_id: "native-preparation-test", decided_at: "2026-10-08T00:00:00Z" },
    })
    expect(
      (
        await command("evalset", [
          "approve",
          "--draft",
          "synthetic-local-better-v1",
          "--spec",
          `${prefix}/evalset-approval.json`,
        ])
      ).status,
    ).toBe("success")
    expect(
      (await command("propose", ["import", "--spec", `${prefix}/proposal-import.json`])).status,
    ).toBe("success")
    expect(
      (
        await command("config", [
          "plan",
          "seal",
          "--for-self-improvement-gate",
          "--spec",
          `${prefix}/native-plan-authoring.json`,
        ])
      ).status,
    ).toBe("success")
    const plan = await loadLocalNativeCyclePlan(
      root,
      await resolveLocalReference(root, "plan", "synthetic-local-better-proposal-v1-native-plan"),
    )
    const prepared = await prepareLocalNativeCycle({
      forSelfImprovementGate: true,
      projectRoot: root,
      plan,
      runAlias: "native-prepared",
    })
    expect(prepared.snapshots.baseline.harness_version).toBe(
      prepared.proposal.manifest.parent.harness_version,
    )
    expect(prepared.snapshots.candidate.harness_version).toBe(
      prepared.proposal.manifest.candidate.harness_version,
    )
    expect(prepared.snapshots.baseline.reference.source_digest).not.toBe(
      prepared.snapshots.candidate.reference.source_digest,
    )
    expect(
      (
        await prepareLocalNativeCycle({
          forSelfImprovementGate: true,
          projectRoot: root,
          plan,
          runAlias: "native-prepared",
        })
      ).executionIdentityDigest,
    ).toBe(prepared.executionIdentityDigest)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it("refuses an under-budget native plan before persisting plan, alias, or workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "native-budget-seal-"))
  try {
    const { createLocalCommandPort } = await import(
      "../../../src/application/live-execution/command.js"
    )
    const { fillLocalExampleApproval } = await import(
      "../../../src/application/live-execution/example.js"
    )
    const { calculateLocalNativeRequiredRuns } = await import(
      "../../../src/application/live-execution/native-preparation.js"
    )
    const { resolveLocalReference } = await import(
      "../../../src/application/live-execution/references.js"
    )
    const { loadApprovedEvalset } = await import("../../../src/evalset/storage.js")
    const resolveCredential = vi.fn(async () => {
      throw new Error("credential access must not occur")
    })
    const execute = createLocalCommandPort({
      dockerExecutable: join(root, "absent-docker"),
      resolveCredential,
    })
    const command = (name: "init" | "evalset" | "propose" | "config", args: readonly string[]) =>
      execute({
        schema: "goppi.command_request.v1",
        command: name,
        args,
        format: "json",
        host: { kind: "cli", trusted: true, has_ui: false },
        system: { cwd: root, env: {}, node_version: "24.20.0", platform: process.platform },
      })

    const initialized = await command("init", ["example", "--scenario", "better"])
    expect(initialized.status).toBe("success")
    const { initializeProject } = await import("../../../src/application/init.js")
    await initializeProject(root, "harness")
    const prefix = ".goppi/examples/local/better"
    expect(
      (await command("evalset", ["draft", "--spec", `${prefix}/evalset-authoring.json`])).status,
    ).toBe("success")
    await fillLocalExampleApproval(root, {
      scenario: "better",
      approval: { reviewer_id: "native-budget-test", decided_at: "2026-10-11T00:00:00Z" },
    })
    expect(
      (
        await command("evalset", [
          "approve",
          "--draft",
          "synthetic-local-better-v1",
          "--spec",
          `${prefix}/evalset-approval.json`,
        ])
      ).status,
    ).toBe("success")
    const draftDigest = await resolveLocalReference(root, "draft", "synthetic-local-better-v1")
    const approved = await loadApprovedEvalset(`${root}/goppi.project.json`, draftDigest)
    const proposalPath = join(root, prefix, "proposal-import.json")
    const proposal = JSON.parse(await readFile(proposalPath, "utf8"))
    const requiredRuns = calculateLocalNativeRequiredRuns(approved.partition.assignments, 1)
    await writeFile(
      proposalPath,
      JSON.stringify({
        ...proposal,
        rollout_budget: { ...proposal.rollout_budget, max_runs: requiredRuns - 1 },
      }),
    )
    expect(
      (await command("propose", ["import", "--spec", `${prefix}/proposal-import.json`])).status,
    ).toBe("success")
    const proposalDigest = await resolveLocalReference(
      root,
      "proposal",
      "synthetic-local-better-proposal-v1",
    )
    const immutablePaths = [
      `.goppi/evalset/approved/${draftDigest.slice(7)}/approval-receipt.json`,
      `.goppi/proposals/${proposalDigest.slice(7)}.json`,
      `.goppi/proposals/${proposalDigest.slice(7)}.diff`,
    ]
    const immutableBefore = await Promise.all(
      immutablePaths.map((relative) => readFile(join(root, relative))),
    )

    const sealed = await command("config", [
      "plan",
      "seal",
      "--for-self-improvement-gate",
      "--spec",
      `${prefix}/native-plan-authoring.json`,
    ])

    expect(sealed).toMatchObject({
      status: "refused",
      data: { failure_code: "LOCAL_REPEAT_RUN_BUDGET_INSUFFICIENT" },
    })
    expect(resolveCredential).not.toHaveBeenCalled()
    await expect(
      Promise.all(immutablePaths.map((relative) => readFile(join(root, relative)))),
    ).resolves.toEqual(immutableBefore)
    for (const relative of [
      ".goppi/native-plans",
      ".goppi/local-references/plan",
      ".goppi/workspaces",
      ".goppi/native-attempts",
    ]) {
      await expect(access(join(root, relative))).rejects.toMatchObject({ code: "ENOENT" })
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it("refuses a stored legacy under-budget native plan before creating execution state", async () => {
  const root = await mkdtemp(join(tmpdir(), "native-budget-cycle-"))
  const nativeExecutor = await import("../../../src/runtime/native-executor.js")
  const createNativeExecutor = vi.spyOn(nativeExecutor, "createLocalNativeExecutor")
  try {
    const { initializeProject } = await import("../../../src/application/init.js")
    const { createLocalCommandPort } = await import(
      "../../../src/application/live-execution/command.js"
    )
    const { fillLocalExampleApproval } = await import(
      "../../../src/application/live-execution/example.js"
    )
    const { createLocalNativeCyclePlan, loadLocalNativeCyclePlan, storeLocalNativeCyclePlan } =
      await import("../../../src/application/live-execution/native-plan.js")
    const { calculateLocalNativeRequiredRuns } = await import(
      "../../../src/application/live-execution/native-preparation.js"
    )
    const { resolveLocalReference, storeLocalReference } = await import(
      "../../../src/application/live-execution/references.js"
    )
    const { loadApprovedEvalset } = await import("../../../src/evalset/storage.js")
    const resolveCredential = vi.fn(async () => {
      throw new Error("credential access must not occur")
    })
    const execute = createLocalCommandPort({
      dockerExecutable: join(root, "absent-docker"),
      resolveCredential,
    })
    const command = (name: "init" | "evalset" | "propose" | "cycle", args: readonly string[]) =>
      execute({
        schema: "goppi.command_request.v1",
        command: name,
        args,
        format: "json",
        host: { kind: "cli", trusted: true, has_ui: false },
        system: { cwd: root, env: {}, node_version: "24.20.0", platform: process.platform },
      })

    expect((await command("init", ["example", "--scenario", "better"])).status).toBe("success")
    await initializeProject(root, "harness")
    const prefix = ".goppi/examples/local/better"
    expect(
      (await command("evalset", ["draft", "--spec", `${prefix}/evalset-authoring.json`])).status,
    ).toBe("success")
    await fillLocalExampleApproval(root, {
      scenario: "better",
      approval: { reviewer_id: "native-budget-cycle-test", decided_at: "2026-10-15T00:00:00Z" },
    })
    expect(
      (
        await command("evalset", [
          "approve",
          "--draft",
          "synthetic-local-better-v1",
          "--spec",
          `${prefix}/evalset-approval.json`,
        ])
      ).status,
    ).toBe("success")
    const draftDigest = await resolveLocalReference(root, "draft", "synthetic-local-better-v1")
    const approved = await loadApprovedEvalset(`${root}/goppi.project.json`, draftDigest)
    const proposalPath = join(root, prefix, "proposal-import.json")
    const proposal = JSON.parse(await readFile(proposalPath, "utf8"))
    const requiredRuns = calculateLocalNativeRequiredRuns(approved.partition.assignments, 1)
    await writeFile(
      proposalPath,
      JSON.stringify({
        ...proposal,
        rollout_budget: { ...proposal.rollout_budget, max_runs: requiredRuns - 1 },
      }),
    )
    expect(
      (await command("propose", ["import", "--spec", `${prefix}/proposal-import.json`])).status,
    ).toBe("success")
    const proposalDigest = await resolveLocalReference(
      root,
      "proposal",
      "synthetic-local-better-proposal-v1",
    )

    const { developmentStageCaseIds } = await import("../../../src/evalset/stage-partition.js")
    // Models a valid content-addressed plan persisted before seal-time budget validation existed.
    const plan = createLocalNativeCyclePlan(
      JSON.parse(await readFile(join(root, prefix, "native-plan-authoring.json"), "utf8")),
      {
        forSelfImprovementGate: true,
        approvedDraftDigest: draftDigest,
        proposalDigest,
        stageCases: developmentStageCaseIds(approved.partition),
      },
    )
    await storeLocalNativeCyclePlan(root, plan, { forSelfImprovementGate: true })
    await storeLocalReference(root, "plan", plan.plan_id, plan.content_digest, {
      backend: "native",
    })
    await expect(loadLocalNativeCyclePlan(root, plan.content_digest)).resolves.toEqual(plan)
    const durablePaths = [
      `.goppi/evalset/approved/${draftDigest.slice(7)}/approval-receipt.json`,
      `.goppi/proposals/${proposalDigest.slice(7)}.json`,
      `.goppi/proposals/${proposalDigest.slice(7)}.diff`,
      `.goppi/native-plans/${plan.content_digest.slice(7)}.json`,
      `.goppi/local-references/plan/${plan.plan_id}.json`,
    ]
    const durableBefore = await Promise.all(
      durablePaths.map((relative) => readFile(join(root, relative))),
    )

    const cycled = await command("cycle", [
      "--plan",
      plan.plan_id,
      "--for-self-improvement-gate",
      "--run",
      "under-budget",
    ])

    expect(cycled).toMatchObject({
      status: "refused",
      data: { failure_code: "LOCAL_REPEAT_RUN_BUDGET_INSUFFICIENT" },
    })
    expect(resolveCredential).not.toHaveBeenCalled()
    expect(createNativeExecutor).not.toHaveBeenCalled()
    await expect(
      Promise.all(durablePaths.map((relative) => readFile(join(root, relative)))),
    ).resolves.toEqual(durableBefore)
    for (const relative of [
      ".goppi/local-integrity/key.json",
      ".goppi/local-integrity/identity.json",
      ".goppi/runs/by-alias/under-budget.json",
      ".goppi/workspaces",
      ".goppi/native-attempts",
    ]) {
      await expect(access(join(root, relative))).rejects.toMatchObject({ code: "ENOENT" })
    }
  } finally {
    createNativeExecutor.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

it.each(["symlink", "hardlink"] as const)(
  "refuses native snapshot %s substitution",
  async (kind) => {
    const root = await mkdtemp(join(tmpdir(), "native-snapshot-link-"))
    try {
      await mkdir(join(root, "harness"))
      await writeFile(join(root, "harness", "system-prompt.md"), "original\n")
      const inventory = await inventoryHarness(root, "harness")
      const runRoot = await ensurePrivateProjectDirectory(
        root,
        `.goppi/workspaces/${"b".repeat(64)}`,
      )
      const snapshot = await native.exportNativeBaselineSnapshot(runRoot, inventory)
      const sourcePath = join(runRoot, "baseline", "system-prompt.md")
      const other = join(root, "outside.md")
      await writeFile(other, "original\n", { mode: 0o444 })
      await rm(sourcePath)
      if (kind === "symlink") await symlink(other, sourcePath)
      else {
        await link(other, sourcePath)
      }
      await expect(native.validateNativeHarnessSnapshot(root, snapshot.reference)).rejects.toThrow()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)
it("refuses changed source inventory before native publication", async () => {
  const root = await mkdtemp(join(tmpdir(), "native-source-change-"))
  try {
    await mkdir(join(root, "harness"))
    await writeFile(join(root, "harness", "system-prompt.md"), "original\n")
    const inventory = await inventoryHarness(root, "harness")
    const runRoot = await ensurePrivateProjectDirectory(root, `.goppi/workspaces/${"c".repeat(64)}`)
    await writeFile(join(root, "harness", "system-prompt.md"), "changed\n")
    await expect(native.exportNativeBaselineSnapshot(runRoot, inventory)).rejects.toThrow(
      "SNAPSHOT_IDENTITY_MISMATCH",
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
