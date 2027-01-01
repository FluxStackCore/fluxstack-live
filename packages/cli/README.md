# @fluxstack/live/cli

> Part of [`@fluxstack/live`](https://www.npmjs.com/package/@fluxstack/live) since 0.15. The old package, `@fluxstack/live-cli`, only repeats `@fluxstack/live/cli` and gets no more versions.

**See what your Live Components are saying, and talk back.**

A terminal inspector for [`@fluxstack/live`](https://github.com/FluxStackCore/fluxstack-live) servers. It opens a WebSocket like a browser would, prints every message (binary ones decoded) and lets you mount components, call actions and join rooms by hand. Handy for finding out whether the problem is in the server or in the screen.

## Use

With your server running:

```bash
bunx --package @fluxstack/live fluxstack-inspect --url ws://localhost:3000/api/live/ws
```

`npx` works too, on Node.js 22 or newer. Then type:

```text
mount Counter {"count":0}
action increment
state
```

Every reply and every state change shows up as it arrives.

## Commands

| Command                           | What it does                                              |
| --------------------------------- | --------------------------------------------------------- |
| `mount <Component> [props]`       | Mounts a component; props in JSON                         |
| `action <name> [payload]`         | Calls an action of the current component; payload in JSON |
| `state`                           | Shows its state                                           |
| `use <id>`, `cid`, `unmount [id]` | Switches, shows or removes the current component          |
| `room join`, `leave`, `emit`      | Enters and leaves rooms, emits events                     |
| `auth <json>`                     | Authenticates the connection: `auth {"token":"..."}`      |
| `send <json>`                     | Sends a raw message                                       |
| `stats`, `components`             | Reads the monitoring routes of the server                 |
| `help`, `info`, `clear`, `quit`   | The usual                                                 |

`stats` and `components` do not send credentials, so they work only on a server whose `authorizeHttp` lets them through. The interface is in Portuguese.

## Options

| Option              | Default                                | Purpose                                                             |
| ------------------- | -------------------------------------- | ------------------------------------------------------------------- |
| `--url <url>`       | `ws://localhost:3000/api/live/ws`      | Server address                                                      |
| `--filter <type>`   |                                        | Shows one kind of message: `STATE_DELTA`, `ROOM_EVENT`, `BINARY`... |
| `--raw`             |                                        | Prints the raw JSON                                                 |
| `--quiet`           |                                        | Hides heartbeats                                                    |
| `--no-interactive`  |                                        | Only watches                                                        |
| `--stats-url <url>` | `http://localhost:3000/api/live/stats` | Address used by `stats`                                             |

Installed in a project (`bun add @fluxstack/live`), the command is `fluxstack-inspect`.

## In your own scripts

The decoder can be used without the terminal:

```ts
import { decodeMsgpack } from '@fluxstack/live/cli'

const value = decodeMsgpack(new Uint8Array([0x81, 0xa1, 0x78, 0x01])) // { x: 1 }
```

`decodeBinaryFrame`, `formatMessage`, `formatBinaryFrame` and `InspectorSession` are exported too.

## Links

[Repository](https://github.com/FluxStackCore/fluxstack-live) · [Protocol](https://github.com/FluxStackCore/fluxstack-live/tree/main/specs#readme) · [Changelog](https://github.com/FluxStackCore/fluxstack-live/blob/main/CHANGELOG.md)

MIT
