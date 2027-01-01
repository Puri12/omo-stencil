// Adapted from can1357/oh-my-pi at ec57302d13 (MIT), packages/coding-agent/src/spotlight/client.ts. See ./LICENSE.
import { createHash } from "node:crypto"
import { promisify } from "node:util"
import { constants, zstdCompress } from "node:zlib"
import { shapeProbeFor } from "./shape/shape"
import type { CallContext, Scorer } from "./types"

const ACCESS_TIMEOUT_MS = 5_000
/** How long a refusal of the account stands before it is asked again. */
const DENIED_MS = 6 * 60 * 60_000
/** A 402 ends when the account pays, so it is re-checked this often, with a request that carries no tool output. */
const PLAN_RECHECK_MS = 60_000
/** Pause after a 429 or 503 that names no usable `Retry-After`. */
const BUSY_MS = 60_000
const MAX_BODY_BYTES = 32 * 1024 * 1024
const ZSTD_THRESHOLD_BYTES = 16 * 1024
const compress = promisify(zstdCompress)

interface Denial {
  readonly until: number
  readonly recheckAt?: number
}

/** Shared by every session of this process, keyed by endpoint and account. */
const denials = new Map<string, Denial>()
const probes = new Map<string, Promise<void>>()
const noticed = new Set<string>()
/** 429/503 pauses, by endpoint. */
const busyUntil = new Map<string, number>()

export function resetSpotlightAccess(): void {
  for (const state of [denials, probes, noticed, busyUntil]) state.clear()
}

export interface SpotlightClientOptions {
  readonly url: string
  readonly model: string
  readonly thinking: string
  readonly timeoutMs: number
  /** The Stencil credential, asked per request; absent for a custom endpoint, which never receives it. */
  readonly token?: () => Promise<string | undefined>
  readonly sessionId?: string
  readonly clientName: string
  readonly notify: (message: string) => void
  readonly debug?: (message: string, details: unknown) => void
}

const FALLBACK = "Long tool output is still shortened, by position instead of relevance."

/**
 * `POST /v1/spotlight`. It never throws for an endpoint that does not answer: the caller is inside a tool call and has a
 * rule to fall back to.
 */
export class SpotlightClient implements Scorer {
  readonly #options: SpotlightClientOptions
  #credentialMissing = false

  constructor(options: SpotlightClientOptions) {
    this.#options = options
  }

  async score(items: readonly string[], ctx: CallContext, signal?: AbortSignal): Promise<number[] | null> {
    if (items.length === 0) return []
    const { url, model, thinking, timeoutMs } = this.#options
    const account = await this.#account()
    if (account === undefined) return null
    const denial = this.#denial(account.key)
    if (denial) {
      if (denial.recheckAt !== undefined && denial.recheckAt <= Date.now()) void this.#probe(account)
      return null
    }
    if ((busyUntil.get(url) ?? 0) > Date.now()) return null

    const { source, ...state } = ctx
    const json = JSON.stringify({
      model,
      state,
      source,
      items,
      questions: { line: { probe: shapeProbeFor(ctx.intent) } },
      thinking,
    })
    const size = Buffer.byteLength(json)
    if (size > MAX_BODY_BYTES) return null
    const deadline = AbortSignal.timeout(timeoutMs)
    try {
      const packed =
        account.token !== undefined && size >= ZSTD_THRESHOLD_BYTES
          ? await compress(json, { params: { [constants.ZSTD_c_compressionLevel]: 1 } })
          : undefined
      const response = await fetch(url, {
        method: "POST",
        headers: {
          ...this.#headers(account.token),
          "content-type": "application/json",
          ...(packed && { "content-encoding": "zstd" }),
        },
        body: packed ? new Uint8Array(packed) : json,
        // A redirect would hand the tool output to a host the user did not choose.
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      })
      if (!response.ok) {
        await this.#refused(account.key, response)
        return null
      }
      return scoresOf(await response.json(), items.length)
    } catch (error) {
      if (signal?.aborted) return null
      this.#options.debug?.("spotlight ranking failed", { error: String(error) })
      return null
    }
  }

