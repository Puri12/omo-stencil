import type { ExtensionAPI } from "@code-yeongyu/senpi"
import { registerSpotlight } from "./spotlight/index"
import { registerStencil } from "./stencil/index"

export default function omoStencil(omo: ExtensionAPI): void {
  registerStencil(omo)
  registerSpotlight(omo)
}
