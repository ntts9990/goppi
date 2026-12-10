import { describe, expect, it } from "vitest"
import { tokenizeExtensionArguments } from "../../src/extension/arguments.js"

describe("literal extension arguments", () => {
  it("handles quotes, spaces, empty values and escaped literals without expansion", () => {
    expect(tokenizeExtensionArguments('--target "harness path"')).toEqual([
      "--target",
      "harness path",
    ])
    expect(tokenizeExtensionArguments("--target 'a; $(touch nope) | b' ")).toEqual([
      "--target",
      "a; $(touch nope) | b",
    ])
    expect(tokenizeExtensionArguments('--run "demo"')).toEqual(["--run", "demo"])
    expect(tokenizeExtensionArguments('--target ""')).toEqual(["--target", ""])
    expect(tokenizeExtensionArguments(String.raw`--target a\ b`)).toEqual(["--target", "a b"])
    expect(tokenizeExtensionArguments(String.raw`--target "a\"b\\c"`)).toEqual([
      "--target",
      'a"b\\c',
    ])
    expect(tokenizeExtensionArguments('--target "$HOME/*.json"')).toEqual([
      "--target",
      "$HOME/*.json",
    ])
  })

  it.each([
    '--target "unterminated',
    "--run trailing\\",
    "--run a\n--run b",
    "--run a\0",
    "--run a | x",
    "--run a && x",
  ])("rejects malformed syntax %j", (value) => {
    expect(() => tokenizeExtensionArguments(value)).toThrow("EXTENSION_ARGUMENTS_INVALID")
  })
})
