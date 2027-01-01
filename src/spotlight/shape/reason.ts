// Ported from can1357/oh-my-pi at ec57302d13 (MIT), packages/coding-agent/src/tools/details/spotlight.ts. See ../LICENSE.
/**
 * Why shaping showed or hid one line. Shown: `a` won on its score, `s` structure kept regardless of score, `n` named by
 * the intent or the conversation, `c` context. Hidden: `b` ranked below the cutoff or past the budget, `r` seen in an
 * earlier call, `f` folded by structure.
 */
export type SpotlightReason = "a" | "s" | "n" | "c" | "b" | "r" | "f"

/** Whether a {@link SpotlightReason} shows the line. */
export function reasonShows(reason: SpotlightReason): boolean {
  return reason === "a" || reason === "s" || reason === "n" || reason === "c"
}
