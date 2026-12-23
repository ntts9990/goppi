import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { createLocalDockerExecutor } from "../../runtime/docker-executor.js"
import { validateDockerHarnessSnapshot } from "../../runtime/docker-snapshot.js"
import { createLocalNativeExecutor } from "../../runtime/native-executor.js"
import {
  exportBaselineSnapshot,
  type HarnessInventory,
  type HarnessSnapshot,
} from "../live-execution/harness-snapshot.js"
import {
  exportNativeBaselineSnapshot,
  type NativeHarnessSnapshot,
  validateNativeHarnessSnapshot,
} from "../live-execution/native-snapshot.js"
import type { LocalAaPairEnrollment, LocalAaPairPlan } from "./backend-contracts.js"
import { LocalAaError } from "./errors.js"

type EnrollmentHarness = LocalAaPairEnrollment["harness"]
export async function freezeAaHarness(input: {
  readonly runRoot: string
  readonly inventory: HarnessInventory
  readonly plan: LocalAaPairPlan
}): Promise<EnrollmentHarness> {
  switch (input.plan.schema) {
    case "goppi.local_aa_pair_plan.v1": {
      const snapshot = await exportBaselineSnapshot(input.runRoot, input.inventory)
      return {
        harness_version: snapshot.harness_version,
        manifest: snapshot.manifest,
        snapshot_bind: snapshot.bind,
        files: snapshot.files,
      }
    }
    case "goppi.local_aa_pair_plan.v2": {
      const snapshot = await exportNativeBaselineSnapshot(input.runRoot, input.inventory)
      return {
        harness_version: snapshot.harness_version,
        manifest: snapshot.manifest,
        snapshot_bind: snapshot.reference,
        files: snapshot.files,
      }
    }
    default:
      return assertNever(input.plan)
  }
}
export async function validateFrozenAaHarness(
  root: string,
  enrollment: LocalAaPairEnrollment,
): Promise<void> {
  const snapshot =
    enrollment.schema === "goppi.local_aa_pair_enrollment.v2"
      ? await validateNativeHarnessSnapshot(root, enrollment.harness.snapshot_bind)
      : await validateDockerHarnessSnapshot(root, enrollment.harness.snapshot_bind)
  if (
    snapshot.manifest.harness_version !== enrollment.harness.harness_version ||
    canonicalJson(snapshot.manifest.manifest) !== canonicalJson(enrollment.harness.manifest)
  )
    throw new LocalAaError("LOCAL_AA_IDENTITY_CONFLICT")
  const actual = snapshot.manifest.source_files
    .map((file) => ({ path: file.path, bytes: file.bytes }))
    .sort((a, b) => a.path.localeCompare(b.path))
  const recorded = enrollment.harness.files
    .map((file) => ({ path: file.path.slice("harness/".length), bytes: file.bytes }))
    .sort((a, b) => a.path.localeCompare(b.path))
  if (canonicalJson(actual) !== canonicalJson(recorded))
    throw new LocalAaError("LOCAL_AA_IDENTITY_CONFLICT")
}
export function aaExecutionBackend(input: {
  readonly root: string
  readonly plan: LocalAaPairPlan
  readonly enrollment: LocalAaPairEnrollment
  readonly dockerExecutable: string
}) {
  const { plan, enrollment } = input
  switch (plan.schema) {
    case "goppi.local_aa_pair_plan.v1": {
      if (enrollment.schema !== "goppi.local_aa_pair_enrollment.v1")
        throw new LocalAaError("LOCAL_AA_IDENTITY_CONFLICT")
      const harness: HarnessSnapshot = {
        bind: enrollment.harness.snapshot_bind,
        harness_version: enrollment.harness.harness_version,
        manifest: enrollment.harness.manifest,
        files: enrollment.harness.files,
      }
      return {
        backend: "docker" as const,
        runner: plan.runner,
        verifier: plan.verifier,
        resources: plan.resources,
        harness,
        execute: createLocalDockerExecutor({
          projectRoot: input.root,
          dockerExecutable: input.dockerExecutable,
        }),
      }
    }
    case "goppi.local_aa_pair_plan.v2": {
      if (enrollment.schema !== "goppi.local_aa_pair_enrollment.v2")
        throw new LocalAaError("LOCAL_AA_IDENTITY_CONFLICT")
      const harness: NativeHarnessSnapshot = {
        reference: enrollment.harness.snapshot_bind,
        harness_version: enrollment.harness.harness_version,
        manifest: enrollment.harness.manifest,
        files: enrollment.harness.files,
      }
      return {
        backend: "native" as const,
        runner: plan.runner,
        verifier: plan.verifier,
        resources: plan.resources,
        harness,
        execute: createLocalNativeExecutor({
          projectRoot: input.root,
          snapshotValidator: validateNativeHarnessSnapshot,
          refuseWithoutPlace: true,
        }),
      }
    }
    default:
      return assertNever(plan)
  }
}
function assertNever(value: never): never {
  throw new TypeError(`Unexpected A/A backend: ${JSON.stringify(value)}`)
}
