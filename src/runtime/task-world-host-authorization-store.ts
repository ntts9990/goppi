import { randomBytes } from "node:crypto"
import { userInfo } from "node:os"
import { isAbsolute, join, posix } from "node:path"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import {
  type TaskWorldExecutionGrantV2Body,
  type TaskWorldLiveExecutionPolicyBody,
  taskWorldExecutionGrantV2BindingMessage,
  taskWorldLiveExecutionPolicyBindingMessage,
} from "../contracts/task-world-execution-v2.js"
import {
  createTaskWorldHostAuthorizationRecords,
  judgeTaskWorldHostAuthorization,
  TASK_WORLD_HOST_AUTHORIZATION_MAX_BYTES,
  TASK_WORLD_HOST_KEY_BYTES,
  type TaskWorldHostAuthorizationDecision,
  type TaskWorldHostAuthorizationKey,
  type TaskWorldHostAuthorizationSlot,
  TaskWorldHostAuthorizationSubjectSchema,
  type TaskWorldHostAuthorizationUnknownCause,
  type TaskWorldHostBinding,
  TaskWorldHostBindingSchema,
  TaskWorldHostIdentitySchema,
  taskWorldHostAuthorizationKeys,
  taskWorldHostKeyMac,
  taskWorldHostKeyMacMatches,
  taskWorldHostPolicyAttemptKey,
  verifyTaskWorldHostAuthorization,
} from "../contracts/task-world-host-authorization.js"
import {
  projectDirectoryExists,
  readObservedProjectDirectory,
  readProjectFile,
  resolveOptionalProjectDirectoryWithIdentity,
} from "../project/artifacts.js"
import { ProjectError } from "../project/errors.js"
import {
  writeImmutableProjectJson,
  writeImmutableProjectText,
} from "../project/immutable-artifacts.js"
import {
  isMissing,
  isPublicationScanBudgetExhausted,
  isResolvablePrivateFilePublicationResidue,
  parsePrivateFilePublicationTemporary,
  verifyPrivateDirectory,
  walkOwnedDirectoryChain,
} from "../project/private-filesystem.js"
import { type DockerDaemonBinding, PROCESS_HOST } from "./docker-store.js"

/**
 * The account-home-relative host-state root on each supported platform. The Linux path is the XDG
 * Base Directory default for `$XDG_STATE_HOME`, deliberately without reading that variable.
 */
const HOST_STATE_SEGMENTS: Readonly<Partial<Record<NodeJS.Platform, readonly string[]>>> = {
  darwin: ["Library", "Application Support", "Goppi", "authorizations"],
  linux: [".local", "state", "goppi", "authorizations"],
}
/**
 * The key and each record publish into a directory of their own. The private file owner refuses a
 * publication directory holding crash residue it does not resolve (a live writer's temporary, or
 * one in neither crash shape), so this confines such residue to the one key or record it was
 * writing instead of every record beside it.
 */
const KEY_DIRECTORY = "key"
const KEY_NAME = "host-binding.key"
const KEY_PATH = `${KEY_DIRECTORY}/${KEY_NAME}`
const KEY_TEXT = new RegExp(`^[0-9a-f]{${2 * TASK_WORLD_HOST_KEY_BYTES}}\\n$`, "u")
const RECORDS = "records"
const RECORD_NAME = "record.json"
// A publication directory holds one target and, after a crash, its temporaries; more is not ours.
const RESIDUE_SCAN_ENTRIES = 64
/**
 * How long a read waits out another process's publication of the key or a record, and the backoff
 * between its reads. Each read's own publication scan gives up after a bounded number of passes,
 * which a slow fsync on a busy host can exceed; that says the writer has not finished, not that
 * anything is wrong. The limit bounds the wait so that a writer that never finishes is reported.
 */
const PUBLICATION_SETTLE_LIMIT_MS = 10_000
const PUBLICATION_SETTLE_FIRST_DELAY_MS = 10
const PUBLICATION_SETTLE_MAX_DELAY_MS = 500
const UNSETTLED = Symbol("publication_unsettled")

