# opencode-push

Web push notifications for a web app on top of an OpenCode instance, such as a chat installed on a phone. They
arrive while the app is closed, also on an iPhone (iOS 16.4 or newer, after adding the app to the home screen).

The person hears about:

- an answer that is ready or failed, when nobody opened the conversation within 3 seconds,
- a permission request or a question that waits for 6 seconds and isn't on the person's screen.

They don't hear about work they stopped, about parts of the work (subagents), or before the work in the
background is done.

## Setup

```jsonc
{ "plugins": ["/path/to/opencode-plugins/packages/push"] }
```

| Option    | Environment    | Default                                       | Meaning                                                      |
| --------- | -------------- | --------------------------------------------- | ------------------------------------------------------------ |
| `subject` | `PUSH_SUBJECT` | `https://github.com/jkaflik/opencode-plugins` | Address where a push service can reach you, `https:` or `mailto:` |

There is nothing else to configure. The plugin makes its own key pair on first use and keeps it, together with
the registered browsers, in OpenCode's storage. A browser has one subscription, tied to one key pair, so when
another service sends to the same browsers, give both the same pair in `PUSH_VAPID_KEY` as
`<public>.<private>`, both base64url. Browsers registered with another pair are then forgotten, and the app has to
subscribe them again. The instance has to reach the push services over HTTPS:
`web.push.apple.com`, `fcm.googleapis.com` and `*.push.services.mozilla.com`.

## In the app

Methods are called over OpenCode's API, `POST /api/rpc/push/<method>` with `{ "input": … }`. `src/rpc.ts`
describes them all.

1. Call `key`, then `pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey })`.
2. Call `subscribe` with the subscription, the address of a conversation (`https://chat.example.com/c/{sessionID}`)
   and the texts in the person's language. Repeat it whenever the app starts, because browsers may change the
   subscription.
3. Call `seen` when a request is on the screen, and OpenCode's own `session.view` when an answer is.
4. Call `unsubscribe` when the person signs out, or the next one gets their notifications.

`test` sends a notification right away.

Messages have the format of [Declarative Web Push](https://webkit.org/blog/16535/meet-declarative-web-push/).
Safari shows them without any code. For other browsers the app's service worker needs a `push` handler that
shows `notification` and a `notificationclick` handler that opens `navigate`.

## What leaves the instance

Only the person's browser can read a message: it is encrypted with the key from its subscription (RFC 8291). The
push service sees when a message was sent and roughly how long it is. With `content: false` the message says only that something
is ready, without the title or the answer.

## Development

```sh
bun test
bun run check
```
