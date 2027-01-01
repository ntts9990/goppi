#!/usr/bin/env node

if (process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === "--help")) {
  const { rootUsage } = await import("./commands/help.js")
  process.stdout.write(rootUsage())
} else if (process.argv[2] === "mcp") {
  const { runMcpServer } = await import("./mcp/server.js")
  process.exitCode = await runMcpServer(process.argv.slice(3))
  // A failed bounded shutdown must not leave executor handles keeping this
  // client-owned subprocess alive indefinitely. Clean shutdown drains normally.
  if (process.exitCode === 2) process.exit(2)
} else if (process.argv[2] === "aa") {
  const { runAa } = await import("./cli/aa.js")
  process.exitCode = await runAa(process.argv.slice(3), {
    cwd: process.cwd(),
    stdout: (text) => process.stdout.write(text),
  })
} else if (process.argv[2] === "world") {
  const context: import("./cli/world.js").WorldCliContext = {
    cwd: process.cwd(),
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  }
  if (process.argv[3] === "predict") {
    const { runWorldPredictCli } = await import("./cli/world-predict.js")
    process.exitCode = runWorldPredictCli(process.argv.slice(4), context)
  } else if (process.argv[3] === "select-files") {
    const { runWorldSelectFilesCli } = await import("./cli/world-select-files.js")
    process.exitCode = runWorldSelectFilesCli(process.argv.slice(4), context)
  } else if (process.argv[3] === "make-workspace") {
    const { runWorldMakeWorkspaceCli } = await import("./cli/world-make-workspace.js")
    process.exitCode = runWorldMakeWorkspaceCli(process.argv.slice(4), context)
  } else if (
    process.argv[3] === "check-docker" ||
    process.argv[3] === "show-attempt" ||
    process.argv[3] === "show-observation" ||
    process.argv[3] === "show-check"
  ) {
    const { runWorldProbeCli } = await import("./cli/world-probe.js")
    process.exitCode = await runWorldProbeCli(process.argv[3], process.argv.slice(4), context)
  } else {
    const { runWorldCli } = await import("./cli/world.js")
    process.exitCode = runWorldCli(process.argv.slice(3), context)
  }
} else if (process.argv[2] === "task") {
  const { runTaskCli } = await import("./cli/task.js")
  const { taskCommandHoldsTerminalSignals } = await import("./cli/signal-cancellation.js")
  const argv = process.argv.slice(3)
  const holds = taskCommandHoldsTerminalSignals(argv)
  // A command that runs or stops Docker work acts on SIGINT and SIGTERM through its own listeners
  // while it runs; these ignore any that arrive after its result is out, and the process then
  // exits at once, as for `goppi try` below, so no signal ends it with that result printed.
  const ignoreSignal = () => {}
  if (holds) {
    process.on("SIGINT", ignoreSignal)
    process.on("SIGTERM", ignoreSignal)
  }
  const exitCode = await runTaskCli(argv, {
    cwd: process.cwd(),
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  })
  if (holds) {
    await Promise.all(
      [process.stdout, process.stderr].map(
        (stream) => new Promise<void>((resolve) => stream.write("", () => resolve())),
      ),
    )
    process.exit(exitCode)
  }
  process.exitCode = exitCode
} else if (process.argv[2] === "try") {
  const { dirname, resolve } = await import("node:path")
  const { fileURLToPath } = await import("node:url")
  const { runTry } = await import("./cli/try.js")
  const { TRY_DEFAULTS } = await import("./cli/try-options.js")
  // A composite of the commands below with its own credential-refusing service and a minimal
  // environment; it never sees the credential resolver this CLI builds for `cycle`.
  // From here until the process exits, SIGINT and SIGTERM never end it on the spot: runTry acts on
  // them through its own listeners while it runs, and these ignore any that arrive after it. Once
  // the one result is written out, the process exits at once rather than through Node's own
  // shutdown, which gives the signals back their default action before the process has ended; a
  // signal in that gap would end it with a result already printed and a different status. A signal
  // that arrives while Node is still starting, before this line runs, cannot be caught.
  const ignoreSignal = () => {}
  process.on("SIGINT", ignoreSignal)
  process.on("SIGTERM", ignoreSignal)
  process.on("SIGHUP", ignoreSignal)
  const entry = fileURLToPath(import.meta.url)
  const exitCode = await runTry(process.argv.slice(3), {
    cwd: process.cwd(),
    env: process.env,
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    stderrIsTTY: process.stderr.isTTY === true,
    invocation: {
      executable: process.execPath,
      entry,
      documentation: resolve(dirname(entry), "..", TRY_DEFAULTS.documentation),
    },
  })
  await Promise.all(
    [process.stdout, process.stderr].map(
      (stream) => new Promise<void>((resolve) => stream.write("", () => resolve())),
    ),
  )
  process.exit(exitCode)
} else {
  process.exitCode = await runLocalCli()
}

