// Vue no servidor (renderToString): estado inicial no HTML, sem abrir conexão.
import { createSSRApp, defineComponent, h } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { expect, it, vi } from 'vitest'
import { provideLiveConnection, useLive } from '../index'

it('mostra o estado inicial, desconectado, e não abre conexão', async () => {
  const transport = vi.fn()
  const Child = defineComponent({
    setup() {
      const { state, connected, mounted } = useLive('Counter', { count: 7 })
      return () => h('p', `${state.count}|${connected.value}|${mounted.value}`)
    },
  })
  const html = await renderToString(
    createSSRApp({
      setup() {
        provideLiveConnection({ url: 'ws://app.test/live', transport })
        return () => h(Child)
      },
    }),
  )
  await new Promise((r) => setTimeout(r, 20))
  expect(html).toBe('<p>7|false|false</p>')
  expect(transport).not.toHaveBeenCalled()
})
