// Adapted from can1357/oh-my-pi at ec57302d13 (MIT), packages/coding-agent/src/spotlight/types.ts. See ./LICENSE.

/** Tools with shaping steps of their own (outlines, test runs, program output); any other result is shaped as plain text. */
const SELF_SHAPED_TOOLS: ReadonlySet<string> = new Set(["read", "bash", "eval"])

export function shapesItself(tool: string): boolean {
  return SELF_SHAPED_TOOLS.has(tool)
}

/** What the agent is doing at one tool call, sent with the output so lines rank by what the call is for. */
export interface CallContext {
  /** The user's request this run answers. */
  task: string
  /** The agent's text before the call. */
  said: string
  /** What the call says it is for; "" when it says nothing. */
  intent: string
  /** Up to three earlier bash commands, oldest first. */
  commands: string[]
  /** The command, code or `read <path>` that produced the output. */
  source: string
}

/** Ranks the items of one output for the current call. Scores compare within one call only. */
export interface Scorer {
  /** One score per item, or null when Spotlight did not answer: callers then use a rule that needs no scores. */
  score(items: readonly string[], ctx: CallContext, signal?: AbortSignal): Promise<number[] | null>
}

/** Keeps the full text a shaped result hides, as files the read tool opens. */
export interface ShapeSink {
  reserve(): string
  write(path: string, text: string): Promise<void>
  save(text: string): Promise<string>
}

/** One tool result to shape. */
export interface ShapeInput {
  tool: string
  text: string
  cwd: string
  /** `bash`: the command; `eval`: the code; any other tool: its name and arguments. */
  command?: string
  /** `read`: the path as the agent wrote it. */
  path?: string
  /** `read` with a limit: a range the agent chose. */
  bounded?: boolean
  /** The call reads back what an earlier cut saved, so it is shown whole. */
  pageBack?: boolean
  /** `read` whose text is the file's own lines. */
  read?: {
    path: string
    lines: string[]
    shown: string[]
    /** 1-based file line of `lines[0]`. */
    firstLine: number
    /** The agent asked for a range of the file. */
    selected: boolean
  }
  toolCallId?: string
}
