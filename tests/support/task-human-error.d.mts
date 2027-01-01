/** Checks a refused `goppi task run --human`; see `task-human-error.mjs`. */
export declare function readTaskHumanError(
  output: Readonly<{ status: number | null; stdout: string; stderr: string }>,
  expected: Readonly<{ code: string; records: string; next: string }>,
): Promise<Readonly<{ saved: string; fullText: string; remedy: string }>>