  /** Learns early, without sending any output, whether the account may use Spotlight. */
  async probeAccess(): Promise<void> {
    const account = await this.#account()
    if (account?.token !== undefined && !this.#denial(account.key)) await this.#probe(account)
  }

  async #account(): Promise<{ readonly key: string; readonly token?: string } | undefined> {
    const { url, token: resolve } = this.#options
    if (!resolve) return { key: url }
    const token = (
      await resolve().catch((error: unknown) => {
        this.#options.debug?.("spotlight credential failed", { error: String(error) })
        return undefined
      })
    )?.trim()
    if (!token) {
      if (!this.#credentialMissing) {
        this.#options.notify(
          `Spotlight has no Stencil credential. Sign in to Stencil with /login or set STENCIL_API_KEY. ${FALLBACK}`,
        )
      }
      this.#credentialMissing = true
      return undefined
    }
    this.#credentialMissing = false
    return { key: `${url}\n${accountOf(token)}`, token }
  }

  /** The account's standing denial, reported once per process whichever session meets it. */
  #denial(key: string): Denial | undefined {
    const denial = denials.get(key)
    return denial && denial.until > Date.now() ? denial : undefined
  }

  #headers(token: string | undefined): Record<string, string> {
    const { clientName, sessionId } = this.#options
    return {
      accept: "application/json",
      "user-agent": clientName,
      ...(token !== undefined && { authorization: `Bearer ${token}`, "X-Stencil-Client": clientName }),
      ...(token !== undefined && sessionId && { "X-Session-ID": sessionId }),
    }
  }

  #probe(account: { readonly key: string; readonly token?: string }): Promise<void> {
    const pending = probes.get(account.key)
    if (pending) return pending
    const flight = this.#checkAccess(account).finally(() => probes.delete(account.key))
    probes.set(account.key, flight)
    return flight
  }

  async #checkAccess({ key, token }: { readonly key: string; readonly token?: string }): Promise<void> {
    try {
      const response = await fetch(this.#options.url, {
        headers: this.#headers(token),
        redirect: "error",
        signal: AbortSignal.timeout(ACCESS_TIMEOUT_MS),
      })
      if (response.ok) {
        denials.delete(key)
        noticed.delete(key)
        await response.body?.cancel()
        return
      }
      if (await this.#refused(key, response)) return
    } catch (error) {
      this.#options.debug?.("spotlight access check failed", { error: String(error) })
    }
    const standing = denials.get(key)
    if (standing?.recheckAt !== undefined) {
      denials.set(key, { ...standing, recheckAt: Date.now() + PLAN_RECHECK_MS })
    }
  }

  /** Holds an answer that asking again would not change; true when it refuses the account itself. */
  async #refused(key: string, response: Response): Promise<boolean> {
    const { status } = response
    const { code, message } = refusalOf(await response.text())
    this.#options.debug?.("spotlight refused", { status, code })
    if (status === 402 || (status === 403 && (code === "waitlisted" || code === "forbidden"))) {
      const now = Date.now()
      denials.set(key, { until: now + DENIED_MS, ...(status === 402 && { recheckAt: now + PLAN_RECHECK_MS }) })
      if (!noticed.has(key)) {
        noticed.add(key)
        const retry = status === 402 ? "Ranking resumes within a minute of the account getting a plan." : ""
        this.#options.notify(
          `Stencil refused Spotlight (${status}): ${message || code || "no reason given"} ${FALLBACK} ${retry}`.trim(),
        )
      }
      return true
    }
    if (status === 429 || status === 503) {
      const wait = Math.min(retryAfterMs(response.headers.get("retry-after")) ?? BUSY_MS, DENIED_MS)
      busyUntil.set(this.#options.url, Date.now() + wait)
    }
    return false
  }
}

/** A login token's account is stable across refreshes; any other credential is its own account. Hashed, never stored. */
function accountOf(token: string): string {
  let subject: unknown
  try {
    subject = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")).sub
  } catch {
    subject = undefined
  }
  return createHash("sha256")
    .update(typeof subject === "string" && subject ? subject : token)
    .digest("hex")
}

function refusalOf(text: string): { code?: string; message: string } {
  try {
    const body: unknown = JSON.parse(text)
    if (typeof body !== "object" || body === null) return { message: "" }
    const code: unknown = Reflect.get(body, "error")
    const message: unknown = Reflect.get(body, "message")
    return {
      ...(typeof code === "string" && { code }),
      message: typeof message === "string" ? message.slice(0, 300) : "",
    }
  } catch {
    return { message: "" }
  }
}

function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined
  const ms = /^\d+$/.test(header.trim()) ? Number(header) * 1000 : Date.parse(header) - Date.now()
  return Number.isFinite(ms) && ms > 0 ? ms : undefined
}

function scoresOf(body: unknown, items: number): number[] | null {
  const answers: unknown = typeof body === "object" && body !== null ? Reflect.get(body, "answers") : undefined
  const line: unknown = typeof answers === "object" && answers !== null ? Reflect.get(answers, "line") : undefined
  const scores: unknown = typeof line === "object" && line !== null ? Reflect.get(line, "scores") : undefined
  return Array.isArray(scores) && scores.length === items && scores.every((score) => Number.isFinite(score))
    ? scores
    : null
}
