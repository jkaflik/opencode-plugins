import { Plugin } from "@opencode/plugin"
import { realpath } from "node:fs/promises"
import { ConfigFile } from "./config"
import { createHandler } from "./handler"
import { listen } from "./listen"
import { watchCatalog } from "./models"

const resolved = (directory: string) => realpath(directory).catch(() => undefined)

export default Plugin.define({
  id: "gateway",
  async setup(ctx) {
    const setting = (option: string, fallback: string) => {
      const env = `GATEWAY_${option.replace(/[A-Z]/g, letter => `_${letter}`).toUpperCase()}`
      return String(ctx.options[option] ?? (process.env[env]?.trim() || fallback))
    }

    // OpenCode loads plugins once per project it opens. The gateway runs for one of them only.
    const directory = await resolved(setting("directory", "/workspace"))
    if (!directory || (await resolved(ctx.location.directory)) !== directory) return

    const port = Number(setting("port", "7950"))
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("The gateway's port must be 1 to 65535")
    const config = new ConfigFile(setting("configFile", "/etc/opencode-gateway/config.json"))
    const keysDirectory = setting("keysDirectory", "/etc/opencode-gateway-keys")
    await config.read()
    const catalog = await watchCatalog(ctx)
    return listen(setting("host", "127.0.0.1"), port, createHandler({ ctx, config, keysDirectory, catalog }))
  },
})