export type TaskWorldHostAuthorizationRequest = Readonly<{
  /** The daemon the caller's pinned Docker session observed (`captureDockerDaemonSession`). */
  daemon: DockerDaemonBinding
  authorizationId: string
  grantDigest: string
  policyDigest: string
  attemptId: string
}>

export type TaskWorldHostAuthorizationResult =
  | TaskWorldHostAuthorizationDecision
  | Readonly<{ state: "unsupported_host" }>

type Unsupported = Readonly<{ state: "unsupported_host" }>
type Unknown = Extract<TaskWorldHostAuthorizationDecision, { state: "authorization_state_unknown" }>

export type TaskWorldHostBindingObservation =
  | Readonly<{ state: "observed"; binding: TaskWorldHostBinding }>
  | Unsupported
export type TaskWorldHostBindingSeal =
  | Readonly<{ state: "sealed"; host_binding_mac: string }>
  | Unknown
  | Unsupported
export type TaskWorldHostBindingVerifier =
  | Readonly<{ state: "ready"; verify: (message: string, mac: string) => boolean }>
  | Unknown
  | Unsupported

export type TaskWorldHostAuthorizationStore = Readonly<{
  /**
   * The binding this process presents with the caller's pinned daemon: the OS account's UID, this
   * host's name and that daemon. It touches no file.
   */
  observeBinding(daemon: DockerDaemonBinding): TaskWorldHostBindingObservation
  /**
   * The host-binding MAC of a live policy or grant body under this account's host key, minting the
   * key on first use. The store derives each record's domain-separated message itself, so it signs
   * nothing else; the key never leaves this module. The body must bind this process's operator UID
   * and host: sealing for another account or host is a caller error.
   */
  sealPolicyBinding(policy: TaskWorldLiveExecutionPolicyBody): Promise<TaskWorldHostBindingSeal>
  sealGrantBinding(grant: TaskWorldExecutionGrantV2Body): Promise<TaskWorldHostBindingSeal>
  /**
   * A verifier for MACs sealed under this account's host key. It never creates the root or the
   * key: without one nothing was sealed here, so no MAC verifies.
   */
  verifyBinding(): Promise<TaskWorldHostBindingVerifier>
  /** Reads the two records of one authorization; never creates the root, the key or a record. */
  inspect(request: TaskWorldHostAuthorizationRequest): Promise<TaskWorldHostAuthorizationResult>
  /**
   * Reads whether a sealed policy attempt is consumed, by whichever grant: its record names that
   * grant, and both of that grant's records are then judged as `inspect` judges them. It never
   * creates the root, the key or a record; without them nothing was consumed here.
   */
  inspectPolicyAttempt(
    request: Pick<TaskWorldHostAuthorizationRequest, "daemon" | "policyDigest" | "attemptId">,
  ): Promise<TaskWorldHostAuthorizationResult>
  /**
   * Publishes both records in key order, each durable before the next, and returns `acquired` only
   * when this call created both. Any earlier, partial or damaged state is reported, never
   * repaired, deleted or rewritten.
   */
  acquire(request: TaskWorldHostAuthorizationRequest): Promise<TaskWorldHostAuthorizationResult>
}>

/**
 * What the store observes about this host. Production reads the effective user's OS account record
 * (`os.userInfo()`, getpwuid: not `$HOME`, unlike `os.homedir()`), this process's host name and the
 * clock. @internal Tests replace these to place the root and simulate another account or host.
 */
export type TaskWorldHostAuthorizationObservation = Readonly<{
  platform: NodeJS.Platform
  account: () => Readonly<{ uid: number; homedir: string }>
  hostIdentity: string
  now: () => Date
  /** The monotonic clock and the wait that bound waiting out another process's publication. */
  publicationSettle: PublicationSettle
  /** @internal Test-only fault boundary after the first record is durable. */
  afterFirstRecord?: () => Promise<void>
}>

