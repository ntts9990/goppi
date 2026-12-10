/** Shard assignment by recorded test file times; see `vitest-shard-plan.mjs`. */
export declare const DURATIONS_PATH: string
export declare const DURATIONS_SCHEMA: string
export declare const DURATIONS_SCHEMA_V1: string
export declare const FILE_START_SECONDS: number
export type DurationsRecord = {
  readonly reference: string | undefined
  readonly estimated: ReadonlySet<string>
  readonly seconds: ReadonlyMap<string, number>
}
export declare function readDurationsRecord(root: string): DurationsRecord
export declare function readRecordedDurations(root: string): Map<string, number>
export declare function refreshedDurations(
  previous: DurationsRecord,
  reports: readonly {
    readonly label: string
    readonly files: readonly (readonly [string, number])[]
  }[],
  exists: (file: string) => boolean,
): {
  record: {
    schema: string
    reference: string
    estimated?: string[]
    seconds: Record<string, number>
  }
  factors: [string, number][]
}
export declare function fileWeights(
  files: readonly string[],
  recorded: ReadonlyMap<string, number>,
): Map<string, number>
export declare function heaviestFirst(
  files: readonly string[],
  weights: ReadonlyMap<string, number>,
): string[]
export declare function planShards(
  files: readonly string[],
  recorded: ReadonlyMap<string, number>,
  count: number,
): string[][]
export declare function shardSeconds(
  files: readonly string[],
  weights: ReadonlyMap<string, number>,
  workers: number,
  startSeconds: number,
): number
