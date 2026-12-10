import { realpathSync } from "node:fs"
import { tmpdir } from "node:os"

/**
 * The one owner of the host directory under which tests create the temporary directories that Goppi
 * checks as canonical paths and that a Docker container may bind-mount: the canonical
 * `os.tmpdir()`. Sources checked 2026-11-15.
 *
 * - `os.tmpdir()` reads `TMPDIR`, then `TMP` and `TEMP`, and falls back to `/tmp` (Node.js 24 `os`
 *   documentation). POSIX defines `TMPDIR` as "a pathname of a directory made available for
 *   programs that need a place to create temporary files" (POSIX.1-2024, XBD 8.3).
 * - `realpathSync` resolves every symbolic link in it. Goppi refuses a path whose `realpath` differs
 *   from it (for example `src/application/task-world/calibration-materialize.ts`), and the macOS
 *   per-user `TMPDIR` lies under the `/var` symlink.
 * - Docker Desktop for Mac shares "/Users, /Volumes, /private, /tmp and /var/folders" by default
 *   (https://docs.docker.com/desktop/settings-and-maintenance/settings/, File sharing), which
 *   covers that canonical `/private/var/folders/...` directory.
 * - A Linux Docker Engine binds only host paths it can reach. A snap-installed engine expects "all
 *   files that `docker` needs access to" under `$HOME` (https://github.com/canonical/docker-snap),
 *   and a rootless one runs as its user. On such a host, point `TMPDIR` at a directory it can bind.
 *
 * `architecture:check` keeps hard-coded macOS roots out of tests
 * (`tests/architecture/test-tree-policy.ts`).
 */
export const HOST_TEMPORARY_ROOT = realpathSync(tmpdir())
