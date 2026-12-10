/**
 * A publication temporary names the process that wrote it, and the recovery scan keeps waiting
 * while that process is alive, because a live writer is mid-publication rather than a corpse left
 * by a crash.
 *
 * A small literal therefore makes a test depend on which processes the machine happens to be
 * running: when anything holds that number, the scan waits out its pass budget and the expected
 * `PATH_INVALID` arrives as `PUBLICATION_SCAN_BUDGET_EXHAUSTED` instead. That is a real failure
 * on a developer machine and a silent pass on a quiet one.
 *
 * This value is above every process id an operating system will allocate, so nothing can hold it
 * and the temporary always reads as abandoned.
 */
export const UNALLOCATABLE_PID = 2_147_483_647
