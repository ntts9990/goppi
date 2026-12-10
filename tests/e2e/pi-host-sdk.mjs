import assert from "node:assert/strict"
import { join } from "node:path"

import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent"

/** Fail before the four known provider-auth paths run in this extension-only test process. */
export function guardModelRuntimeAuth() {
  const calls = []
  const originals = ["refresh", "getAvailable", "checkAuth", "getAuth"].map((method) => {
    const descriptor = Object.getOwnPropertyDescriptor(ModelRuntime.prototype, method)
    assert.equal(typeof descriptor?.value, "function", `Pi runtime method is missing: ${method}`)
    assert.ok(descriptor.configurable || descriptor.writable, `Cannot guard Pi runtime ${method}`)
    return [method, descriptor]
  })
  for (const [method, descriptor] of originals) {
    Object.defineProperty(ModelRuntime.prototype, method, {
      ...descriptor,
      value() {
        calls.push(method)
        throw new Error(`Pi host acceptance must not call ModelRuntime.${method}`)
      },
    })
  }
  return {
    restore: () => {
      for (const [method, descriptor] of originals)
        Object.defineProperty(ModelRuntime.prototype, method, descriptor)
    },
    assertNoCalls: () =>
      assert.deepEqual(calls, [], "Pi host acceptance invoked guarded provider-auth paths"),
  }
}

export async function createPiHost({ cwd, agentDir, extensionPath }) {
  const messages = []
  const notifications = []
  const statuses = []
  const errors = []
  const settingsManager = SettingsManager.inMemory({}, { projectTrusted: true })
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    additionalExtensionPaths: [extensionPath],
    noContextFiles: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
  })
  await resourceLoader.reload()
  const loadErrors = resourceLoader.getExtensions().errors
  assert.deepEqual(loadErrors, [], `Pi extension loader errors: ${JSON.stringify(loadErrors)}`)
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  })
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    resourceLoader,
    modelRuntime,
    settingsManager,
    sessionManager: SessionManager.inMemory(cwd),
    noTools: "all",
  })
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "message_end" && event.message.role === "custom") {
      messages.push(event.message)
    }
  })
  const uiContext = captureUi(notifications, statuses)
  await session.bindExtensions({
    uiContext,
    mode: "rpc",
    onError: (error) => errors.push(error),
  })
  assert.deepEqual(errors, [], `Pi extension binding errors: ${JSON.stringify(errors)}`)
  return {
    session,
    messages,
    notifications,
    statuses,
    errors,
    commandNames: () =>
      session.extensionRunner
        .getRegisteredCommands()
        .map((command) => command.invocationName)
        .sort(),
    prompt: async (
      text,
      customType = text.startsWith("/goppi-cancel") ? "goppi-cancel" : "goppi-result",
    ) => {
      const before = messages.length
      await session.prompt(text)
      return waitFor(
        () => messages.slice(before).find((message) => message.customType === customType),
        `${customType} message for ${text}`,
      )
    },
    close: async () => {
      try {
        await session.reload()
      } finally {
        unsubscribe()
        session.dispose()
      }
    },
  }
}

export function assertStatusCleared(host) {
  assert.ok(
    host.statuses.some((status) => status.text !== undefined),
    "command must set Pi status",
  )
  assert.equal(host.statuses.at(-1)?.text, undefined, "command must clear Pi status in finally")
}

export function resultMessage(message) {
  assert.equal(message.customType, "goppi-result")
  assert.equal(message.display, true)
  assert.equal(typeof message.content, "string")
  assert.equal(message.details?.schema, "goppi.command_result.v1")
  return message.details
}

export async function waitFor(predicate, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function captureUi(notifications, statuses) {
  const unavailable = async () => undefined
  return {
    select: unavailable,
    confirm: async () => false,
    input: unavailable,
    notify: (message, type) => notifications.push({ message, type }),
    onTerminalInput: () => () => {},
    setStatus: (key, text) => statuses.push({ key, text }),
    setWorkingMessage: () => {},
    setWorkingVisible: () => {},
    setWorkingIndicator: () => {},
    setHiddenThinkingLabel: () => {},
    setWidget: () => {},
    setFooter: () => {},
    setHeader: () => {},
    setTitle: () => {},
    custom: unavailable,
    pasteToEditor: () => {},
    setEditorText: () => {},
    getEditorText: () => "",
    editor: unavailable,
    hasPendingMessages: () => false,
    shutdown: () => {},
    getContextUsage: () => undefined,
    compact: () => {},
    getSystemPrompt: () => "",
  }
}
