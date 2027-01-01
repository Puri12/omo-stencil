import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DEFAULT_SETTINGS, readSpotlightSettings } from "../src/settings"

let directory: string
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "omo-stencil-settings-"))
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))

const read = (text: string) => {
  const path = join(directory, "stencil.json")
  writeFileSync(path, text)
  return readSpotlightSettings(path)
}

describe("stencil.json", () => {
  test("#given no file or no spotlight section #when read #then Spotlight is off", () => {
    expect(readSpotlightSettings(join(directory, "missing.json"))).toEqual(DEFAULT_SETTINGS)
    expect(read("{}").enabled).toBe(false)
  })

  test("#given some settings #when read #then the rest keep their defaults", () => {
    const url = "http://127.0.0.1:8791/v1/spotlight"
    expect(read(JSON.stringify({ spotlight: { enabled: true, url, tools: ["eval"] } }))).toEqual({
      ...DEFAULT_SETTINGS,
      enabled: true,
      url,
      tools: ["eval"],
    })
  })

  for (const [name, text] of [
    ["broken JSON", '{ "spotlight": '],
    ["a misspelled key", '{ "spotlight": { "enabled": true, "ulr": "http://127.0.0.1:1" } }'],
    ["an inherited key", '{ "spotlight": { "toString": 1 } }'],
    ["a url that is not http", '{ "spotlight": { "enabled": true, "url": "file:///tmp/x" } }'],
    ["an unknown thinking level", '{ "spotlight": { "thinking": "huge" } }'],
    ["a timeout out of range", '{ "spotlight": { "timeoutMs": 5 } }'],
  ] as const) {
    test(`#given ${name} #when read #then it is refused instead of guessed`, () => {
      expect(() => read(text)).toThrow()
    })
  }
})
