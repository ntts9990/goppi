import { createHash } from "node:crypto"
import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const LEGACY_FIXTURE_ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../fixtures/legacy-offline-assessment",
)

type LegacyFixtureManifest = Readonly<{
  schema: "goppi.legacy_offline_assessment_fixture_manifest.v1"
  files: readonly Readonly<{ path: string; bytes: number; sha256: string }>[]
}>

export async function materializeLegacyOfflineAssessmentFixture(
  suppliedProjectRoot?: string,
): Promise<string> {
  const projectRoot =
    suppliedProjectRoot ?? (await mkdtemp(join(tmpdir(), "goppi-legacy-v1-project-")))
  await mkdir(projectRoot, { recursive: true, mode: 0o700 })
  await chmod(projectRoot, 0o700)

  const manifest = JSON.parse(
    await readFile(join(LEGACY_FIXTURE_ROOT, "manifest.json"), "utf8"),
  ) as LegacyFixtureManifest
  if (manifest.schema !== "goppi.legacy_offline_assessment_fixture_manifest.v1")
    throw new Error("legacy fixture manifest schema mismatch")

  for (const file of manifest.files) {
    const target = resolve(projectRoot, file.path)
    if (relative(projectRoot, target).startsWith(".."))
      throw new Error(`legacy fixture path escapes project root: ${file.path}`)
    const bytes = await readFile(join(LEGACY_FIXTURE_ROOT, "project", file.path))
    if (bytes.byteLength !== file.bytes)
      throw new Error(`legacy fixture byte length mismatch: ${file.path}`)
    if (createHash("sha256").update(bytes).digest("hex") !== file.sha256)
      throw new Error(`legacy fixture digest mismatch: ${file.path}`)

    await ensurePrivateDirectory(dirname(target), projectRoot)
    await writeFile(target, bytes, { flag: "wx", mode: 0o600 })
    await chmod(target, 0o600)
    if (((await stat(target)).mode & 0o777) !== 0o600)
      throw new Error(`legacy fixture file mode mismatch: ${file.path}`)
  }

  return projectRoot
}

async function ensurePrivateDirectory(path: string, projectRoot: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  for (let current = path; current.startsWith(projectRoot); current = dirname(current)) {
    await chmod(current, 0o700)
    if (((await stat(current)).mode & 0o777) !== 0o700)
      throw new Error(`legacy fixture directory mode mismatch: ${current}`)
    if (current === projectRoot) break
  }
}
