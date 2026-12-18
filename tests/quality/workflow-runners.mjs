import { workflowJobs } from "./ci-workflow.mjs"

/**
 * The runner each CI workflow job names, by job ID, with a YAML alias resolved to its anchor's
 * value. The development workflow names each runner once with an anchor; the public one, which
 * may not use anchors, names it in each job. A job that calls a reusable workflow is left out.
 */
export function workflowRunners(workflow) {
  const jobs = workflowJobs(workflow)
  const anchors = new Map()
  for (const job of jobs.values()) {
    const anchor = /^ {4}runs-on: &([\w-]+) (.+)$/m.exec(job)
    if (anchor) anchors.set(anchor[1], anchor[2])
  }
  const runners = new Map()
  for (const [id, job] of jobs) {
    // A job that calls a reusable workflow names no runner; that workflow's own jobs do.
    if (/^ {4}uses: /m.test(job)) continue
    const runner = /^ {4}runs-on: (.+)$/m.exec(job)?.[1] ?? ""
    const alias = /^\*([\w-]+)$/u.exec(runner)
    runners.set(id, alias ? anchors.get(alias[1]) : runner.replace(/^&[\w-]+ /u, ""))
  }
  return runners
}
