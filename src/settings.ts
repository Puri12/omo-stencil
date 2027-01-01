import { readFileSync } from "node:fs"
import { join } from "node:path"
import { getAgentDir } from "@code-yeongyu/senpi"

const THINKING = ["low", "med", "high", "max"]

export interface SpotlightSettings {
  /** Shorten long tool results. Off by default: it sends tool output to the ranking service. */
  readonly enabled: boolean
  /** Ranking endpoint. Unset: Stencil Cloud with the omp pass. Any other endpoint is asked without the credential. */
  readonly url?: string
  readonly model: string
  /** How hard the ranker thinks; higher costs more. */
  readonly thinking: string
  /** Budget of one ranking in milliseconds; past it the output is shortened by position. */
  readonly timeoutMs: number
  /** Tools whose results are shortened, by name; "*" is every tool. */
  readonly tools: readonly string[]
}

export const DEFAULT_SETTINGS: SpotlightSettings = {
  enabled: false,
  model: "whiskers-latest",
  thinking: "med",
  timeoutMs: 5_000,
  tools: ["*"],
}

const VALID: { readonly [Key in keyof Required<SpotlightSettings>]: (value: unknown) => boolean } = {
  enabled: (value) => typeof value === "boolean",
  url: (value) => typeof value === "string" && /^https?:/.test(value) && URL.canParse(value),
  model: isName,
  thinking: (value) => typeof value === "string" && THINKING.includes(value),
  timeoutMs: (value) => Number.isInteger(value) && Number(value) >= 100 && Number(value) <= 60_000,
  tools: (value) => Array.isArray(value) && value.every(isName),
}

/** The user's own file only: a repository must not be able to send its reader's tool output anywhere. */
export function settingsPath(): string {
  return join(getAgentDir(), "stencil.json")
}

/** Throws on a file it cannot fully understand, so that a typo never leaves output going somewhere unintended. */
export function readSpotlightSettings(path = settingsPath()): SpotlightSettings {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return DEFAULT_SETTINGS
    throw error
  }
  const file: unknown = JSON.parse(text)
  if (!isRecord(file)) throw new Error("the file must hold a JSON object")
  const spotlight = file["spotlight"] ?? {}
  if (!isRecord(spotlight)) throw new Error('"spotlight" must be an object')
  for (const [key, value] of Object.entries(spotlight)) {
    if (!Object.hasOwn(VALID, key)) throw new Error(`"spotlight.${key}" is not a setting`)
    if (!VALID[key as keyof SpotlightSettings](value)) throw new Error(`"spotlight.${key}" has an invalid value`)
  }
  return { ...DEFAULT_SETTINGS, ...spotlight }
}

function isName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
