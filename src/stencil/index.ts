import type { ExtensionAPI } from "@code-yeongyu/senpi"
import { STENCIL_API_KEY_ENV, STENCIL_PROVIDER, stencilCloudOrigin } from "./endpoints"
import { fetchStencilRoster, refreshStencilModels, stencilSeedModels, type VendorLookup } from "./models"
import { loginStencil, refreshStencil } from "./oauth"

/** The engine's own catalog, loaded on first use to keep startup light. */
async function vendorCatalog(): Promise<VendorLookup> {
  const { getModel } = await import("@earendil-works/pi-ai/compat")
  return (vendor, id) => Reflect.apply(getModel, undefined, [vendor, id])
}

/** The omp pass as a model provider: sign-in and refresh through the engine's auth store, or `STENCIL_API_KEY`. */
export function registerStencil(omo: ExtensionAPI): void {
  let signedIn: Awaited<ReturnType<typeof fetchStencilRoster>> | undefined
  omo.registerProvider(STENCIL_PROVIDER, {
    name: "Stencil (omp pass)",
    baseUrl: `${stencilCloudOrigin()}/v1`,
    api: "openai-completions",
    // Named only when set: the engine warns on every start about a reference to an unset variable.
    ...(process.env[STENCIL_API_KEY_ENV]?.trim() && { apiKey: `$${STENCIL_API_KEY_ENV}` }),
    authHeader: true,
    models: stencilSeedModels(() => undefined),
    refreshModels: async (context) => {
      const roster = signedIn
      signedIn = undefined
      return refreshStencilModels(context, await vendorCatalog(), roster && { signedIn: roster })
    },
    oauth: {
      name: "Stencil (omp pass)",
      isSubscription: true,
      login: async (callbacks) => {
        const credentials = await loginStencil(callbacks)
        // The sign-in stands without the list: the next refresh asks again and reports its own failure.
        signedIn = await vendorCatalog()
          .then((catalog) => fetchStencilRoster(credentials.access, catalog, callbacks.signal))
          .catch(() => undefined)
        return credentials
      },
      refreshToken: (credentials, signal) => refreshStencil(credentials, signal),
      getApiKey: (credentials) => credentials.access,
    },
  })
  // A shared host opens sessions from its cached catalog, so the account's roster is asked for here.
  omo.on("session_start", (_event, { modelRegistry, ui }) => {
    if (process.env["PI_OFFLINE"] || !modelRegistry.getProviderAuthStatus(STENCIL_PROVIDER).configured) return
    modelRegistry
      .refresh({ providers: [STENCIL_PROVIDER], allowNetwork: true })
      .catch((error: unknown) => ui.notify(`Stencil kept its last model list: ${String(error)}`, "warning"))
  })
}
