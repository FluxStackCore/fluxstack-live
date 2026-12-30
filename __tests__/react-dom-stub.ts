// O mínimo de DOM para o react-dom montar componentes que não desenham nada (sem jsdom).
import { vi } from 'vitest'

export function stubDom(): void {
  const doc = {
    nodeType: 9,
    readyState: 'complete',
    addEventListener() {},
    removeEventListener() {},
    activeElement: null,
  }
  vi.stubGlobal('document', doc)
  vi.stubGlobal('window', {
    document: doc,
    event: undefined,
    HTMLIFrameElement: class {},
    addEventListener() {},
    removeEventListener() {},
  })
}

export function container(): Element {
  const node = {
    nodeType: 1,
    nodeName: 'DIV',
    tagName: 'DIV',
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    ownerDocument: document,
    addEventListener() {},
    removeEventListener() {},
    textContent: '',
  }
  return node as unknown as Element
}
