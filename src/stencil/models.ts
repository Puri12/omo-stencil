import type { ProviderModelConfig } from "@code-yeongyu/senpi"
import type { Api, Model, RefreshModelsContext } from "@earendil-works/pi-ai"
import { STENCIL_API_KEY_ENV, stencilCloudOrigin } from "./endpoints"

type ChatModelConfig = Extract<ProviderModelConfig, { reasoning: boolean }>

const DISCOVERY_TIMEOUT_MS = 10_000
const FRESH_MS = 60 * 60_000
const DEFAULT_CONTEXT_WINDOW = 128_000
const DEFAULT_MAX_TOKENS = 32_000

/** The vendor's own row for a model id, when the engine's catalog has one. */
export type VendorLookup = (vendor: string, id: string) => Model<Api> | undefined

interface RosterRow {
  readonly id: string
  readonly name?: string
  readonly contextWindow?: number
  readonly capabilities: readonly string[]
  readonly cost?: ChatModelConfig["cost"]
}

const SEED_CAPABILITIES = ["streaming", "reasoning", "tools", "vision"]
const seed = (
  id: string,
  name: string,
  contextWindow: number,
  [input, output, cacheRead, cacheWrite]: readonly [number, number, number, number],
): RosterRow => ({
  id,
  name,
  contextWindow,
  capabilities: SEED_CAPABILITIES,
  cost: { input, output, cacheRead, cacheWrite },
})

/** Selectable before the first roster fetch; the live roster replaces all of them. */
const SEED_ROWS: readonly RosterRow[] = [
  seed("deepseek/deepseek-v4.1-flash", "DeepSeek V4.1 Flash", 1_048_576, [0.15, 0.6, 0.003, 0]),
  seed("anthropic/claude-opus-5-6", "Claude Opus 5.6", 1_000_000, [4, 20, 0.2, 5]),
  seed("anthropic/claude-sonnet-5-6", "Claude Sonnet 5.6", 1_000_000, [2, 10, 0.1, 2.5]),
  seed("anthropic/claude-haiku-5-5", "Claude Haiku 5.5", 1_000_000, [0.1, 0.5, 0.01, 0.125]),
  seed("openai/gpt-6.3-astra", "GPT-6.3 Astra", 1_050_000, [8, 40, 0.4, 10]),
  seed("openai/gpt-6.2-sol", "GPT-6.2 Sol", 1_050_000, [2, 10, 0.1, 2.5]),
  seed("openai/gpt-6.1-terra", "GPT-6.1 Terra", 1_050_000, [1, 5, 0.05, 1.25]),
  seed("openai/gpt-6-luna", "GPT-6 Luna", 1_050_000, [0.1, 0.5, 0.01, 0.125]),
  seed("google/gemini-4-carbon", "Gemini 4 Carbon", 1_048_576, [4, 20, 0.2, 5]),
]

export function stencilSeedModels(lookup: VendorLookup, origin = stencilCloudOrigin()): ChatModelConfig[] {
  return SEED_ROWS.map((row) => toModel(row, origin, lookup))
}

export interface RefreshOptions {
  readonly origin?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  /** The roster a sign-in just fetched: a shared host refreshes after it without the network. */
  readonly signedIn?: readonly ChatModelConfig[]
}

/**
 * The account's roster, asked at most hourly. Without a credential or the network the last roster stands, else the seed.
 * A failed request throws, so the engine reports it and keeps the models it has.
 */
export async function refreshStencilModels(
  context: RefreshModelsContext,
  lookup: VendorLookup,
  { origin = stencilCloudOrigin(), env = process.env, signedIn }: RefreshOptions = {},
): Promise<ChatModelConfig[]> {
  const stored = (context.stored?.models ?? []).filter(
    (model): model is Model<Api> => "reasoning" in model && model.baseUrl.startsWith(origin),
  )
  const standing = stored.length > 0 ? stored : stencilSeedModels(lookup, origin)
  const token = tokenOf(context.credential) ?? env[STENCIL_API_KEY_ENV]?.trim()
  const fresh = stored.length > 0 && Date.now() - (context.stored?.checkedAt ?? 0) < FRESH_MS
  const ask = signedIn === undefined && context.allowNetwork && token && (!fresh || context.force)
  const models = signedIn ?? (ask ? await fetchStencilRoster(token, lookup, context.signal, origin) : [])
  if (models.length === 0) return standing
  await context.publish({
    persist: {
      models: models.map((model) => ({ ...model, provider: "stencil" }) as Model<Api>),
      checkedAt: Date.now(),
    },
  })
  return [...models]
}

