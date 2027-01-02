import type { ChildProcess } from "node:child_process"

type Finished = Readonly<{ status: number | null; stdout: string; stderr: string }>

/** What a fake CLI does in a run. `answer`, `error` and `stderr` accept the text "environment". */
type Behaviour = Readonly<{
  answer?: string | number
  /**
   * The status of each command that Codex reports, "refused" before its start, or "started" if Codex
   * does not report its end.
   */
  commands?: readonly string[]
  error?: string
  exit?: number
  hang?: true
  leaveChild?: true
  loads?: "nothing" | "hooks"
  /** The models that Claude Code reports. Without this, it is the one of `--model` or a default. */
  models?: readonly string[]
  /** A `modelUsage` of another kind than the one of Claude Code. */
  modelUsage?: unknown
  /** Codex ends without a result and without a reason. */
  noTurn?: true
  /** The status and the message of an API that refuses the request. */
  refused?: string
  /** The two models and the reason, if Codex reports that the API answered with another model. */
  rerouted?: string
  stderr?: string
  /** The `Stop` events of Claude Code. A text is written as it is. The default has the first model. */
  stops?: readonly (string | Readonly<{ model?: string }>)[]
  trap?: string
  usage?: number | string
}>

export declare const SYNTHETIC_KEY: string

export declare function prepareExternalSubmissionExample(
  root: string,
  goppi: readonly string[],
): Promise<
  Readonly<{
    control: string
    home: string
    project: string
    harness: string
    /** `all` applies to each run, and a number applies to that run, counted from 1. */
    behave: (
      behaviour: Readonly<{
        version?: string
        /** What `codex sandbox` does. Without this, it runs the command. */
        sandbox?: Readonly<{
          program?: string
          error?: string
          shell?: string
          hang?: number
          slow?: number
          leaveChild?: boolean
          noProc?: boolean
          open?: boolean
          failAfter?: number
        }>
        all?: Behaviour
        [run: number]: Behaviour
      }>,
    ) => void
    goppi: (...args: string[]) => Promise<Finished>
    runExample: (
      script: "codex.mjs" | "claude-code.mjs",
      args: readonly string[],
      options?: Readonly<{
        extra?: Readonly<Record<string, string | undefined>>
        nodeOptions?: readonly string[]
        /** Gives the example its own process group, as a shell does for a command. */
        detached?: boolean
        started?: (child: ChildProcess) => Promise<void>
      }>,
    ) => Promise<Finished>
    cliRuns: () => readonly Readonly<{
      args: string[]
      cwd: string
      env: Record<string, string>
      files: string[]
      prompt: string
    }>[]
    toolEnvironments: () => string
  }>
>
