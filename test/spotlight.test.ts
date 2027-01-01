import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { zstdDecompressSync } from "node:zlib"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { ExtensionAPI } from "@code-yeongyu/senpi"

import { DEFAULT_SETTINGS, type SpotlightSettings } from "../src/settings"
import { resetSpotlightAccess } from "../src/spotlight/client"
import type { ContextMessage } from "../src/spotlight/context"
import { registerSpotlight } from "../src/spotlight/index"
import * as runtime from "../src/spotlight/runtime"

interface RankRequest {
  readonly model: string
  readonly source: string
  readonly state: { readonly task: string; readonly intent: string }
  readonly items: readonly string[]
  readonly questions: { readonly line: { readonly probe: string } }
}

let directory: string
const servers: { stop(force?: boolean): unknown }[] = []
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "omo-spotlight-test-"))
  resetSpotlightAccess()
})
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true)
  rmSync(directory, { recursive: true, force: true })
})

const NEEDLE = "payment worker lost its lease on shard seven"
const LINES = Array.from({ length: 400 }, (_, i) =>
  i === 211
    ? NEEDLE
    : `${["alpha", "bravo", "carol", "delta", "eagle"][i % 5]} ${"qwertyuiop".slice(i % 7)} event ${i * 7919}`,
)
const OUTPUT = LINES.join("\n")

function rankServer(reply?: (request: Request) => Response | undefined) {
  const ranks: RankRequest[] = []
  const probes: Headers[] = []
  const headers: Headers[] = []
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const isProbe = request.method === "GET"
      ;(isProbe ? probes : headers).push(request.headers)
      const bytes = new Uint8Array(await request.arrayBuffer())
      if (!isProbe) {
        const json = request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes
        ranks.push(JSON.parse(Buffer.from(json).toString("utf8")))
      }
      const answer = reply?.(request)
      if (answer) return answer
      if (isProbe) return new Response(null, { status: 204 })
      const scores = ranks.at(-1)?.items.map((item) => (item.includes(NEEDLE) ? 1 : 0.01))
      return Response.json({ answers: { line: { scores } }, usage: { input_tokens: 1 } })
    },
  })
  servers.push(server)
  return { url: `http://127.0.0.1:${server.port}/v1/spotlight`, ranks, probes, headers }
}

function shaperFor(url: string, options: { token?: () => Promise<string | undefined> } = {}) {
  const notices: string[] = []
  const shaper = runtime.createSpotlightShaper({
    url,
    model: "whiskers-latest",
    thinking: "med",
    timeoutMs: 5_000,
    cwd: directory,
    originalsDir: join(directory, "session-artifacts"),
    clientName: "omo/test",
    notify: (message) => notices.push(message),
    ...options,
  })
  return { shaper, notices }
}

const call = (overrides: Partial<runtime.ToolCallResult> = {}): runtime.ToolCallResult => ({
  tool: "eval",
  toolCallId: "call-1",
  input: { code: "await tool.bash({ command: 'journalctl' })", summary: "find why the worker stopped" },
  text: OUTPUT,
  task: "Why did the payment worker stop?",
  ...overrides,
})
const MESSAGES: readonly ContextMessage[] = [
  { role: "user", content: "<environment_context>notes</environment_context>" },
]
const savedOriginals = () => readdirSync(join(directory, "session-artifacts"))

