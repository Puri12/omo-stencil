// Runs the installed omo with this plugin in a throwaway home, against a fake Stencil on 127.0.0.1.
//   bun test/live.ts [plugin source]     OMO_BIN picks the omo to run; the source defaults to this checkout.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { Readable } from "node:stream"
import { zstdDecompressSync } from "node:zlib"

const OMO = process.env["OMO_BIN"] ?? Bun.which("omo")
assert.ok(OMO, "omo is not installed")
const PLUGIN = process.argv[2] ?? resolve(import.meta.dir, "..")
const MODEL = "deepseek/live-roster-only"
const NEEDLE = "payment worker lost its lease on shard seven"
const LINES = Array.from({ length: 400 }, (_, i) =>
  i === 211
    ? NEEDLE
    : `${["alpha", "bravo", "carol", "delta", "eagle"][i % 5]} ${"qwertyuiop".slice(i % 7)} event ${i * 7919}`,
)
const QUESTION = "Why did the payment worker stop?"

type Json = Record<string, any>
type Step = { name: string; arguments: Json } | { text: string }

const EVAL: Step = {
  name: "eval",
  arguments: {
    language: "js",
    summary: "find why the payment worker stopped",
    code: 'const r = await tool.bash({ command: "cat events.txt" }); print(r.text); print("nested length " + r.text.trimEnd().length)',
  },
}

function toolText(body: Json): string {
  const content = body["messages"].findLast((entry: Json) => entry["role"] === "tool")?.content
  return typeof content === "string" ? content : (content ?? []).map((block: Json) => block["text"] ?? "").join("\n")
}

function completion(step: Step): Response {
  const delta =
    "text" in step
      ? { role: "assistant", content: step.text }
      : {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: `call-${crypto.randomUUID()}`,
              type: "function",
              function: { name: step.name, arguments: JSON.stringify(step.arguments) },
            },
          ],
        }
  const chunk = (choice: Json) =>
    `data: ${JSON.stringify({ id: "qa", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, ...choice }] })}\n\n`
  const body =
    chunk({ delta, finish_reason: null }) +
    chunk({ delta: {}, finish_reason: "text" in step ? "stop" : "tool_calls" }) +
    "data: [DONE]\n\n"
  return new Response(body, { headers: { "content-type": "text/event-stream" } })
}

function fakeStencil(next: (body: Json, turn: number) => Step) {
  const seen = { grants: [] as string[], chats: [] as Json[], chatBearers: new Set<string>(), ranks: [] as Json[], rankBearers: [] as string[], probes: 0 }
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname } = new URL(request.url)
      const bearer = request.headers.get("authorization") ?? ""
      if (pathname === "/oauth/token") {
        const grant = new URLSearchParams(await request.text()).get("grant_type") ?? ""
        seen.grants.push(grant)
        // The first token lapses inside the refresh margin, so its first use must refresh it.
        const first = grant === "authorization_code"
        return Response.json({ access_token: first ? "qa-1" : "qa-2", refresh_token: "qa-refresh", expires_in: first ? 60 : 3600 })
      }
      if (pathname === "/oauth/userinfo") return Response.json({ sub: "qa", email: "qa@example.test" })
      if (pathname === "/v1/models")
        return Response.json({ data: [{ id: MODEL, name: "Live roster only", contextWindow: 200_000, capabilities: ["streaming", "tools"] }] })
      if (pathname === "/v1/chat/completions") {
        const body = (await request.json()) as Json
        // Titles and other side requests carry no tools and must not use up a turn of the script.
        if (!body["tools"]?.length) return completion({ text: "QA" })
        seen.chats.push(body)
        seen.chatBearers.add(bearer)
        return completion(next(body, seen.chats.length - 1))
      }
      if (pathname === "/v1/spotlight") {
        if (request.method === "GET") {
          seen.probes++
          return new Response(null, { status: 204 })
        }
        const bytes = new Uint8Array(await request.arrayBuffer())
        const json = request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes
        const rank = JSON.parse(Buffer.from(json).toString("utf8"))
        seen.ranks.push(rank)
        seen.rankBearers.push(bearer)
        return Response.json({ answers: { line: { scores: rank.items.map((item: string) => (item.includes(NEEDLE) ? 1 : 0.01)) } } })
      }
      return new Response(null, { status: 404 })
    },
  })
  return { seen, url: `http://127.0.0.1:${server.port}`, close: () => server.stop(true) }
}

