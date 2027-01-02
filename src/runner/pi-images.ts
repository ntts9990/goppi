import type { AgentRunnerImages } from "./agent-runner.js"

/** The messages that Pi sends to the model as input. A model message carries no image. */
const INPUT_ROLES: ReadonlySet<unknown> = new Set(["user", "toolResult", "custom"])

/**
 * The line that Pi 1.8.0 adds beside an image after it made the image smaller or compressed it again
 * (`utils/image-resize.js`). Pi can keep the width and the height and change only the compression.
 */
const RESIZE_NOTE = /^\[Image: original \d+x\d+, displayed at \d+x\d+\. /mu

/**
 * The images in the input messages of one attempt, or `undefined` when there is none.
 *
 * Pi puts its text about a left-out image only in the request, which Goppi does not read. The message
 * keeps the image itself, so the image block is the evidence and no text alone counts: a text file can
 * contain the same words. Pi replaces an image that it cannot decode with a text, and a text file can
 * give exactly the same message, so such an image is not counted.
 *
 * An extension of the harness can change the model at any time. The read tool marks each image that the
 * model of that time does not accept, so an image of this tool without the mark shows another model.
 */
export function countPiImages(messages: readonly unknown[]): AgentRunnerImages | undefined {
  let count = 0
  let unsupported = 0
  let resized = 0
  let modelChanged = false
  let firstModel: AgentRunnerImages["firstModel"]
  let modelName: string | undefined
  let modelId: string | undefined
  /** The images since the last response that Pi marked for another model than the one of it. */
  const markedForOther = new Map<string, number>()
  // The new model can get each image, except those that Pi marked for it since the last response.
  const changeModel = (kept = 0) => {
    modelChanged = true
    unsupported = kept
    markedForOther.clear()
  }
  for (const message of messages) {
    if (!isRecord(message)) continue
    const { provider, model } = message
    // A message without a name does not show another model.
    if (
      message["role"] === "assistant" &&
      typeof provider === "string" &&
      typeof model === "string"
    ) {
      firstModel ??= { provider, model }
      const name = JSON.stringify([provider, model])
      if (modelName !== undefined && modelName !== name) changeModel(markedForOther.get(model))
      // The extension selected another model only while Pi read an image. This model can have got it.
      else for (const [other, marked] of markedForOther) if (other !== model) unsupported -= marked
      modelName = name
      modelId = model
      markedForOther.clear()
    }
    if (!INPUT_ROLES.has(message["role"])) continue
    const content = Array.isArray(message["content"]) ? message["content"].filter(isRecord) : []
    const images = content.filter((block) => block["type"] === "image").length
    if (images === 0) continue
    count += images
    if (message["role"] !== "toolResult") continue
    const details = message["details"]
    const mark = isRecord(details) ? details["imageUnsupportedByModel"] : undefined
    if (typeof mark === "string") {
      unsupported += images
      // An extension can change the model before the image is read, so the mark names the next model.
      if (mark !== modelId) markedForOther.set(mark, images + (markedForOther.get(mark) ?? 0))
    } else if (message["toolName"] === "read") changeModel()
    // The read tool gives one image and its notes in one message.
    if (
      message["toolName"] === "read" &&
      content.some(({ type, text }) => type === "text" && RESIZE_NOTE.test(String(text)))
    )
      resized += images
  }
  if (count === 0) return undefined
  return {
    count,
    unsupported,
    resized,
    ...(modelChanged ? { modelChanged } : {}),
    ...(firstModel === undefined ? {} : { firstModel }),
  }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null
}
