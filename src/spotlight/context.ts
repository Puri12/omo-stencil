// Adapted from can1357/oh-my-pi at ec57302d13 (MIT), packages/coding-agent/src/spotlight/context.ts. See ./LICENSE.
import type { CallContext } from "./types"

/** The part of a context message shaping reads. */
export interface ContextMessage {
  readonly role: string
  readonly toolCallId?: string
  readonly content?:
    | string
    | readonly {
        readonly type: string
        readonly text?: string
        readonly id?: string
        readonly name?: string
        readonly arguments?: Readonly<Record<string, unknown>>
      }[]
}

const FIELD_CHARS = 2_000
const CONTEXT_COMMANDS = 3

/** What the agent is doing at `toolCallId`, read from the messages up to and including the one that issued the call. */
export function buildCallContext(
  messages: readonly ContextMessage[],
  toolCallId: string,
  source: string,
  intent: string,
  task: string,
): CallContext {
  let said = ""
  const commands: string[] = []
  for (const message of messages.toReversed()) {
    if (message.role !== "assistant" || typeof message.content === "string") continue
    const blocks = message.content ?? []
    const at = blocks.findIndex((block) => block.type === "toolCall" && block.id === toolCallId)
    const earlier = at < 0 ? blocks : blocks.slice(0, at)
    if (at >= 0)
      said = earlier
        .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
        .join("")
        .trim()
    for (const block of earlier.toReversed()) {
      const command = block.type === "toolCall" && block.name === "bash" ? block.arguments?.["command"] : undefined
      if (typeof command === "string" && commands.length < CONTEXT_COMMANDS) commands.push(head(command))
    }
    if (commands.length >= CONTEXT_COMMANDS) break
  }
  return {
    task: head(task.trim()),
    said: said.slice(-FIELD_CHARS),
    intent: head(intent.trim()),
    commands: commands.reverse(),
    source: head(source),
  }
}

/** A call as Spotlight's `source`: the command or code itself, else the tool's name and arguments. */
export function callSource(tool: string, input: Readonly<Record<string, unknown>>): string {
  if (tool === "bash" && typeof input["command"] === "string") return input["command"]
  if (tool === "eval" && typeof input["code"] === "string") return input["code"]
  if (tool === "read" && typeof input["path"] === "string") return `read ${input["path"]}`
  return `${tool} ${JSON.stringify(input)}`
}

/** What a call wrote, so the result's echo of it reads as already seen; `read` writes nothing. */
export function callCommand(tool: string, input: Readonly<Record<string, unknown>>): string | undefined {
  if (tool === "read") return undefined
  return (tool === "edit" && editWritten(input)) || callSource(tool, input)
}

function editWritten(input: Readonly<Record<string, unknown>>): string {
  const edits: unknown = input["edits"]
  if (!Array.isArray(edits)) return ""
  return edits
    .flatMap((edit: unknown) => {
      const text: unknown = typeof edit === "object" && edit !== null ? Reflect.get(edit, "newText") : undefined
      return typeof text === "string" ? [text] : []
    })
    .join("\n")
}

export function messageTexts(message: ContextMessage): string[] {
  if (typeof message.content === "string") return [message.content]
  return (message.content ?? []).flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
}

function head(text: string): string {
  return text.slice(0, FIELD_CHARS)
}
