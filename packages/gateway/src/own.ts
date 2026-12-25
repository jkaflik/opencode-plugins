type HomeModels = {
  readonly refresh?: () => unknown
  readonly names?: ReadonlyMap<string, string>
}

/** The `home-models` plugin, when it works in the same OpenCode. */
const own = () => (globalThis as { [key: symbol]: HomeModels | undefined })[Symbol.for("home-models")]

/** So the admin sees a change at once. The other instances ask by themselves. */
export function refreshOwn() {
  void own()?.refresh?.()
}

/** What the provider calls a free model. In this OpenCode it already has the name the admin gave it. */
export const providersName = (model: string) => own()?.names?.get(model)
