import { createHash, randomBytes } from "node:crypto"
import { createServer, type Server } from "node:http"
import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai"
import { stencilAuthOrigin } from "./endpoints"

/** The public client the issuer registers for the omp pass; its loopback callback accepts any port. */
const CLIENT_ID = "omp"
const CALLBACK_HOST = "127.0.0.1"
const CALLBACK_PORT = 54547
const CALLBACK_PATH = "/callback"
const SCOPES = "openid profile email offline_access"
/** Refresh this long before the issuer's expiry, so a request never leaves with a token about to lapse. */
const EXPIRY_SKEW_MS = 300_000
const REQUEST_TIMEOUT_MS = 30_000

export interface StencilOAuthOptions {
  readonly authOrigin?: string
  readonly callbackPort?: number
}

interface Callback {
  readonly redirectUri: string
  readonly code: Promise<string>
  close(): void
}

/** Signs in with an authorization code and PKCE: the browser's loopback redirect, or the redirect URL pasted by hand. */
export async function loginStencil(
  callbacks: OAuthLoginCallbacks,
  options: StencilOAuthOptions = {},
): Promise<OAuthCredentials> {
  const authOrigin = options.authOrigin ?? stencilAuthOrigin()
  const verifier = randomBytes(48).toString("base64url")
  const state = randomBytes(24).toString("base64url")
  const callback = await startCallback(state, options.callbackPort ?? CALLBACK_PORT)
  const pasteEnded = new AbortController()
  const signal = callbacks.signal
  const cancelled = Promise.withResolvers<never>()
  const onAbort = () => cancelled.reject(new Error("Login cancelled"))
  if (signal?.aborted) onAbort()
  signal?.addEventListener("abort", onAbort, { once: true })
  try {
    const authorize = new URL(`${authOrigin}/oauth/authorize`)
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: callback.redirectUri,
      scope: SCOPES,
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    }).toString()
    callbacks.onAuth({
      url: authorize.toString(),
      instructions:
        "Sign in to your stencil.so account in the browser. If the browser cannot reach this machine, paste the final redirect URL here.",
    })
    const pasted = callbacks
      .onPrompt({
        type: "manual_code",
        message: "Paste the final redirect URL",
        placeholder: callback.redirectUri,
        signal: pasteEnded.signal,
      })
      .then((input) => pastedCode(input, state))
    const code = await Promise.race([callback.code, pasted, cancelled.promise])
    const credentials = await requestToken(
      authOrigin,
      { grant_type: "authorization_code", code, redirect_uri: callback.redirectUri, code_verifier: verifier },
      signal,
    )
    return { ...credentials, ...(await accountOf(authOrigin, credentials.access, signal)) }
  } finally {
    signal?.removeEventListener("abort", onAbort)
    pasteEnded.abort()
    callback.close()
  }
}

export async function refreshStencil(
  credentials: OAuthCredentials,
  signal?: AbortSignal,
  options: StencilOAuthOptions = {},
): Promise<OAuthCredentials> {
  const refreshed = await requestToken(
    options.authOrigin ?? stencilAuthOrigin(),
    { grant_type: "refresh_token", refresh_token: credentials.refresh },
    signal,
    credentials.refresh,
  )
  return { ...credentials, ...refreshed }
}

async function requestToken(
  authOrigin: string,
  params: Record<string, string>,
  signal: AbortSignal | undefined,
  previousRefresh?: string,
): Promise<OAuthCredentials> {
  const response = await fetch(`${authOrigin}/oauth/token`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...params }),
    signal: withTimeout(signal),
  })
  const body: unknown = await response.json().catch(() => undefined)
  if (!response.ok) {
    throw new Error(`Stencil sign-in failed (HTTP ${response.status}${describe(body)})`)
  }
  const access = field(body, "access_token")
  const refresh = field(body, "refresh_token") ?? previousRefresh
  const expiresIn = isRecord(body) ? Number(body["expires_in"]) : Number.NaN
  if (access === undefined || refresh === undefined || !Number.isFinite(expiresIn)) {
    throw new Error("Stencil sign-in returned an incomplete token response")
  }
  return { access, refresh, expires: Date.now() + expiresIn * 1000 - EXPIRY_SKEW_MS }
}

/** Labels the stored login. The login itself is complete without it, so a failure leaves the label out. */
async function accountOf(
  authOrigin: string,
  access: string,
  signal: AbortSignal | undefined,
): Promise<{ email?: string; accountId?: string }> {
  try {
    const response = await fetch(`${authOrigin}/oauth/userinfo`, {
      headers: { accept: "application/json", authorization: `Bearer ${access}` },
      signal: withTimeout(signal),
    })
    if (!response.ok) return {}
    const body: unknown = await response.json()
    const email = field(body, "email")
    const accountId = field(body, "sub")
    return { ...(email !== undefined && { email }), ...(accountId !== undefined && { accountId }) }
  } catch (error) {
    if (signal?.aborted) throw error
    return {}
  }
}

async function startCallback(state: string, port: number): Promise<Callback> {
  const received = Promise.withResolvers<string>()
  // The paste or a cancel can win the race and leave this rejected with nobody waiting.
  received.promise.catch(() => undefined)
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", `http://${CALLBACK_HOST}`)
    if (url.pathname !== CALLBACK_PATH) {
      response.writeHead(404).end()
      return
    }
    const reply = (status: number, text: string) =>
      response.writeHead(status, { "content-type": "text/plain; charset=utf-8", connection: "close" }).end(text)
    // Any page can call the loopback port: one without this login's state must not end the login.
    if (url.searchParams.get("state") !== state) {
      reply(400, "This sign-in link does not belong to the login omo is waiting for.")
      return
    }
    const code = url.searchParams.get("code")
    if (code) {
      reply(200, "Signed in to Stencil. You can close this tab and return to omo.")
      received.resolve(code)
      return
    }
    reply(400, "Stencil did not complete the sign-in. Return to omo and try again.")
    received.reject(new Error(`Stencil refused the sign-in: ${url.searchParams.get("error") ?? "no code returned"}`))
  })
  const bound = await listen(server, port).catch((error: unknown) => {
    if (isRecord(error) && error["code"] === "EADDRINUSE") return listen(server, 0)
    throw error
  })
  return {
    redirectUri: `http://${CALLBACK_HOST}:${bound}${CALLBACK_PATH}`,
    code: received.promise,
    close: () => void server.close(),
  }
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, CALLBACK_HOST, () => {
      server.off("error", reject)
      const address = server.address()
      if (address === null || typeof address === "string") reject(new Error("The sign-in callback has no port"))
      else resolve(address.port)
    })
  })
}

function pastedCode(input: string, state: string): string {
  const text = input.trim()
  if (!text) throw new Error("Login cancelled")
  if (!URL.canParse(text)) return text
  const params = new URL(text).searchParams
  if (params.get("state") !== state)
    throw new Error("The pasted URL belongs to another sign-in. Start the login again.")
  const code = params.get("code")
  if (!code) throw new Error(`Stencil refused the sign-in: ${params.get("error") ?? "the pasted URL has no code"}`)
  return code
}

function withTimeout(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function describe(body: unknown): string {
  const text = field(body, "error_description") ?? field(body, "error")
  return text === undefined ? "" : `: ${text.slice(0, 200)}`
}

function field(body: unknown, name: string): string | undefined {
  const value = isRecord(body) ? body[name] : undefined
  return typeof value === "string" && value ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
