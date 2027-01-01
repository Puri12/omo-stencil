

import { createHash } from "node:crypto"
import { afterEach, describe, expect, test } from "bun:test"
import type { Api, Model, OAuthLoginCallbacks, RefreshModelsContext } from "@earendil-works/pi-ai"

import { refreshStencilModels, stencilSeedModels } from "../src/stencil/models"
import { loginStencil, refreshStencil } from "../src/stencil/oauth"

const servers: { stop(force?: boolean): unknown }[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true)
})

function fakeIssuer(options: { tokenStatus?: number; refreshToken?: string } = {}) {
  const tokenRequests: URLSearchParams[] = []
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname === "/oauth/userinfo") return Response.json({ sub: "acct-1", email: "lo@example.test" })
      if (pathname !== "/oauth/token") return new Response(null, { status: 404 })
      tokenRequests.push(new URLSearchParams(await request.text()))
      if (options.tokenStatus) return Response.json({ error: "invalid_grant" }, { status: options.tokenStatus })
      return Response.json({ access_token: "access-1", refresh_token: options.refreshToken, expires_in: 3600 })
    },
  })
  servers.push(server)
  return { authOrigin: `http://127.0.0.1:${server.port}`, tokenRequests }
}

/** Signs in through `visit`, which gets the authorize URL the browser would open. */
function callbacks(
  visit: (authorize: URL) => void,
  prompt: OAuthLoginCallbacks["onPrompt"] = () => new Promise(() => undefined),
): OAuthLoginCallbacks {
  return {
    onAuth: ({ url }) => visit(new URL(url)),
    onDeviceCode: () => undefined,
    onPrompt: prompt,
    onSelect: async () => undefined,
  }
}

function redirect(authorize: URL, params: Record<string, string>): URL {
  const url = new URL(authorize.searchParams.get("redirect_uri") ?? "")
  url.search = new URLSearchParams(params).toString()
  return url
}

describe("Stencil sign-in", () => {
  test("#given the browser's redirect #when the login runs #then the code is exchanged with the PKCE verifier and the account is stored", async () => {
    const issuer = fakeIssuer({ refreshToken: "refresh-1" })
    let authorize: URL | undefined
    const before = Date.now()

    const credentials = await loginStencil(
      callbacks((url) => {
        authorize = url
        void fetch(redirect(url, { code: "code-1", state: url.searchParams.get("state") ?? "" }))
      }),
      { authOrigin: issuer.authOrigin, callbackPort: 0 },
    )

    expect(authorize?.searchParams.get("client_id")).toBe("omp")
    expect(authorize?.searchParams.get("code_challenge_method")).toBe("S256")
    const [exchange] = issuer.tokenRequests
    expect(exchange?.get("grant_type")).toBe("authorization_code")
    expect(exchange?.get("code")).toBe("code-1")
    expect(exchange?.get("redirect_uri")).toBe(authorize?.searchParams.get("redirect_uri") ?? "")
    expect(
      createHash("sha256")
        .update(exchange?.get("code_verifier") ?? "")
        .digest("base64url"),
    ).toBe(authorize?.searchParams.get("code_challenge") ?? "")
    expect(credentials).toMatchObject({
      access: "access-1",
      refresh: "refresh-1",
      email: "lo@example.test",
      accountId: "acct-1",
    })
    expect(credentials.expires).toBeGreaterThanOrEqual(before + 3_300_000)
    expect(credentials.expires).toBeLessThan(before + 3_600_000)
  })

  test("#given a redirect with another login's state #when it arrives first #then it is refused and the real one still signs in", async () => {
    const issuer = fakeIssuer({ refreshToken: "refresh-1" })
    const forged = Promise.withResolvers<number>()

    await loginStencil(
      callbacks((url) => {
        void fetch(redirect(url, { code: "forged", state: "other" })).then(async (response) => {
          forged.resolve(response.status)
          await fetch(redirect(url, { code: "code-1", state: url.searchParams.get("state") ?? "" }))
        })
      }),
      { authOrigin: issuer.authOrigin, callbackPort: 0 },
    )

    expect(await forged.promise).toBe(400)
    expect(issuer.tokenRequests.map((request) => request.get("code"))).toEqual(["code-1"])
  })

  test("#given a browser on another machine #when the redirect URL is pasted #then the login completes", async () => {
    const issuer = fakeIssuer({ refreshToken: "refresh-1" })
    const pasted = Promise.withResolvers<string>()

    const credentials = await loginStencil(
      callbacks(
        (url) =>
          pasted.resolve(redirect(url, { code: "pasted", state: url.searchParams.get("state") ?? "" }).toString()),
        () => pasted.promise,
      ),
      { authOrigin: issuer.authOrigin, callbackPort: 0 },
    )

    expect(credentials.access).toBe("access-1")
    expect(issuer.tokenRequests[0]?.get("code")).toBe("pasted")
  })

  test("#given a refresh that returns no new refresh token #when refreshed #then the old one and the account are kept", async () => {
    const issuer = fakeIssuer()

    const refreshed = await refreshStencil(
      { access: "old", refresh: "refresh-0", expires: 0, email: "lo@example.test" },
      undefined,
      { authOrigin: issuer.authOrigin },
    )

    expect(issuer.tokenRequests[0]?.get("refresh_token")).toBe("refresh-0")
    expect(refreshed).toMatchObject({ access: "access-1", refresh: "refresh-0", email: "lo@example.test" })
  })

  test("#given a revoked login #when refreshed #then it fails with the issuer's reason", async () => {
    const issuer = fakeIssuer({ tokenStatus: 400 })
    const refreshing = refreshStencil({ access: "old", refresh: "secret-refresh", expires: 0 }, undefined, {
      authOrigin: issuer.authOrigin,
    })
    await expect(refreshing).rejects.toThrow("HTTP 400: invalid_grant")
  })
})