describe("shaping a tool result", () => {
  test("#given a long output #when Spotlight ranks it #then the best line stays and the saved original gives back every line", async () => {
    const server = rankServer()
    const { shaper } = shaperFor(server.url)

    const shaped = await shaper.shape(call(), MESSAGES)

    expect(shaped?.text).toContain(NEEDLE)
    expect(shaped?.text.length).toBeLessThan(OUTPUT.length / 2)
    const [name = ""] = savedOriginals()
    const original = join(directory, "session-artifacts", name)
    expect(shaped?.text).toContain(original)
    expect(readFileSync(original, "utf8")).toBe(OUTPUT)
    if (process.platform !== "win32") expect(statSync(original).mode & 0o777).toBe(0o600)
    const [request] = server.ranks
    expect(request?.state).toMatchObject({
      task: "Why did the payment worker stop?",
      intent: "find why the worker stopped",
    })
    expect(request?.items).toEqual(LINES)
    expect(request?.questions.line.probe).toContain("{intent}")
  })

  test("#given a gap marker #when its range is read from the saved original #then it names the hidden lines", async () => {
    const { shaper } = shaperFor(rankServer().url)
    const shaped = await shaper.shape(call(), MESSAGES)
    const lines = shaped?.text.split("\n") ?? []
    const at = lines.findIndex((line) => line.startsWith("… ["))
    const [, from = "", to = ""] = /\[(\d+)-(\d+)\]/.exec(lines[at] ?? "") ?? []
    expect(lines[at - 1]).toBe(LINES[Number(from) - 2])
    expect(lines[at + 1]).toBe(LINES[Number(to)])
  })

  test("#given a call that reads a saved original back #when shaped #then it stays whole and nothing is sent", async () => {
    const server = rankServer()
    const { shaper } = shaperFor(server.url)
    await shaper.shape(call(), MESSAGES)
    const original = join(directory, "session-artifacts", savedOriginals()[0] ?? "")

    const again = await shaper.shape(call({ tool: "read", toolCallId: "call-2", input: { path: original } }), MESSAGES)

    expect(again).toBeUndefined()
    expect(server.ranks).toHaveLength(1)
  })

  test("#given a long file #when read whole #then hidden lines are named by the file's own numbers and no copy is saved", async () => {
    const file = join(directory, "events.txt")
    writeFileSync(file, OUTPUT)
    const { shaper } = shaperFor(rankServer().url)

    const shaped = await shaper.shape(
      call({ tool: "read", input: { path: "events.txt", offset: 101 }, text: LINES.slice(100).join("\n") }),
      MESSAGES,
    )

    const lines = shaped?.text.split("\n") ?? []
    const at = lines.findIndex((line) => line.startsWith("… ["))
    const [, from = ""] = /\[(\d+)-/.exec(lines[at] ?? "") ?? []
    expect(Number(from)).toBeGreaterThan(101)
    expect(lines[at - 1]).toBe(LINES[Number(from) - 2])
    expect(shaped?.text).toContain(file)
    expect(readdirSync(directory)).toEqual(["events.txt"])
  })

  test("#given instructions the agent must follow #when read #then they stay whole", async () => {
    const server = rankServer()
    writeFileSync(join(directory, "AGENTS.md"), OUTPUT)
    const { shaper } = shaperFor(server.url)
    expect(await shaper.shape(call({ tool: "read", input: { path: "AGENTS.md" } }), MESSAGES)).toBeUndefined()
    expect(server.ranks).toEqual([])
  })

  test("#given lines the context already holds #when a later result repeats them #then they collapse", async () => {
    const { shaper } = shaperFor(rankServer().url)
    const repeated = LINES.slice(0, 30).join("\n")
    const messages = [
      ...MESSAGES,
      { role: "toolResult", toolCallId: "call-0", content: [{ type: "text", text: repeated }] },
    ]
    const shaped = await shaper.shape(
      call({ tool: "mcp_log", input: {}, text: `${repeated}\na line nobody has seen before` }),
      messages,
    )
    expect(shaped?.text).toContain("↺ :1-30")
    expect(shaped?.text).toContain("a line nobody has seen before")
  })

  test("#given a service that fails #when shaped #then the output is cut by position and stays recoverable", async () => {
    const { shaper } = shaperFor(rankServer(() => new Response("down", { status: 500 })).url)
    const shaped = await shaper.shape(call(), MESSAGES)
    expect(shaped?.text).toContain(LINES[0] ?? "")
    expect(shaped?.text).toContain(LINES.at(-1) ?? "")
    expect(readFileSync(join(directory, "session-artifacts", savedOriginals()[0] ?? ""), "utf8")).toBe(OUTPUT)
  })
})

describe("who may use Spotlight", () => {
  const token = async () => "sk-omp-test"
  const different = (n: number) => call({ toolCallId: `call-${n}`, text: OUTPUT.replaceAll("event", `event-${n}`) })

  for (const [status, code] of [
    [402, "no_plan"],
    [403, "waitlisted"],
  ] as const) {
    test(`#given a ${status} refusal #when more results come #then it is asked and reported once`, async () => {
      const server = rankServer(() => Response.json({ error: code, message: "Spotlight needs a plan." }, { status }))
      const { shaper, notices } = shaperFor(server.url, { token })
      await shaper.shape(different(1), MESSAGES)
      await shaper.shape(different(2), MESSAGES)
      expect(server.ranks).toHaveLength(1)
      expect(notices).toHaveLength(1)
      expect(notices[0]).toContain("Spotlight needs a plan.")
    })
  }

  test("#given the access check refuses the account #when a result comes #then no output is sent", async () => {
    const server = rankServer(() => Response.json({ error: "forbidden", message: "No access." }, { status: 403 }))
    const { shaper } = shaperFor(server.url, { token })
    await shaper.probeAccess()
    await shaper.shape(call(), MESSAGES)
    expect(server.probes).toHaveLength(1)
    expect(server.ranks).toEqual([])
  })

  test("#given a 429 #when more results come #then requests pause without a notice", async () => {
    const server = rankServer(() => new Response(null, { status: 429, headers: { "retry-after": "120" } }))
    const { shaper, notices } = shaperFor(server.url, { token })
    await shaper.shape(different(1), MESSAGES)
    await shaper.shape(different(2), MESSAGES)
    expect(server.ranks).toHaveLength(1)
    expect(notices).toEqual([])
  })

  test("#given a login that no longer refreshes #when results come #then nothing is sent and the user is told once", async () => {
    const server = rankServer()
    const { shaper, notices } = shaperFor(server.url, { token: () => Promise.reject(new Error("revoked")) })
    await shaper.probeAccess()
    await shaper.shape(different(1), MESSAGES)
    await shaper.shape(different(2), MESSAGES)
    expect(server.ranks).toEqual([])
    expect(notices).toHaveLength(1)
  })

  test("#given a redirect #when ranking #then the output is not sent on", async () => {
    const elsewhere = rankServer()
    const server = rankServer(() => Response.redirect(elsewhere.url, 307))
    const { shaper } = shaperFor(server.url, { token })
    await shaper.shape(call(), MESSAGES)
    expect(elsewhere.ranks).toEqual([])
  })
})

describe("Spotlight in a session", () => {
  const sessionWith = (file?: string) => {
    const notices: string[] = []
    return {
      notices,
      cwd: directory,
      ui: { notify: (message: string) => notices.push(message) },
      modelRegistry: { getApiKeyForProvider: async () => "sk-omp-secret" },
      sessionManager: { getSessionFile: () => file, getSessionId: () => "session-1" },
    }
  }
  const payload = (overrides: Record<string, unknown> = {}) => ({
    type: "tool_result",
    toolName: "eval",
    toolCallId: "call-1",
    input: call().input,
    content: [
      { type: "text", text: OUTPUT },
      { type: "image", data: "AA==", mimeType: "image/png" },
    ],
    isError: false,
    ...overrides,
  })

  async function start(
    readSettings: () => SpotlightSettings,
    session = sessionWith(join(directory, "session.jsonl")),
  ) {
    let loads = 0
    const handlers = new Map<string, (event: unknown, session: unknown) => unknown>()
    const omo = {
      hostVersion: "test",
      getActiveTools: () => ["read", "eval"],
      on: (event: string, handler: (event: unknown, session: unknown) => unknown) => handlers.set(event, handler),
    }
    registerSpotlight(omo as unknown as ExtensionAPI, {
      readSettings,
      loadRuntime: async () => {
        loads++
        return runtime
      },
    })
    const emit = async (event: string, payload: unknown = {}) => handlers.get(event)?.(payload, session)
    await emit("session_start")
    await emit("before_agent_start", { prompt: "Why did the payment worker stop?" })
    return {
      shape: (overrides?: Record<string, unknown>) => emit("tool_result", payload(overrides)),
      run: () => emit("agent_start"),
      shutdown: () => emit("session_shutdown"),
      notices: session.notices,
      loads: () => loads,
    }
  }
  const on = (overrides: Partial<SpotlightSettings>) => () => ({ ...DEFAULT_SETTINGS, enabled: true, ...overrides })

  test("#given the default settings #when a long result comes #then nothing loads and it stays whole", async () => {
    const { shape, loads } = await start(() => DEFAULT_SETTINGS)
    expect(await shape()).toBeUndefined()
    expect(loads()).toBe(0)
  })

  test("#given a custom endpoint #when a result is shaped #then images stay and the Stencil credential is not sent", async () => {
    const server = rankServer()
    const { shape } = await start(on({ url: server.url }))
    const result = await shape()
    expect(server.ranks[0]?.state.task).toBe("Why did the payment worker stop?")
    expect(result).toMatchObject({ content: [{ type: "text" }, { type: "image" }] })
    expect(savedOriginals()).toHaveLength(1)
    expect(server.headers[0]?.get("authorization")).toBeNull()
  })

  test("#given a session without a file #when it ends #then its saved originals are gone", async () => {
    const { shape, shutdown } = await start(on({ url: rankServer().url }), sessionWith())
    const text = JSON.stringify(await shape())
    const [original = ""] = /[^ "]*spotlight-[0-9a-f]{12}\.txt/.exec(text) ?? []
    expect(readFileSync(original, "utf8")).toBe(OUTPUT)
    await shutdown()
    expect(existsSync(original)).toBe(false)
  })

  test("#given calls made by an eval cell, errors and unlisted tools #when they return #then they stay whole", async () => {
    const server = rankServer()
    const { shape } = await start(on({ url: server.url, tools: ["eval", "bash"] }))
    expect(await shape({ toolName: "bash", toolCallId: "call-1/1", parentToolCallId: "call-1" })).toBeUndefined()
    expect(await shape({ toolName: "bash", toolCallId: "codemode-1" })).toBeUndefined()
    expect(await shape({ isError: true })).toBeUndefined()
    expect(await shape({ toolName: "grep" })).toBeUndefined()
    expect(server.ranks).toEqual([])
  })

  test("#given settings that stop being readable #when the next run starts #then nothing more is sent and the user is told once", async () => {
    const server = rankServer()
    let broken = false
    const { shape, run, notices } = await start(() => {
      if (broken) throw new Error("bad file")
      return on({ url: server.url })()
    })
    await shape()
    expect(server.ranks).toHaveLength(1)
    broken = true
    await run()
    await run()
    expect(await shape({ toolCallId: "call-2" })).toBeUndefined()
    expect(server.ranks).toHaveLength(1)
    expect(notices).toHaveLength(1)
  })
})
