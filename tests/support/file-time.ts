import { lstat, writeFile } from "node:fs/promises"
import { join } from "node:path"

/**
 * Waits until the next change to a file gets a later time than every change before it. Linux before
 * 6.13 counts file times in steps of up to 10 ms, and two changes in one step have the same time.
 * It writes the file `file-time` in the directory to see the time that the file system gives.
 */
export async function laterFileTime(directory: string): Promise<void> {
  const path = join(directory, "file-time")
  const change = async () => {
    await writeFile(path, "x")
    return (await lstat(path, { bigint: true })).ctimeNs
  }
  const time = await change()
  while ((await change()) === time);
}