type PublicationSettle = Readonly<{
  monotonicNow: () => number
  sleep: (ms: number) => Promise<void>
}>

const PROCESS_OBSERVATION: TaskWorldHostAuthorizationObservation = {
  platform: process.platform,
  account: () => {
    const { uid, homedir } = userInfo()
    return { uid, homedir }
  },
  hostIdentity: PROCESS_HOST,
  now: () => new Date(),
  publicationSettle: {
    monotonicNow: () => performance.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  },
}

export type TaskWorldHostAuthorizationRoot =
  | Readonly<{
      state: "supported"
      operator_uid: number
      account_home: string
      segments: readonly string[]
      path: string
    }>
  | Readonly<{ state: "unsupported_host" }>

/** Where this account's authorization records live. It touches no file. */
export function resolveTaskWorldHostAuthorizationRoot(
  observation: Partial<TaskWorldHostAuthorizationObservation> = {},
): TaskWorldHostAuthorizationRoot {
  const observe = { ...PROCESS_OBSERVATION, ...observation }
  const segments = HOST_STATE_SEGMENTS[observe.platform]
  if (segments === undefined) return { state: "unsupported_host" }
  let account: Readonly<{ uid: number; homedir: string }>
  try {
    account = observe.account()
  } catch {
    return { state: "unsupported_host" }
  }
  if (!Number.isSafeInteger(account.uid) || account.uid < 0 || !isAbsolute(account.homedir))
    return { state: "unsupported_host" }
  return {
    state: "supported",
    operator_uid: account.uid,
    account_home: account.homedir,
    segments,
    path: join(account.homedir, ...segments),
  }
}

