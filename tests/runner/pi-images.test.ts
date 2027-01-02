import { describe, expect, it } from "vitest"

import { countPiImages } from "../../src/runner/pi-images.js"

const IMAGE = { type: "image", data: "AAAA", mimeType: "image/png" }
const RESIZED =
  "Read image file [image/png]\n[Image: original 3000x1000, displayed at 2000x667. Multiply coordinates by 1.50 to map to original image.]"
const UNREADABLE =
  "Read image file [image/png]\n[Image omitted: could not be resized below the inline image size limit.]"

const text = (value: string) => ({ type: "text", text: value })
const read = (content: readonly unknown[], details?: unknown) => ({
  role: "toolResult",
  toolName: "read",
  content,
  details,
})
const marked = { imageUnsupportedByModel: "example-model-1" }

describe("the images of a Pi attempt", () => {
  it("counts each image block and the mark of the read tool", () => {
    const opened = read([text("Read image file [image/png]"), IMAGE], marked)
    expect(countPiImages([opened, opened])).toEqual({ count: 2, unsupported: 2, resized: 0 })
  })

  it("counts images of an extension, which have no mark", () => {
    expect(
      countPiImages([
        { role: "user", content: [text("Look."), IMAGE] },
        { role: "custom", customType: "note", content: [IMAGE] },
        { role: "toolResult", toolName: "screenshot", content: [IMAGE, IMAGE] },
      ]),
    ).toEqual({ count: 4, unsupported: 0, resized: 0 })
  })

  describe("when an extension changes the model", () => {
    const seen = read([IMAGE])
    const left = read([IMAGE], marked)
    const attached = { role: "user", content: [IMAGE] }
    const reply = (model: string) => ({ role: "assistant", provider: "p", model, content: [] })
    const moved = { ...reply("a"), provider: "q" }
    const markedFor = (model: string) => read([IMAGE], { imageUnsupportedByModel: model })

    it.each([
      ["an image without the mark", [seen], 1, 0],
      // Pi sends the complete conversation again, so the new model also gets the first image.
      ["a marked image before one without the mark", [left, seen], 2, 0],
      ["a marked image after one without the mark", [seen, left], 2, 1],
      ["images of an extension and of the read tool", [attached, left, seen, attached], 4, 0],
      ["a marked image before another model name", [reply("a"), left, reply("b")], 1, 0],
      ["a marked image after another model name", [reply("a"), reply("b"), left], 1, 1],
      // The extension changed the model before Pi read the image, and then the new model replied.
      ["an image marked for the next model", [reply("a"), markedFor("b"), reply("b")], 1, 1],
      ["the same name at another provider", [reply("a"), markedFor("a"), moved], 1, 0],
      [
        "an image marked for a model that did not stay",
        [reply("a"), markedFor("b"), reply("b"), reply("a")],
        1,
        0,
      ],
      ["a next model that also got an image", [reply("a"), markedFor("b"), seen, reply("b")], 2, 0],
      [
        "a mark from before a reply of the first model",
        [reply("a"), markedFor("b"), reply("a"), reply("b")],
        1,
        0,
      ],
    ])("counts only what no model got: %s", (_name, messages, count, unsupported) => {
      const { firstModel: _first, ...counts } = countPiImages(messages) ?? {}
      expect(counts).toEqual({ count, unsupported, resized: 0, modelChanged: true })
    })

    // The extension selected another model only while Pi read the image, and "a" got the image.
    it.each([
      ["one image", [reply("a"), markedFor("b"), reply("a")], 1, 0],
      ["two models", [reply("a"), markedFor("b"), markedFor("c"), reply("a")], 2, 0],
      ["an unnamed reply", [reply("a"), markedFor("b"), { role: "assistant" }, reply("a")], 1, 0],
      [
        "an image that was marked for the same model",
        [reply("a"), markedFor("a"), markedFor("b"), reply("a")],
        2,
        1,
      ],
      [
        "an image from an earlier reply",
        [reply("a"), markedFor("a"), reply("a"), markedFor("b"), reply("a")],
        2,
        1,
      ],
      // No reply shows which model was next.
      ["no reply after the image", [reply("a"), markedFor("b")], 1, 1],
    ])(
      "does not count a mark for a model that did not reply: %s",
      (_name, messages, count, unsupported) => {
        expect(countPiImages(messages)).toEqual({
          count,
          unsupported,
          resized: 0,
          firstModel: { provider: "p", model: "a" },
        })
      },
    )

    it("says nothing about a change while the model name and the marks stay the same", () => {
      expect(countPiImages([reply("a"), markedFor("a"), attached, reply("a")])).toEqual({
        count: 2,
        unsupported: 1,
        resized: 0,
        firstModel: { provider: "p", model: "a" },
      })
    })

    it("reads no change from a response without a model name", () => {
      const unnamed = { role: "assistant", content: [] }
      expect(countPiImages([unnamed, reply("a"), markedFor("a"), unnamed, reply("a")])).toEqual({
        count: 1,
        unsupported: 1,
        resized: 0,
        firstModel: { provider: "p", model: "a" },
      })
      expect(countPiImages([unnamed, left])).toEqual({ count: 1, unsupported: 1, resized: 0 })
    })
  })

  it("counts an image that Pi made smaller or compressed again", () => {
    expect(countPiImages([read([text(RESIZED), IMAGE], marked)])).toEqual({
      count: 1,
      unsupported: 1,
      resized: 1,
    })
    const sameSize = RESIZED.replace("3000x1000", "1900x1900").replace("2000x667", "1900x1900")
    expect(countPiImages([read([text(sameSize), IMAGE])])?.resized).toBe(1)
  })

  it.each([
    [
      "the words of Pi about an omitted image",
      "(tool image omitted: model does not support images)",
    ],
    ["the words of Pi about a smaller image", RESIZED],
    // Pi gives exactly this message for a broken image and for a text file with these words.
    ["the words of Pi about an image it cannot decode", UNREADABLE],
  ])("does not count %s without an image", (_name, words) => {
    expect(
      countPiImages([
        read([text(words)]),
        { role: "user", content: words },
        { role: "assistant", content: [text(words), IMAGE] },
      ]),
    ).toBeUndefined()
  })

  it("reads a message without the expected form as a message without an image", () => {
    expect(countPiImages([null, "image", { role: "user" }, read([null, 1])])).toBeUndefined()
  })
})
