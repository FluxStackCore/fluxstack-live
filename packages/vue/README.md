# @fluxstack/live/vue

> Part of [`@fluxstack/live`](https://www.npmjs.com/package/@fluxstack/live) since 0.15. The old package, `@fluxstack/live-vue`, only repeats `@fluxstack/live/vue` and gets no more versions.

**A Vue composable whose state lives on the server.**

`useLive('Counter', { count: 0 })` mounts a [`@fluxstack/live`](https://github.com/FluxStackCore/fluxstack-live) component and returns reactive state. The server changes it, your template follows.

## Install

```bash
bun add @fluxstack/live vue
```

Vue 3.3 or newer. On the server you need one of the [adapters](https://github.com/FluxStackCore/fluxstack-live#packages).

## Start

Open the connection once, in the root component:

```vue
<!-- App.vue -->
<script setup lang="ts">
import { provideLiveConnection } from '@fluxstack/live/vue'
import TodoList from './TodoList.vue'

provideLiveConnection()
</script>

<template>
  <TodoList />
</template>
```

Then use any server component below it:

```vue
<!-- TodoList.vue -->
<script setup lang="ts">
import { computed, ref } from 'vue'
import { useLive } from '@fluxstack/live/vue'

interface Todo {
  id: string
  text: string
  done: boolean
}

const { state, call, mounted, error } = useLive('TodoList', { todos: [] as Todo[] })

const left = computed(() => state.todos.filter((todo) => !todo.done).length)
const text = ref('')

async function add() {
  if (!text.value.trim()) return
  await call('addTodo', { text: text.value })
  text.value = ''
}
</script>

<template>
  <form @submit.prevent="add">
    <input v-model="text" placeholder="What now?" />
    <button :disabled="!mounted">Add</button>
  </form>

  <ul>
    <li v-for="todo in state.todos" :key="todo.id" @click="call('toggleTodo', { id: todo.id })">
      {{ todo.done ? '✓' : '·' }} {{ todo.text }}
    </li>
  </ul>

  <p>{{ left }} left</p>
  <p v-if="error">{{ error }}</p>
</template>
```

The server class for this list is in the [`@fluxstack/live` README](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/core#a-shared-to-do-list). Open it in two windows.

## `useLive(name, initialState, options?)`

`useLiveComponent` is the same function.

| Returns                                | What it is                                                          |
| -------------------------------------- | ------------------------------------------------------------------- |
| `state`                                | Reactive and read-only. To change it, call an action                |
| `call(action, payload?)`               | Calls an action and returns its result                              |
| `mounted`                              | Ready to receive actions. `connected` only says the line is open    |
| `error`, `errorCode`                   | The last failure: text, and code such as `'AUTH_DENIED'`            |
| `mounting`, `rehydrating`, `connected` | What is going on                                                    |
| `componentId`, `signedState`           | Id given by the server, and the signed copy of the state            |
| `mount()`, `unmount()`                 | Back after a drop until `unmount()`; the next `mount()` starts over |

| Option           | Default                     | Purpose                                                            |
| ---------------- | --------------------------- | ------------------------------------------------------------------ |
| `room`, `userId` |                             | Room to join and user identification                               |
| `autoMount`      | `true`                      | Mount when connected                                               |
| `persistState`   | `true`                      | Continue from the last state after a reconnection or a page reload |
| `persistKey`     | room + user + initial state | Name of the saved state. Set it if the initial state is random     |
| `onRehydrate`    |                             | Called when the state came back                                    |
| `debug`          | `false`                     | Logs                                                               |

After a dropped connection the composable sends the last state signed by the server and carries on from there. If the server refuses it, the component mounts from scratch.

### Rooms

`room('name:id')` is a room the component is in. Its `state` and `joined` are reactive, and so is `presence`: who is there, for a room with `static presence`.

```vue
<script setup lang="ts">
import { useLive } from '@fluxstack/live/vue'
import type { DocRoom } from '../server/rooms/DocRoom'

const { room } = useLive('LiveDoc', { text: '' })
const doc = room<DocRoom>('doc:1')
</script>

<template>
  <span v-for="person in doc.presence" :key="person.id">{{ person.name }}</span>
</template>
```

### Typed actions

Pass the server class as the second type and `call` checks the name, the payload and the return:

```ts
import type { Counter } from '@server/live/Counter'
import { useLive } from '@fluxstack/live/vue'

const { call } = useLive<{ count: number }, typeof Counter>('Counter', { count: 0 })
const total = await call('add', { by: 1 })
```

A failed `call` rejects with a `LiveError`. This package also exports `isLiveError(error, 'SOME_CODE')`.

## `provideLiveConnection(options?)`

It takes the options of [`LiveConnection`](https://github.com/FluxStackCore/fluxstack-live/tree/main/packages/client#choosing-the-transport): `url`, `transport`, `auth` and others. With none, it opens a WebSocket on the current host. It connects when the component mounts, never while rendering on the server, and closes when it unmounts.

Any component below it can read the connection:

```vue
<script setup lang="ts">
import { useLiveConnection } from '@fluxstack/live/vue'

const { connected, reconnect } = useLiveConnection()
</script>

<template>
  <button v-if="!connected" @click="reconnect">Offline. Try now</button>
</template>
```

`connecting`, `error`, `connectionId`, `authenticated`, `transport` and `authenticate(credentials)` are there too. `authenticate({})` logs out. Called before the connection opens, it waits for it and resolves with the server's answer. Components mount after the login in progress (up to 5 seconds).

`auth` can be a `ref` or `computed`: a token that arrives later, changes or goes away switches the user of the open connection. When credentials can be used only once (a signature with a nonce) or expire, pass a function, sync or async. It is called on every connection, so a reconnection logs in with fresh ones:

```ts
provideLiveConnection({ auth: async () => ({ token: await getFreshToken() }) })
```

## Links

[Repository](https://github.com/FluxStackCore/fluxstack-live) · [Example app](https://github.com/FluxStackCore/fluxstack-live/tree/main/examples/vue-basic) · [Changelog](https://github.com/FluxStackCore/fluxstack-live/blob/main/CHANGELOG.md)

MIT