/** The operator account's host-scoped one-use authorization records, across all projects. */
export function openTaskWorldHostAuthorizationStore(
  observation: Partial<TaskWorldHostAuthorizationObservation> = {},
): TaskWorldHostAuthorizationStore {
  const observe = { ...PROCESS_OBSERVATION, ...observation }

  const observeBinding = (daemon: DockerDaemonBinding): TaskWorldHostBindingObservation => {
    const root = resolveTaskWorldHostAuthorizationRoot(observe)
    if (root.state === "unsupported_host") return root
    if (!TaskWorldHostIdentitySchema.safeParse(observe.hostIdentity).success)
      return { state: "unsupported_host" }
    const binding = TaskWorldHostBindingSchema.safeParse({
      operator_uid: root.operator_uid,
      host_identity: observe.hostIdentity,
      docker_context_name: daemon.context_name,
      docker_engine_id: daemon.engine_id,
    })
    if (!binding.success) throw new TypeError("TASK_WORLD_HOST_AUTHORIZATION_REQUEST_INVALID")
    return { state: "observed", binding: binding.data }
  }

  /** The verified root and host key; null when either is absent and `create` is false. */
  const openHostKey = async (
    create: boolean,
  ): Promise<Readonly<{ store: HostState; key: Buffer }> | null | Unknown | Unsupported> => {
    const root = resolveTaskWorldHostAuthorizationRoot(observe)
    if (root.state === "unsupported_host") return root
    let leaf: string | undefined
    try {
      leaf = await walkOwnedDirectoryChain(root.account_home, root.segments, create)
    } catch (cause) {
      return unknown("host_state_unsafe", walkFailureLocation(root.segments, cause))
    }
    if (leaf === undefined) return null
    const store: HostState = {
      leaf,
      segments: root.segments,
      settle: observe.publicationSettle,
    }
    const key = await readHostKey(store, create)
    if (key === null || "state" in key) return key
    return { store, key }
  }

  const operate = async (
    request: TaskWorldHostAuthorizationRequest,
    create: boolean,
  ): Promise<TaskWorldHostAuthorizationResult> => {
    const subject = TaskWorldHostAuthorizationSubjectSchema.safeParse({
      authorization_id: request.authorizationId,
      grant_digest: request.grantDigest,
      policy_digest: request.policyDigest,
      attempt_id: request.attemptId,
    })
    if (!subject.success) throw new TypeError("TASK_WORLD_HOST_AUTHORIZATION_REQUEST_INVALID")
    const binding = observeBinding(request.daemon)
    if (binding.state === "unsupported_host") return binding
    const opened = await openHostKey(create)
    if (opened === null) return { state: "not_consumed" }
    if ("state" in opened) return opened
    const { store, key } = opened
    const { leaf } = store

    const keys = taskWorldHostAuthorizationKeys(subject.data)
    const judge = async (created: readonly [boolean, boolean]) =>
      judgeTaskWorldHostAuthorization({
        key,
        observed: binding.binding,
        subject: subject.data,
        slots: [
          await readSlot(store, keys[0], created[0]),
          await readSlot(store, keys[1], created[1]),
        ],
      })
    const before = await judge([false, false])
    if (!create || before.state !== "not_consumed") return before

    const records = createTaskWorldHostAuthorizationRecords(
      key,
      binding.binding,
      subject.data,
      observe.now(),
    )
    const created: [boolean, boolean] = [false, false]
    for (const index of [0, 1] as const) {
      try {
        created[index] =
          (await writeImmutableProjectJson(leaf, recordPath(keys[index]), records[index], {
            parent: "ensure",
          })) === "created"
      } catch {
        // The judgment below reads what was actually published.
      }
      if (!created[index]) break
      if (index === 0) await observe.afterFirstRecord?.()
    }
    const after = await judge(created)
    if (after.state === "not_consumed") return unknown("publication_failed")
    if (
      after.state === "acquired" &&
      (after.record_digests[0] !== records[0].content_digest ||
        after.record_digests[1] !== records[1].content_digest)
    )
      return unknown("record_invalid")
    return after
  }

  const sealBinding = async (
    binding: TaskWorldHostBinding,
    message: string,
  ): Promise<TaskWorldHostBindingSeal> => {
    const observed = observeBinding({
      context_name: binding.docker_context_name,
      engine_id: binding.docker_engine_id,
    })
    if (observed.state === "unsupported_host") return observed
    if (
      canonicalJson(observed.binding) !== canonicalJson(TaskWorldHostBindingSchema.parse(binding))
    )
      throw new TypeError("TASK_WORLD_HOST_BINDING_NOT_OBSERVED")
    const opened = await openHostKey(true)
    if (opened === null) return unknown("key_unavailable")
    if ("state" in opened) return opened
    return { state: "sealed", host_binding_mac: taskWorldHostKeyMac(opened.key, message) }
  }

  return Object.freeze({
    observeBinding,
    sealPolicyBinding: (policy) =>
      sealBinding(policy.host_binding, taskWorldLiveExecutionPolicyBindingMessage(policy)),
    sealGrantBinding: (grant) =>
      sealBinding(grant.host_binding, taskWorldExecutionGrantV2BindingMessage(grant)),
    verifyBinding: async () => {
      const opened = await openHostKey(false)
      if (opened === null) return { state: "ready", verify: () => false }
      if ("state" in opened) return opened
      const { key } = opened
      return {
        state: "ready",
        verify: (message, mac) => taskWorldHostKeyMacMatches(key, message, mac),
      }
    },
    inspect: (request) => operate(request, false),
    inspectPolicyAttempt: async (request) => {
      const binding = observeBinding(request.daemon)
      if (binding.state === "unsupported_host") return binding
      const opened = await openHostKey(false)
      if (opened === null) return { state: "not_consumed" }
      if ("state" in opened) return opened
      const slot = await readSlot(
        opened.store,
        taskWorldHostPolicyAttemptKey({
          policy_digest: request.policyDigest,
          attempt_id: request.attemptId,
        }),
        false,
      )
      if (slot.state === "absent") return { state: "not_consumed" }
      if (slot.state === "residue") return unknown("publication_residue", slot.location)
      if (slot.state === "unsettled") return unknown("publication_unsettled", slot.location)
      if (slot.state === "unreadable") return unknown("record_invalid")
      let record: ReturnType<typeof verifyTaskWorldHostAuthorization>
      try {
        record = verifyTaskWorldHostAuthorization(slot.value)
      } catch {
        return unknown("record_invalid")
      }
      // The record's MAC, binding and its pair are judged with the grant it names.
      return operate(
        {
          daemon: request.daemon,
          authorizationId: record.authorization_id,
          grantDigest: record.grant_digest,
          policyDigest: request.policyDigest,
          attemptId: request.attemptId,
        },
        false,
      )
    },
    acquire: (request) => operate(request, true),
  })
}

