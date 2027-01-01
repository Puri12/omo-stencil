// Imported only in a session that turned Spotlight on.
import { randomBytes } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { SpotlightClient, type SpotlightClientOptions } from "./client"
import { buildCallContext, callCommand, callSource, type ContextMessage } from "./context"
import { shapeResult } from "./shape/shape"
import { newShapeState, syncSeen } from "./shape/state"
import type { ShapeInput, ShapeSink } from "./types"

/** A saved original's file name: a call that names one pages hidden lines back in. */
const SAVED_ORIGINAL = /\bspotlight-[0-9a-f]{12}\.txt\b/

export interface ToolCallResult {
  readonly tool: string
  readonly toolCallId: string
  readonly input: Readonly<Record<string, unknown>>
  readonly text: string
  /** The user's request the call works on. */
  readonly task: string
}

export interface SpotlightShaper {
  /** Shapes one result for the agent; undefined when it stays as it is. */
  shape(
    call: ToolCallResult,
    messages: readonly ContextMessage[],
    signal?: AbortSignal,
  ): Promise<{ readonly text: string; readonly steps: readonly string[] } | undefined>
  probeAccess(): Promise<void>
}

export interface SpotlightShaperOptions extends SpotlightClientOptions {
  readonly cwd: string
  /** Where originals are saved for the read tool. */
  readonly originalsDir: string
}

export function createSpotlightShaper(options: SpotlightShaperOptions): SpotlightShaper {
  const client = new SpotlightClient(options)
  const sink = originalStore(options.originalsDir)
  const state = newShapeState()
  let synced: readonly ContextMessage[] | undefined
  let syncedLength = 0
  return {
    probeAccess: () => client.probeAccess(),
    async shape({ tool, toolCallId, input, text, task }, messages, signal) {
      if (messages !== synced || messages.length !== syncedLength) syncSeen(state, messages)
      synced = messages
      syncedLength = messages.length
      const source = callSource(tool, input)
      const intent = input["summary"] ?? input["description"]
      const ctx = buildCallContext(messages, toolCallId, source, typeof intent === "string" ? intent : "", task)
      const command = callCommand(tool, input)
      const shaped = await shapeResult(
        {
          tool,
          toolCallId,
          text,
          cwd: options.cwd,
          pageBack: SAVED_ORIGINAL.test(source),
          ...(command !== undefined && { command }),
          ...(tool === "read" && (await readInput(input, text, options.cwd))),
        },
        ctx,
        client,
        state,
        sink,
        signal,
      )
      return shaped.text === text ? undefined : shaped
    },
  }
}

/** Places a `read` result's lines in its file, so a cut can name the file's own line numbers. */
async function readInput(
  input: Readonly<Record<string, unknown>>,
  text: string,
  cwd: string,
): Promise<Pick<ShapeInput, "path" | "bounded" | "read">> {
  const path = input["path"]
  if (typeof path !== "string") return {}
  const bounded = typeof input["limit"] === "number"
  const firstLine = typeof input["offset"] === "number" ? Math.max(1, Math.trunc(input["offset"])) : 1
  const absolute = path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(cwd, path)
  const file = await readFile(absolute, "utf8").catch(() => undefined)
  if (file === undefined) return { path, bounded }
  const fileLines = file
    .replace(/\r\n/g, "\n")
    .split("\n")
    .slice(firstLine - 1)
  const shown = text.split("\n")
  let count = 0
  while (count < shown.length && count < fileLines.length && shown[count] === fileLines[count]) count++
  if (count === 0) return { path, bounded }
  // The rest is the engine's own notice, or instructions other hooks added: shaping leaves it alone.
  const lines = shown.slice(0, count)
  return {
    path,
    bounded,
    read: { path: absolute, lines, shown: lines, firstLine, selected: bounded || firstLine > 1 },
  }
}

/** Saves originals readable by this user only. */
function originalStore(directory: string): ShapeSink {
  const sink: ShapeSink = {
    reserve: () => join(directory, `spotlight-${randomBytes(6).toString("hex")}.txt`),
    async write(path, text) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await writeFile(path, text, { mode: 0o600, flag: "wx" })
    },
    async save(text) {
      const path = sink.reserve()
      await sink.write(path, text)
      return path
    },
  }
  return sink
}
