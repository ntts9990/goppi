import { dirname, resolve } from "node:path"

/** The directory at the project root that holds everything Goppi stores for the project. */
export const GOPPI_DIRECTORY = ".goppi"

/** Keeps the whole directory, this file too, out of a plain `git add`. `git add -f` still works. */
export const GOPPI_IGNORE_FILE = { path: ".goppi/.gitignore", content: "*\n" } as const

export const GOPPI_LAYOUT = {
  config: ".goppi/config.json",
  policy: ".goppi/policy.json",
  evalsetDraft: ".goppi/evalset/draft",
  evalsetApproved: ".goppi/evalset/approved",
  evalsetCandidates: ".goppi/evalset/candidates",
  evalsetInventory: ".goppi/evalset/inventory",
  evalsetPrivate: ".goppi/evalset/private",
  runs: ".goppi/runs",
  evidence: ".goppi/evidence",
  reports: ".goppi/reports",
  proposals: ".goppi/proposals",
  cache: ".goppi/cache",
} as const

export type ProjectLayout = Readonly<{
  readonly projectFile: string
  readonly projectRoot: string
  readonly paths: Readonly<Record<keyof typeof GOPPI_LAYOUT, string>>
}>

export function resolveProjectLayout(projectFile: string): ProjectLayout {
  const absoluteProjectFile = resolve(projectFile)
  const projectRoot = dirname(absoluteProjectFile)
  return {
    projectFile: absoluteProjectFile,
    projectRoot,
    paths: {
      config: resolve(projectRoot, GOPPI_LAYOUT.config),
      policy: resolve(projectRoot, GOPPI_LAYOUT.policy),
      evalsetDraft: resolve(projectRoot, GOPPI_LAYOUT.evalsetDraft),
      evalsetApproved: resolve(projectRoot, GOPPI_LAYOUT.evalsetApproved),
      evalsetCandidates: resolve(projectRoot, GOPPI_LAYOUT.evalsetCandidates),
      evalsetInventory: resolve(projectRoot, GOPPI_LAYOUT.evalsetInventory),
      evalsetPrivate: resolve(projectRoot, GOPPI_LAYOUT.evalsetPrivate),
      runs: resolve(projectRoot, GOPPI_LAYOUT.runs),
      evidence: resolve(projectRoot, GOPPI_LAYOUT.evidence),
      reports: resolve(projectRoot, GOPPI_LAYOUT.reports),
      proposals: resolve(projectRoot, GOPPI_LAYOUT.proposals),
      cache: resolve(projectRoot, GOPPI_LAYOUT.cache),
    },
  }
}