export async function fetchStencilRoster(
  token: string,
  lookup: VendorLookup,
  signal: AbortSignal | undefined,
  origin = stencilCloudOrigin(),
): Promise<ChatModelConfig[]> {
  const timeout = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)
  const response = await fetch(`${origin}/v1/models`, {
    headers: { accept: "application/json", authorization: `Bearer ${token}` },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!response.ok) throw new Error(`Stencil model list failed (HTTP ${response.status})`)
  const body: unknown = await response.json()
  const rows = isRecord(body) && Array.isArray(body["data"]) ? body["data"] : undefined
  if (rows === undefined) throw new Error("Stencil model list has no data")
  return rows.flatMap((entry) => {
    const row = rosterRow(entry)
    return row ? [toModel(row, origin, lookup)] : []
  })
}

/** A roster entry omo can chat with; rows that do not stream (the Spotlight ranker) or are unavailable are left out. */
function rosterRow(entry: unknown): RosterRow | undefined {
  if (!isRecord(entry) || typeof entry["id"] !== "string" || entry["available"] === false) return undefined
  const capabilities = Array.isArray(entry["capabilities"])
    ? entry["capabilities"].filter((name): name is string => typeof name === "string")
    : []
  if (!capabilities.includes("streaming")) return undefined
  const name = typeof entry["name"] === "string" ? entry["name"].trim() : ""
  const contextWindow = entry["contextWindow"]
  const cost = entry["poolTier"] === "free" ? undefined : listPrice(entry["listPrice"])
  return {
    id: entry["id"],
    capabilities,
    ...(name && { name }),
    ...(typeof contextWindow === "number" && contextWindow > 0 && { contextWindow }),
    ...(cost && { cost }),
  }
}

/** Each vendor is served best on its own wire, and OpenAI's reasoning models refuse tools on chat completions. */
function toModel(row: RosterRow, origin: string, lookup: VendorLookup): ChatModelConfig {
  const [vendor = "", ...rest] = row.id.split("/")
  const api =
    vendor === "anthropic" ? "anthropic-messages" : vendor === "openai" ? "openai-responses" : "openai-completions"
  const vendorRow = lookup(vendor, rest.join("/"))
  // Thinking levels and wire quirks hold only on the vendor's own wire.
  const sameWire = vendorRow?.api === api ? vendorRow : undefined
  const contextWindow = row.contextWindow ?? vendorRow?.contextWindow ?? DEFAULT_CONTEXT_WINDOW
  return {
    id: row.id,
    name: row.name ?? row.id,
    api,
    baseUrl: api === "anthropic-messages" ? origin : `${origin}/v1`,
    reasoning: row.capabilities.includes("reasoning"),
    input: row.capabilities.includes("vision") ? ["text", "image"] : ["text"],
    cost: row.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: Math.min(vendorRow?.maxTokens ?? DEFAULT_MAX_TOKENS, contextWindow),
    ...(sameWire?.thinkingLevelMap && { thinkingLevelMap: sameWire.thinkingLevelMap }),
    ...(sameWire?.compat && { compat: sameWire.compat }),
  }
}

function listPrice(price: unknown): ChatModelConfig["cost"] | undefined {
  if (!isRecord(price)) return undefined
  const { input, output, cacheRead, cacheWrite } = price
  return isPrice(input) && isPrice(output) && isPrice(cacheRead) && isPrice(cacheWrite)
    ? { input, output, cacheRead, cacheWrite }
    : undefined
}

function isPrice(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

function tokenOf(credential: RefreshModelsContext["credential"]): string | undefined {
  if (credential?.type === "oauth") return credential.access
  return credential?.type === "api_key" ? credential.key?.trim() : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