async function runLocalCli(): Promise<0 | 2 | 3 | 4 | 129 | 130 | 143> {
  const [
    { refuseLiveCommand },
    { createLocalCommandPort },
    { createApplicationCommandService },
    { createBaselineProgressReporter },
    { createCycleProgressReporter, createStderrAvailability },
    { resolveLocalProviderCredential },
    { runCli },
    { localCliExitCode, withLocalExecutionSignalHandlers },
    { safeHostEnvironment },
  ] = await Promise.all([
    import("./application/live-command.js"),
    import("./application/live-execution/command.js"),
    import("./application/orchestration/command-service.js"),
    import("./cli/baseline-progress.js"),
    import("./cli/cycle-progress.js"),
    import("./cli/local-credentials.js"),
    import("./cli/run.js"),
    import("./cli/signal-cancellation.js"),
    import("./commands/environment.js"),
  ])
  const hostEnvironment = process.env
  const controller = new AbortController()
  const configuredDockerExecutable = environmentValue(hostEnvironment, "GOPPI_DOCKER_EXECUTABLE")
  // A closed terminal or a broken pipe fails a later write to standard error asynchronously, as
  // an `error` event rather than a thrown exception, and Node treats an unhandled `error` event
  // as fatal. This is attached once, for the whole process, not scoped to `cycle`: standard error
  // in this path also carries the CLI's one usage-error line (`./cli/run.ts`), which today would
  // crash the same way if the same pipe broke, with an exit code outside this CLI's own contract
  // (0/2/3/130/143); after this, that line instead completes normally and still returns its
  // documented exit code 3. `goppi try` and `goppi mcp` are separate branches above that never
  // call `runLocalCli`, so neither is affected either way. See
  // `createStderrAvailability`'s own doc for why a listener scoped to only `cycle`'s own
  // execution was considered and rejected.
  const isStderrAvailable = createStderrAvailability(process.stderr)
  // A reader that closes the pipe early, such as `goppi --version | true`, is no failure of goppi.
  if (process.argv[2] === "--version")
    process.stdout.on("error", (cause: NodeJS.ErrnoException) => {
      if (cause.code !== "EPIPE") throw cause
    })
  const executeLocalCommand = createLocalCommandPort({
    codexSkillAssetUrl: new URL("../resources/codex/goppi-assessment/SKILL.md", import.meta.url),
    signal: controller.signal,
    resolveCredential: (input) =>
      resolveLocalProviderCredential({ ...input, environment: hostEnvironment }),
    // Built before argv is parsed, so this cannot know `--json` from `--human` yet; it shows on
    // standard error whenever that is a terminal, in either mode (`./cli/cycle-progress.ts`).
    onProgress: createCycleProgressReporter({
      write: (text) => {
        if (isStderrAvailable()) process.stderr.write(text)
      },
      enabled: process.stderr.isTTY === true,
      now: () => performance.now(),
    }),
    // Baseline progress is gated on both a terminal stderr here and `--human` format inside
    // `baselineCommand` (`request.format === "human"`), so `--json`, default JSON, and redirected
    // streams keep both stdout and stderr completely unchanged.
    onBaselineProgress: createBaselineProgressReporter({
      write: (text) => {
        if (isStderrAvailable()) process.stderr.write(text)
      },
      enabled: process.stderr.isTTY === true,
      now: () => performance.now(),
    }),
    onEosaWait: ({ text }) => {
      if (process.stderr.isTTY === true && isStderrAvailable())
        process.stderr.write(`goppi: ${text.en}\n`)
    },
    ...(configuredDockerExecutable === undefined
      ? {}
      : { dockerExecutable: configuredDockerExecutable }),
  })
  const execute = createApplicationCommandService({
    executeLiveCommand: refuseLiveCommand,
    executeLocalCommand: withLocalExecutionSignalHandlers(executeLocalCommand, controller),
  })
  const exitCode = await runCli(
    process.argv.slice(2),
    {
      // Read only when a command needs it: `--version` also answers in a directory that was removed.
      get cwd() {
        return process.cwd()
      },
      env: safeHostEnvironment(hostEnvironment),
      platform: process.platform,
      nodeVersion: process.versions.node,
      stdout: (text) => process.stdout.write(text),
      stderr: (text) => process.stderr.write(text),
    },
    execute,
  )

  return localCliExitCode(controller.signal, exitCode)
}

function environmentValue(
  environment: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  return environment[name]
}
