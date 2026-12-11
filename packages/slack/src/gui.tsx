import { Plugin, SettingsPage } from "@opencode/plugin/gui"
import { For, Show, createSignal, onMount } from "solid-js"
import { Slack } from "./rpc.js"
import { initial } from "./settings.js"

export default Plugin.define({
  setup(ctx) {
    const ui = ctx.ui
    function Settings() {
      const [form, setForm] = createSignal({ ...initial, appToken: "", botToken: "" })
      const [saved, setSaved] = createSignal()
      const [busy, setBusy] = createSignal(false)
      const [notice, setNotice] = createSignal("")
      async function request(save = false) {
        setBusy(true)
        setNotice("")
        try {
          const api = ctx.client.rpc(Slack)
          const value = save ? await api.save(form()) : await api.settings({})
          setSaved(value)
          const { enabled, users, channels, agent, allowAttachmentOnly, revision } = value
          setForm({ enabled, users, channels, agent, allowAttachmentOnly, revision, appToken: "", botToken: "" })
          if (save) setNotice("Settings saved.")
        } catch (e) {
          setNotice(e instanceof Error ? e.message : "Could not reach OpenCode.")
        } finally { setBusy(false) }
      }
      onMount(() => void request())
      const fields = [
        ["appToken", "App-level token", "Socket Mode token (xapp-) with connections:write."],
        ["botToken", "Bot token", "Installed Slack app’s bot token (xoxb-)."],
        ["users", "Allowed members", "Slack member IDs, separated by commas. An empty list denies everyone."],
        ["channels", "Allowed channels", "Optional channel or DM IDs. Leave empty to allow joined channels and DMs with allowed members."],
        ["agent", "OpenCode agent", "Agent ID for new threads. Leave empty to use your default."],
      ]
      return <ui.SettingsLayout title="Slack" description="Connect your own Slack app. Each thread keeps its own OpenCode session.">
        <ui.SettingsSection title="Connection" footer={<span role="status">{notice()}</span>}>
          <ui.SettingsRow title="Socket Mode" description={saved()?.status || "Loading settings…"}>
            <ui.Switch label="Enable Socket Mode" hideLabel checked={form().enabled} disabled={busy() || !saved()}
              onChange={enabled => setForm(f => ({ ...f, enabled }))} />
          </ui.SettingsRow>
          <Show when={saved()}>
            <For each={fields}>{([key, label, description]) => {
              const secret = key.endsWith("Token")
              const hasToken = () => key === "appToken" ? saved().hasAppToken : saved().hasBotToken
              return <ui.SettingsRow title={label} description={description}>
                <ui.TextInput label={label} type={secret ? "password" : "text"} value={form()[key]}
                  placeholder={secret && hasToken() ? "Configured · leave blank to keep" : ""}
                  disabled={busy()} onInput={value => setForm(f => ({ ...f, [key]: value }))} />
              </ui.SettingsRow>
            }}</For>
            <ui.SettingsRow title="Attachment-only messages" description="Allow Slack messages with files or images and no text to start or continue a session.">
              <ui.Switch label="Allow attachment-only messages" hideLabel checked={form().allowAttachmentOnly} disabled={busy()}
                onChange={allowAttachmentOnly => setForm(f => ({ ...f, allowAttachmentOnly }))} />
            </ui.SettingsRow>
          </Show>
          <ui.SettingsRow title="Apply settings" description="Reload reads the current connection status and discards unsaved edits.">
            <ui.Button disabled={busy()} onClick={() => void request()}>Reload</ui.Button>
            <ui.Button variant="contrast" disabled={!saved() || busy()} onClick={() => void request(true)}>Save</ui.Button>
          </ui.SettingsRow>
        </ui.SettingsSection>
      </ui.SettingsLayout>
    }
    ctx.add(SettingsPage, { id: "slack-socket", title: "Slack", icon: "server", render: () => <Settings /> })
  },
})