interface Session {
  readonly agentDir: string
  request(payload: Json): Promise<Json>
  event(match: (event: Json) => boolean, label: string): Promise<Json>
  ask(text: string): Promise<void>
}

async function withOmo<T>(
  next: (body: Json, turn: number) => Step,
  options: { settings?: Json; env?: Record<string, string> },
  run: (session: Session, stencil: ReturnType<typeof fakeStencil>) => Promise<T>,
): Promise<T> {
  const stencil = fakeStencil(next)
  const home = mkdtempSync(join(tmpdir(), "omo-stencil-live-"))
  const agentDir = join(home, "agent")
  const cwd = join(home, "work")
  for (const directory of [agentDir, cwd, join(home, ".omo")]) mkdirSync(directory, { recursive: true })
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [PLUGIN], sessionTitle: { enabled: false } }))
  writeFileSync(join(home, ".omo", "omo.json"), JSON.stringify({ memory: { enabled: false }, device_service: { enabled: false } }))
  if (options.settings) writeFileSync(join(agentDir, "stencil.json"), JSON.stringify(options.settings))
  writeFileSync(join(cwd, "events.txt"), `${LINES.join("\n")}\n`)
  const child = Bun.spawn([OMO as string, "--mode", "rpc"], {
    cwd,
    // Nothing of the caller's session, accounts or telemetry reaches the child.
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: home,
      TMPDIR: home,
      OMO_CODING_AGENT_DIR: agentDir,
      SENPI_CODING_AGENT_DIR: agentDir,
      PI_CODING_AGENT_DIR: agentDir,
      OMO_SEND_ANONYMOUS_TELEMETRY: "0",
      DO_NOT_TRACK: "1",
      STENCIL_CLOUD_URL: stencil.url,
      STENCIL_AUTH_URL: stencil.url,
      ...options.env,
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  const stderr = new Response(child.stderr).text()
  const waiting = new Set<(event: Json) => void>()
  createInterface({ input: Readable.fromWeb(child.stdout as any) }).on("line", (line) => {
    if (!line.startsWith("{")) return
    const event = JSON.parse(line) as Json
    for (const listener of waiting) listener(event)
  })
  const event: Session["event"] = (match, label) =>
    new Promise((done, fail) => {
      const timer = setTimeout(() => finish(() => fail(new Error(`waited 45 s for ${label}`))), 45_000)
      const listener = (candidate: Json) => match(candidate) && finish(() => done(candidate))
      const finish = (settle: () => void) => {
        clearTimeout(timer)
        waiting.delete(listener)
        settle()
      }
      waiting.add(listener)
    })
  let sequence = 0
  const request: Session["request"] = async (payload) => {
    const id = `qa-${++sequence}`
    const answer = event((candidate) => candidate["type"] === "response" && candidate["id"] === id, payload["type"])
    child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`)
    child.stdin.flush()
    const response = await answer
    assert.equal(response["success"], true, `${payload["type"]}: ${JSON.stringify(response["error"])}`)
    return response["data"] ?? {}
  }
  const ask: Session["ask"] = async (message) => {
    const deadline = Date.now() + 20_000
    while (!(await request({ type: "get_available_models" }))["models"].some((m: Json) => m["provider"] === "stencil" && m["id"] === MODEL)) {
      assert.ok(Date.now() < deadline, "the account's own model never became selectable")
      await Bun.sleep(100)
    }
    await request({ type: "set_model", provider: "stencil", modelId: MODEL })
    const settled = event((candidate) => candidate["type"] === "agent_settled" || candidate["type"] === "agent_end", "the answer")
    await request({ type: "prompt", message })
    await settled
  }
  try {
    return await run({ agentDir, request, event, ask }, stencil)
  } catch (error) {
    child.kill()
    console.error((await stderr).slice(-3_000))
    throw error
  } finally {
    child.kill()
    await child.exited
    stencil.close()
    rmSync(home, { recursive: true, force: true })
  }
}

let original = ""
let hidden = { from: 0, to: 0 }

const [signedIn, byKey] = await Promise.all([
  withOmo(
    (body, turn) => {
      if (turn === 0) return EVAL
      if (turn > 1) return { text: "The worker lost its lease." }
      const shaped = toolText(body)
      original = /\S*spotlight-[0-9a-f]{12}\.txt/.exec(shaped)?.[0] ?? ""
      const [, from, to] = /… \[(\d+)-(\d+)\]/.exec(shaped) ?? []
      hidden = { from: Number(from), to: Math.min(Number(to), Number(from) + 19) }
      return { name: "read", arguments: { path: original, offset: hidden.from, limit: hidden.to - hidden.from + 1 } }
    },
    { settings: { spotlight: { enabled: true } } },
    async ({ agentDir, request, event, ask }, { seen, url }) => {
      const opened = event((e) => e["type"] === "auth_login_url" && e["provider"] === "stencil", "the sign-in page")
      const ended = event((e) => e["type"] === "auth_login_end" && e["provider"] === "stencil", "the sign-in")
      await request({ type: "login_start", provider: "stencil" })
      const authorize = new URL((await opened)["url"])
      assert.equal(authorize.origin, url)
      const redirect = new URL(authorize.searchParams.get("redirect_uri") ?? "")
      redirect.search = new URLSearchParams({ code: "qa", state: authorize.searchParams.get("state") ?? "" }).toString()
      assert.equal((await fetch(redirect)).status, 200)
      assert.equal((await ended)["success"], true)
      assert.equal(JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")).stencil.type, "oauth")

      await ask(QUESTION)
      assert.deepEqual([...new Set(seen.grants)], ["authorization_code", "refresh_token"])
      assert.deepEqual([...seen.chatBearers], ["Bearer qa-2"])
      const shaped = toolText(seen.chats[1] as Json)
      assert.ok(shaped.includes(NEEDLE), "the ranked line is shown")
      assert.ok(shaped.includes(`nested length ${LINES.join("\n").length}`), "the cell's own call returned whole")
      assert.ok(shaped.length < LINES.join("\n").length / 2, `still ${shaped.length} characters`)
      const readBack = toolText(seen.chats[2] as Json)
      for (const line of LINES.slice(hidden.from - 1, hidden.to)) assert.ok(readBack.includes(line), line)
      assert.equal(seen.ranks.length, 1)
      assert.deepEqual(seen.rankBearers, ["Bearer qa-2"])
      assert.equal(seen.ranks[0]?.["state"].task, QUESTION)
      return { from: LINES.join("\n").length, to: shaped.length, readBack: hidden }
    },
  ),
  withOmo(
    (_body, turn) => (turn === 0 ? EVAL : { text: "Done." }),
    { env: { STENCIL_API_KEY: "sk-omp-qa" } },
    async ({ ask }, { seen }) => {
      await ask(QUESTION)
      assert.deepEqual([...seen.chatBearers], ["Bearer sk-omp-qa"])
      const whole = toolText(seen.chats[1] as Json)
      for (const line of LINES) assert.ok(whole.includes(line), line)
      assert.equal(seen.ranks.length + seen.probes, 0, "Spotlight is off by default")
      return { spotlightRequests: 0 }
    },
  ),
])
console.log(JSON.stringify({ verdict: "PASS", omo: OMO, plugin: PLUGIN, signedIn, byKey }, null, 2))
