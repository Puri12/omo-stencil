/** Provider id of the omp pass: the engine keys the stored login and the models by it. */
export const STENCIL_PROVIDER = "stencil"
export const STENCIL_API_KEY_ENV = "STENCIL_API_KEY"

type Env = Readonly<Record<string, string | undefined>>

function origin(configured: string | undefined, fallback: string): string {
  return (configured?.trim() || fallback).replace(/\/+$/, "").replace(/\/v1$/, "")
}

/** Serves models, inference and Spotlight. */
export function stencilCloudOrigin(env: Env = process.env): string {
  return origin(env.STENCIL_CLOUD_URL, "https://cloud.stencil.so")
}

/** Issues the login's authorization codes and tokens. */
export function stencilAuthOrigin(env: Env = process.env): string {
  return origin(env.STENCIL_AUTH_URL, "https://auth.stencil.so")
}

export function stencilSpotlightUrl(env: Env = process.env): string {
  return `${stencilCloudOrigin(env)}/v1/spotlight`
}