/**
 * The verified authorization root, its account-home-relative segments for locations, and the bound
 * on waiting out another process's publication there.
 */
type HostState = Readonly<{ leaf: string; segments: readonly string[]; settle: PublicationSettle }>

/**
 * The host key, or null when neither it nor any record exists and `create` is false. With `create`
 * it is minted once with no-replace publication; a concurrent minter's key wins and is read back.
 * A damaged key, or a missing one while records survive, is never replaced.
 */
async function readHostKey(store: HostState, create: boolean): Promise<Buffer | null | Unknown> {
  const read = async (): Promise<Buffer | null | Unknown> => {
    let text: string | typeof UNSETTLED
    try {
      text = await readSettled(store, KEY_PATH, 2 * TASK_WORLD_HOST_KEY_BYTES + 1)
    } catch (cause) {
      if (isMissing(cause)) return null
      return (await holdsPublicationResidue(store.leaf, KEY_DIRECTORY, KEY_NAME))
        ? unknown("publication_residue", homeRelative(store, KEY_DIRECTORY))
        : keyUnavailable(store)
    }
    if (text === UNSETTLED)
      return unknown("publication_unsettled", homeRelative(store, KEY_DIRECTORY))
    return KEY_TEXT.test(text) ? Buffer.from(text.slice(0, -1), "hex") : keyUnavailable(store)
  }
  const existing = await read()
  if (existing !== null) return existing
  let recordsExist: boolean
  try {
    recordsExist = await projectDirectoryExists(store.leaf, RECORDS)
  } catch {
    return unknown("host_state_unsafe", homeRelative(store, RECORDS))
  }
  // A concurrent first acquisition may publish its key and then its records between the reads.
  if (recordsExist) return (await read()) ?? keyUnavailable(store)
  if (!create) return null
  try {
    await writeImmutableProjectText(
      store.leaf,
      KEY_PATH,
      `${randomBytes(TASK_WORLD_HOST_KEY_BYTES).toString("hex")}\n`,
      { parent: "ensure" },
    )
  } catch {
    // Another minter's key, or the reason none can be read, is what the read below reports.
  }
  return (await read()) ?? keyUnavailable(store)
}

/**
 * Why no key could be read: a key directory that is not a private directory of this account is
 * unsafe host state a person can fix there; otherwise the key itself is unavailable.
 */
async function keyUnavailable(store: HostState): Promise<Unknown> {
  try {
    await verifyPrivateDirectory(join(store.leaf, KEY_DIRECTORY), KEY_DIRECTORY)
  } catch (cause) {
    if (!isMissing(cause)) return unknown("host_state_unsafe", homeRelative(store, KEY_DIRECTORY))
  }
  return unknown("key_unavailable", homeRelative(store, KEY_PATH))
}

async function readSlot(
  store: HostState,
  key: TaskWorldHostAuthorizationKey,
  created: boolean,
): Promise<TaskWorldHostAuthorizationSlot> {
  const path = recordPath(key)
  const directory = posix.dirname(path)
  let text: string
  try {
    const read = await readSettled(store, path, TASK_WORLD_HOST_AUTHORIZATION_MAX_BYTES)
    if (read === UNSETTLED) return { state: "unsettled", location: homeRelative(store, directory) }
    text = read
    for (const ancestor of [RECORDS, posix.dirname(directory), directory])
      await verifyPrivateDirectory(join(store.leaf, ancestor), ancestor)
  } catch (cause) {
    if (isMissing(cause)) return { state: "absent" }
    return (await holdsPublicationResidue(store.leaf, directory, RECORD_NAME))
      ? { state: "residue", location: homeRelative(store, directory) }
      : { state: "unreadable" }
  }
  try {
    const value = JSON.parse(text) as unknown
    return text === `${canonicalJson(value)}\n`
      ? { state: "present", value, created }
      : { state: "unreadable" }
  } catch {
    return { state: "unreadable" }
  }
}

