// Ported from can1357/oh-my-pi at ec57302d13 (MIT), packages/coding-agent/src/spotlight/shape/run.ts. See ../LICENSE.
import type { SpotlightReason } from "./reason"
import type { CallContext, Scorer, ShapeInput, ShapeSink } from "../types"
import { alignLines, lineIndex } from "./align"
import type { Seen, ShapeState } from "./state"

/** One shaping call: its input, the agent's context, the scorer and sink, the session state and the call's counters. */
export interface Run {
  input: ShapeInput
  ctx: CallContext
  scorer: Scorer
  state: ShapeState
  sink: ShapeSink
  signal?: AbortSignal
  /** Directory bash and eval ran in; paths of code windows resolve against it. */
  cwd: string
  stats: Record<string, number>
  /** The subject's own lines: a read's window lines (unprefixed), else the result text's lines. */
  base: readonly string[]
  /**
   * Why each {@link base} line was shown or hidden, as the latest step that decided on it recorded it (undefined
   * while none did).
   */
  why: (SpotlightReason | undefined)[]
  /** Normalised lines this call's cuts hid; they join {@link ShapeState.hidden} only if the shaped text is kept. */
  hid: Set<string>
  /** Meaningful normalized lines the candidate window/seen cuts hide, for next-call matching. */
  collapsed: Set<string>
  /** Code spans this call folded, per absolute path; they join {@link ShapeState.folded} only if the text is kept. */
  folds: Map<string, [number, number][]>
  /** What the call itself wrote, seen by its own blocks only (`CallCuts.wrote`). */
  wrote: Seen
  /** Previously folded file ranges present in this input, with the 0-based base row corresponding to `first`. */
  recoveries?: Map<string, { first: number; last: number; row: number }[]>
  /** The copy a cut's footer names; written only if the shaped text is kept. */
  copy?: { path: string; text: string }
  /** {@link base} indexed by line text, built on first use. */
  baseIndex?: Map<string, number[]>
}

/** The {@link Run.base} line that item `i` of a scored list is, or null for none. */
export type Origin = (i: number) => number | null

/** Items that are base lines `offset`, `offset + 1`, …. */
export function shifted(offset: number): Origin {
  return (i) => offset + i
}

/** Items matched to the base lines they equal, in order (see {@link alignLines}). */
export function alignedTo(run: Run, lines: readonly string[]): Origin {
  run.baseIndex ??= lineIndex(run.base)
  const at = alignLines(run.base, lines, run.baseIndex)
  return (i) => at[i] ?? null
}

export function bump(run: Run, key: string, by = 1): void {
  run.stats[key] = (run.stats[key] ?? 0) + by
}

/** A single ranking's items in source order. Align its reply with the original lines, leaving blanks unscored. */
function scorableLines(lines: readonly string[]) {
  const items = lines.filter((line) => /\S/.test(line))
  return {
    items,
    align(scores: number[]): (number | null)[] {
      if (items.length === lines.length) return scores
      let i = 0
      return lines.map((line) => (/\S/.test(line) ? scores[i++] : null))
    },
  }
}

/**
 * Score the nonblank lines together, or return null for the caller's no-score fallback if the scorer has no answer
 * or fails.
 */
export async function scoreLines(run: Run, lines: readonly string[]): Promise<(number | null)[] | null> {
  const { items, align } = scorableLines(lines)
  if (!items.length) return align([])
  const started = performance.now()
  const answer = await run.scorer.score(items, run.ctx, run.signal)
  bump(run, "spotlightCalls")
  bump(run, "spotlightItems", items.length)
  bump(run, "spotlightMs", Math.round(performance.now() - started))
  if (answer === null) {
    bump(run, "spotlightFailures")
    bump(run, "fallbacks")
    return null
  }
  return align(answer)
}

/** Records why a step showed or hid each of its items on the base lines `origin` names (undefined: not decided). */
export function noteWhy(run: Run, origin: Origin | null, why: readonly (SpotlightReason | undefined)[]): void {
  if (!origin) return
  why.forEach((reason, i) => {
    if (reason === undefined) return
    const at = origin(i)
    if (at !== null && at >= 0 && at < run.why.length) run.why[at] = reason
  })
}

/** Each span's hottest line score (0 for spans without one), as a share of the best span; all 0 when none scored. */
export function spanShares(
  scores: readonly (number | null)[],
  spans: readonly { from: number; to: number }[],
): number[] {
  const best = spans.map((s) => {
    let m = 0
    for (let i = s.from; i <= s.to; i++) m = Math.max(m, scores[i] ?? 0)
    return m
  })
  const top = best.reduce((a, b) => Math.max(a, b), 0)
  return best.map((m) => (top > 0 ? m / top : 0))
}

/** The no-score order: lines nearer either end of the output rank higher (head + tail), in (0, 1]. */
export function headTail(n: number): number[] {
  return Array.from({ length: n }, (_, i) => 1 - Math.min(i, n - 1 - i) / Math.max(1, n))
}
