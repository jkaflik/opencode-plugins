import { Plugin } from "@opencode/plugin"
import { realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { registerAdmin } from "./admin"
import { ConfigFile } from "./config"
import { createHandler, type Gateway } from "./handler"
import { HealthBook } from "./health"
import { Keys } from "./keys"
import { listen } from "./listen"
import { watchCatalog } from "./models"
import { SettingsFile } from "./settings"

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
    const data = process.env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share")
    const state = setting("stateDirectory", join(data, "opencode-gateway"))
    const gateway: Gateway = {
      ctx,
      config: new ConfigFile(setting("configFile", "/etc/opencode-gateway/config.json")),
      settings: new SettingsFile(join(state, "settings.json")),
      keys: new Keys(setting("keysDirectory", "/etc/opencode-gateway-keys"), join(state, "keys")),
      health: new HealthBook(),
      openCatalog: await watchCatalog(ctx),
    }
    await gateway.config.read()
    await gateway.keys.prepareOwner().catch(error => console.error(`[gateway] can't save a key of its own: ${error.message}`))
    await registerAdmin(ctx, gateway)
    return listen(setting("host", "127.0.0.1"), port, createHandler(gateway))
  },
})