/**
 * Reads a leaf-relative key or record file, waiting out another process's publication beside it.
 * The read's publication scan running out of passes or time means only that a writer there has
 * not finished, so it is never judged as residue: the file is read again, with backoff, until
 * `PUBLICATION_SETTLE_LIMIT_MS`, and past that the state is `UNSETTLED`. Every other failure is
 * thrown for the caller to judge.
 */
async function readSettled(
  store: HostState,
  path: string,
  maxBytes: number,
): Promise<string | typeof UNSETTLED> {
  const { monotonicNow, sleep } = store.settle
  const stopAt = monotonicNow() + PUBLICATION_SETTLE_LIMIT_MS
  let delay = PUBLICATION_SETTLE_FIRST_DELAY_MS
  while (true) {
    try {
      return await readProjectFile(store.leaf, path, { maxBytes })
    } catch (cause) {
      if (!isPublicationScanBudgetExhausted(cause)) throw cause
    }
    const remaining = stopAt - monotonicNow()
    if (remaining <= 0) return UNSETTLED
    await sleep(Math.min(delay, remaining))
    delay = Math.min(2 * delay, PUBLICATION_SETTLE_MAX_DELAY_MS)
  }
}

/**
 * Whether a leaf-relative publication directory holds a temporary of `name` that the private file
 * owner refuses: a writer still alive, or a shape it does not resolve. It reads past a dead
 * writer's temporary in either crash shape (one link, or a second name for the final file), so
 * only a refused one explains a read that failed beside it. This only names why.
 */
async function holdsPublicationResidue(
  leaf: string,
  directory: string,
  name: string,
): Promise<boolean> {
  try {
    const observed = await resolveOptionalProjectDirectoryWithIdentity(leaf, directory)
    if (observed === undefined) return false
    return await readObservedProjectDirectory(observed, directory, async (entries) => {
      let seen = 0
      for await (const entry of entries) {
        seen += 1
        if (seen > RESIDUE_SCAN_ENTRIES) return false
        if (
          parsePrivateFilePublicationTemporary(entry.name)?.targetName === name &&
          !(await isResolvablePrivateFilePublicationResidue(join(observed.path, entry.name)))
        )
          return true
      }
      return false
    })
  } catch {
    return false
  }
}

/** Records fan out by the key's first byte, then sit alone in a directory named by the key. */
function recordPath(key: TaskWorldHostAuthorizationKey): string {
  const hex = key.key_digest.slice("sha256:".length)
  return `${RECORDS}/${hex.slice(0, 2)}/${hex}/${RECORD_NAME}`
}

function homeRelative(store: HostState, leafRelative: string): string {
  return posix.join(...store.segments, leafRelative)
}

/** The account-home-relative component the walk refused, from the segment it names. */
function walkFailureLocation(segments: readonly string[], cause: unknown): string | undefined {
  if (!(cause instanceof ProjectError)) return undefined
  const artifact = cause.context["artifact"]
  if (artifact === "account_home" || artifact === "project_root") return "."
  const index = artifact === undefined ? -1 : segments.indexOf(artifact)
  return index < 0 ? undefined : posix.join(...segments.slice(0, index + 1))
}

function unknown(cause: TaskWorldHostAuthorizationUnknownCause, location?: string): Unknown {
  return location === undefined
    ? { state: "authorization_state_unknown", cause }
    : { state: "authorization_state_unknown", cause, location }
}