const noVendor = () => undefined

function rosterServer(reply: () => Response) {
  const authorizations: (string | null)[] = []
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      authorizations.push(request.headers.get("authorization"))
      return reply()
    },
  })
  servers.push(server)
  return { origin: `http://127.0.0.1:${server.port}`, authorizations }
}

function refreshContext(overrides: Partial<RefreshModelsContext> = {}) {
  const published: Parameters<RefreshModelsContext["publish"]>[0][] = []
  const context: RefreshModelsContext = {
    allowNetwork: true,
    signal: new AbortController().signal,
    publish: async (publication) => {
      published.push(publication)
      return true
    },
    ...overrides,
  }
  return { context, published }
}

describe("Stencil models", () => {
  test("#given a roster #when refreshed #then each vendor is on its wire and rows omo cannot chat with are left out", async () => {
    const price = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }
    const { origin, authorizations } = rosterServer(() =>
      Response.json({
        data: [
          {
            id: "anthropic/claude-x",
            name: "Claude X",
            contextWindow: 200_000,
            capabilities: ["streaming", "reasoning", "vision"],
            listPrice: price,
          },
          { id: "openai/gpt-x", capabilities: ["streaming"] },
          { id: "deepseek/flash", capabilities: ["streaming"] },
          { id: "stencil/whiskers", capabilities: [] },
          { id: "openai/gone", capabilities: ["streaming"], available: false },
        ],
      }),
    )
    const vendorRow = {
      api: "anthropic-messages",
      maxTokens: 64_000,
      thinkingLevelMap: { xhigh: "xhigh" },
      compat: { forceAdaptiveThinking: true },
    } as unknown as Model<Api>
    const { context, published } = refreshContext({ credential: { type: "api_key", key: "sk-omp-test" } })

    const models = await refreshStencilModels(context, (vendor) => (vendor === "anthropic" ? vendorRow : undefined), {
      origin,
      env: {},
    })

    expect(authorizations).toEqual(["Bearer sk-omp-test"])
    expect(models.map(({ id, api, baseUrl }) => [id, api, baseUrl])).toEqual([
      ["anthropic/claude-x", "anthropic-messages", origin],
      ["openai/gpt-x", "openai-responses", `${origin}/v1`],
      ["deepseek/flash", "openai-completions", `${origin}/v1`],
    ])
    expect(models[0]).toMatchObject({
      name: "Claude X",
      reasoning: true,
      input: ["text", "image"],
      cost: price,
      contextWindow: 200_000,
      maxTokens: 64_000,
      compat: { forceAdaptiveThinking: true },
    })
    expect(published[0]?.persist?.models).toHaveLength(3)
  })

  test("#given STENCIL_API_KEY and no login #when refreshed #then the key is the bearer", async () => {
    const { origin, authorizations } = rosterServer(() =>
      Response.json({ data: [{ id: "deepseek/flash", capabilities: ["streaming"] }] }),
    )
    await refreshStencilModels(refreshContext().context, noVendor, { origin, env: { STENCIL_API_KEY: "sk-omp-env" } })
    expect(authorizations).toEqual(["Bearer sk-omp-env"])
  })

  test("#given no credential, no network, or a fresh roster #when refreshed #then nothing is asked", async () => {
    const { origin, authorizations } = rosterServer(() => Response.json({ data: [] }))
    const seed = stencilSeedModels(noVendor, origin)
    const credential = { type: "api_key", key: "sk-omp-test" } as const
    const models = [{ id: "deepseek/kept", reasoning: false, baseUrl: `${origin}/v1` } as unknown as Model<Api>]

    expect(await refreshStencilModels(refreshContext().context, noVendor, { origin, env: {} })).toEqual(seed)
    expect(
      await refreshStencilModels(refreshContext({ credential, allowNetwork: false }).context, noVendor, {
        origin,
        env: {},
      }),
    ).toEqual(seed)
    const fresh = refreshContext({ credential, stored: { models, checkedAt: Date.now() } }).context
    expect((await refreshStencilModels(fresh, noVendor, { origin, env: {} })).map(({ id }) => id)).toEqual([
      "deepseek/kept",
    ])
    expect(authorizations).toEqual([])
  })

  test("#given a sign-in that just fetched the roster #when a host refreshes without the network #then it is used and kept", async () => {
    const { origin, authorizations } = rosterServer(() => Response.json({ data: [] }))
    const { context, published } = refreshContext({ allowNetwork: false })
    const signedIn = stencilSeedModels(noVendor, origin).slice(0, 1)
    expect(await refreshStencilModels(context, noVendor, { origin, env: {}, signedIn })).toEqual(signedIn)
    expect(published[0]?.persist?.models).toHaveLength(1)
    expect(authorizations).toEqual([])
  })

  test("#given a refused roster request #when refreshed #then it fails so the engine keeps its models", async () => {
    const { origin } = rosterServer(() => new Response(null, { status: 401 }))
    const { context, published } = refreshContext({ credential: { type: "api_key", key: "bad" } })
    await expect(refreshStencilModels(context, noVendor, { origin, env: {} })).rejects.toThrow("HTTP 401")
    expect(published).toEqual([])
  })
})
