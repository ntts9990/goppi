import type { FileHandle } from "node:fs/promises"
import { resolve } from "node:path"

import type { MigrationCheck } from "../project/contracts.js"
import { checkProjectConfigMigration } from "../project/contracts.js"
import { ProjectError } from "../project/errors.js"
import {
  FileReadLimitError,
  openNonBlockingNoFollow,
  readFileAtMost,
} from "../project/file-descriptors.js"
import { GOPPI_LAYOUT } from "../project/layout.js"
import { ApplicationError } from "./errors.js"

export const PROJECT_CONFIG_MAX_BYTES = 64 * 1024

export async function checkConfigMigration(root: string): Promise<MigrationCheck> {
  try {
    const contents = await readRegularProjectText(resolve(root, GOPPI_LAYOUT.config), "config.json")
    return checkProjectConfigMigration(JSON.parse(contents))
  } catch (cause) {
    if (cause instanceof FileReadLimitError) {
      throw new ApplicationError("PROJECT_CONFIG_TOO_LARGE", { root }, { cause })
    }
    if (cause instanceof SyntaxError || cause instanceof ProjectError) {
      throw new ApplicationError("PROJECT_CONFIG_INVALID", { root }, { cause })
    }
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
      throw new ApplicationError("PROJECT_CONFIG_MISSING", { root }, { cause })
    }
    throw cause
  }
}

async function readRegularProjectText(path: string, artifact: string): Promise<string> {
  let handle: FileHandle | undefined
  try {
    handle = await openNonBlockingNoFollow(path)
    if (!(await handle.stat()).isFile()) throw new ProjectError("PATH_INVALID", { artifact })
    const bytes = await readFileAtMost(handle, PROJECT_CONFIG_MAX_BYTES)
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
