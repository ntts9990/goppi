export const NATIVE_SNAPSHOT_MAX_FILES = 10_000
export const NATIVE_SNAPSHOT_MAX_FILE_BYTES = 256_000
export const NATIVE_SNAPSHOT_MAX_TOTAL_BYTES = 64 * 1024 * 1024

export type NativeHarnessSnapshotFile = Readonly<{
  path: string
  digest: string
  bytes: number
}>
