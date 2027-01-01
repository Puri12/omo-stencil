import { randomBytes } from "node:crypto"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ExtensionAPI, ExtensionContext, ToolResultEvent } from "@code-yeongyu/senpi"
import { DEFAULT_SETTINGS, readSpotlightSettings, type SpotlightSettings, settingsPath } from "../settings"
import { STENCIL_PROVIDER, stencilCloudOrigin, stencilSpotlightUrl } from "../stencil/endpoints"
import type { ContextMessage } from "./context"
import type { SpotlightShaper } from "./runtime"

type Runtime = Pick<typeof import("./runtime"), "createSpotlightShaper">

export interface SpotlightOptions {
  readonly readSettings?: () => SpotlightSettings
  readonly loadRuntime?: () => Promise<Runtime>
}

/** Ids of calls an eval cell makes on engines that do not report the parent call. */
const CELL_CALL_PREFIX = "codemode-"

/**
 * Shortens long tool results to the lines Spotlight ranks highest for the call, keeping the original for the read tool.
 * Off until `spotlight.enabled` is set, because it sends tool output to the ranking service.
 */
export function registerSpotlight(omo: ExtensionAPI, options: SpotlightOptions = {}): void {
  const readSettings = options.readSettings ?? readSpotlightSettings
  const loadRuntime = options.loadRuntime ?? (() => import("./runtime"))
  let settings = DEFAULT_SETTINGS
  let active: { readonly key: string; readonly shaper: Promise<SpotlightShaper | undefined> } | undefined
  let messages: ContextMessage[] = []
  let task = ""
  const warned = new Set<string>()
  // A session without a file has no artifacts folder; its originals go with it at shutdown.
  const unsavedOriginals = join(tmpdir(), `omo-spotlight-${randomBytes(8).toString("hex")}`)

  const warnOnce = (session: ExtensionContext, message: string): void => {
    if (warned.has(message)) return
    warned.add(message)
    session.ui.notify(message, "warning")
  }

  const currentSettings = (session: ExtensionContext): SpotlightSettings => {
    try {
      return readSettings()
    } catch (error) {
      warnOnce(session, `Spotlight is off: ${settingsPath()} cannot be used (${describe(error)})`)
      return DEFAULT_SETTINGS
    }
  }

  const start = (session: ExtensionContext): void => {
    settings = currentSettings(session)
    if (!settings.enabled) {
      active = undefined
      messages = []
      return
    }
    const sessionFile = session.sessionManager.getSessionFile()
    const originalsDir =
      sessionFile === undefined ? unsavedOriginals : `${sessionFile.replace(/\.jsonl$/, "")}-artifacts`
    const key = JSON.stringify([settings, originalsDir])
    if (active?.key === key) return
    const shaper = openShaper(settings, session, originalsDir).catch((error: unknown) => {
      warnOnce(session, `Spotlight could not load, so tool output stays whole: ${describe(error)}`)
      return undefined
    })
    active = { key, shaper }
    void shaper.then((opened) => opened?.probeAccess())
  }

  const openShaper = async (
    current: SpotlightSettings,
    session: ExtensionContext,
    originalsDir: string,
  ): Promise<SpotlightShaper> => {
    const { createSpotlightShaper } = await loadRuntime()
    const url = current.url ?? stencilSpotlightUrl()
    return createSpotlightShaper({
      url,
      model: current.model,
      thinking: current.thinking,
      timeoutMs: current.timeoutMs,
      cwd: session.cwd,
      clientName: `omo/${omo.hostVersion}`,
      sessionId: session.sessionManager.getSessionId(),
      notify: (message) => session.ui.notify(message, "warning"),
      originalsDir,
      // Only Stencil Cloud may see the Stencil credential; a custom endpoint is asked without one.
      ...(url.startsWith(`${stencilCloudOrigin()}/`) && {
        token: () => session.modelRegistry.getApiKeyForProvider(STENCIL_PROVIDER),
      }),
    })
  }

  omo.on("session_start", (_event, session) => {
    messages = []
    task = ""
    active = undefined
    start(session)
  })
  // Not the context's first user message: omo puts its own session notes there.
  omo.on(
    "before_agent_start",
    (event) => {
      if (!("preview" in event && event.preview) && event.prompt.trim()) task = event.prompt
    },
    { previewSafe: true },
  )
  omo.on("session_shutdown", () => rm(unsavedOriginals, { recursive: true, force: true }))
  // A settings change applies from the next run.
  omo.on("agent_start", (_event, session) => start(session))
  omo.on(
    "context",
    (event) => {
      if (settings.enabled) messages = [...event.messages] as ContextMessage[]
    },
    { mutatesMessages: false },
  )
  // The context event precedes the answer that issues the calls, so the answer is added here.
  omo.on("message_end", (event) => {
    if (settings.enabled && event.message.role === "assistant") messages.push(event.message as ContextMessage)
  })
  omo.on("tool_result", async (event, session) => {
    if (!settings.enabled || active === undefined) return undefined
    if (event.isError || !isShaped(settings, event.toolName) || issuedByCode(event)) return undefined
    // A cut names its hidden lines for the read tool, so a session without it would lose them.
    if (!omo.getActiveTools().includes("read")) return undefined
    const text = event.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n")
    if (!text) return undefined
    try {
      const shaper = await active.shaper
      const shaped = await shaper?.shape(
        { tool: event.toolName, toolCallId: event.toolCallId, input: event.input, text, task },
        messages,
        session.signal,
      )
      return shaped && { content: withText(event.content, shaped.text) }
    } catch (error) {
      warnOnce(session, `Spotlight left a ${event.toolName} result whole: ${describe(error)}`)
      return undefined
    }
  })
}

function isShaped(settings: SpotlightSettings, tool: string): boolean {
  return settings.tools.includes("*") || settings.tools.includes(tool)
}

/** A call made by an eval cell returns data to code, which needs all of it; the cell's own output is shaped instead. */
function issuedByCode(event: ToolResultEvent): boolean {
  return event.parentToolCallId !== undefined || event.toolCallId.startsWith(CELL_CALL_PREFIX)
}

function withText(content: ToolResultEvent["content"], text: string): ToolResultEvent["content"] {
  const first = content.findIndex((block) => block.type === "text")
  return content.flatMap<ToolResultEvent["content"][number]>((block, index) =>
    index === first ? [{ type: "text", text }] : block.type === "text" ? [] : [block],
  )
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
