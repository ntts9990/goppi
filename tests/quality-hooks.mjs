import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const installerSource = fileURLToPath(
  new URL("../scripts/install-quality-hook.sh", import.meta.url),
)
const hookSource = fileURLToPath(new URL("../.githooks/pre-push", import.meta.url))

function command(root, executable, args, extraEnv = {}) {
  const isolatedEnvironment = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  )
  return spawnSync(executable, args, {
    cwd: root,
    encoding: "utf8",
    env: {
      ...isolatedEnvironment,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(root, "isolated-global.gitconfig"),
      ...extraEnv,
    },
  })
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "goppi-quality-hook-"))
  await mkdir(join(root, "scripts"))
  await mkdir(join(root, ".githooks"))
  await copyFile(installerSource, join(root, "scripts", "install-quality-hook.sh"))
  await copyFile(hookSource, join(root, ".githooks", "pre-push"))
  const init = command(root, "git", ["init", "-q"])
  assert.equal(init.status, 0, init.stderr)
  return root
}

function install(root) {
  return command(root, "sh", ["scripts/install-quality-hook.sh"])
}

function hooksPath(root) {
  return command(root, "git", ["config", "--local", "--get", "core.hooksPath"])
}

test("installer enables the hook and can run twice", async () => {
  const root = await fixture()
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = install(root)
      assert.equal(result.status, 0, result.stderr)
      assert.equal(hooksPath(root).stdout.trim(), ".githooks")
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("installer preserves an existing core.hooksPath", async () => {
  const root = await fixture()
  try {
    const configured = command(root, "git", ["config", "--local", "core.hooksPath", "custom-hooks"])
    assert.equal(configured.status, 0, configured.stderr)
    const result = install(root)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Existing core\.hooksPath=custom-hooks/)
    assert.equal(hooksPath(root).stdout.trim(), "custom-hooks")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("installer preserves an existing Git pre-push hook", async () => {
  const root = await fixture()
  const existing = join(root, ".git", "hooks", "pre-push")
  try {
    await writeFile(existing, "#!/bin/sh\nexit 42\n")
    const result = install(root)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Existing pre-push hook/)
    assert.equal(await readFile(existing, "utf8"), "#!/bin/sh\nexit 42\n")
    assert.equal(hooksPath(root).status, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("pre-push requests quality:quick and returns its failure", async () => {
  const root = await fixture()
  try {
    const bin = join(root, "bin")
    const invocation = join(root, "pnpm-invocation")
    const gitEnvironment = join(root, "pnpm-git-environment")
    await mkdir(bin)
    await writeFile(
      join(bin, "pnpm"),
      '#!/bin/sh\nprintf "%s\\n" "$*" > "$GOPPI_TEST_INVOCATION"\nprintf "%s|%s\\n" "$GIT_DIR" "$GIT_WORK_TREE" > "$GOPPI_TEST_GIT_ENVIRONMENT"\nexit 7\n',
    )
    await chmod(join(bin, "pnpm"), 0o755)
    const result = command(root, "sh", [".githooks/pre-push"], {
      PATH: `${bin}:${process.env.PATH}`,
      GOPPI_TEST_INVOCATION: invocation,
      GOPPI_TEST_GIT_ENVIRONMENT: gitEnvironment,
      GIT_DIR: join(root, ".git"),
      GIT_WORK_TREE: root,
    })
    assert.equal(result.status, 7, result.stderr)
    assert.equal(await readFile(invocation, "utf8"), "run quality:quick\n")
    assert.equal(await readFile(gitEnvironment, "utf8"), "|\n")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("pre-push runs only quick after a source edit and strips Git's injected path", async () => {
  const root = await fixture()
  try {
    const bin = join(root, "bin")
    const stageMarker = join(root, "quality-invocations")
    const hookPath = join(root, "hook-path")
    await mkdir(bin)
    await writeFile(join(root, "source.txt"), "before\n")
    await writeFile(
      join(bin, "pnpm"),
      '#!/bin/sh\nprintf "%s\\n" "$*" >> "$QUALITY_STAGE_MARKER"\nprintf "%s|%s\\n" "$GIT_EXEC_PATH" "$PATH" > "$QUALITY_HOOK_PATH"\n[ "$*" = "run quality:quick" ]\n',
    )
    await chmod(join(bin, "pnpm"), 0o755)
    const hookEnvironment = {
      PATH: `${bin}:${process.env.PATH}`,
      QUALITY_STAGE_MARKER: stageMarker,
      QUALITY_HOOK_PATH: hookPath,
    }
    const gitExecPath = command(root, "git", ["--exec-path"]).stdout.trim()
    const gitHookEnvironment = {
      ...hookEnvironment,
      GIT_EXEC_PATH: gitExecPath,
      PATH: `${gitExecPath}:${hookEnvironment.PATH}`,
    }
    const first = command(root, "sh", [".githooks/pre-push"], gitHookEnvironment)
    assert.equal(first.status, 0, first.stderr)
    await writeFile(join(root, "source.txt"), "after\n")
    const second = command(root, "sh", [".githooks/pre-push"], gitHookEnvironment)
    assert.equal(second.status, 0, second.stderr)
    assert.equal(await readFile(stageMarker, "utf8"), "run quality:quick\nrun quality:quick\n")
    assert.equal(await readFile(hookPath, "utf8"), `|${hookEnvironment.PATH}\n`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
