import assert from 'node:assert/strict'
import test from 'node:test'
import { SlimeError } from '../src/errors.js'
import {
  createCdpBrowserSession,
  createCdpBrowserLoader,
  createWebContentsBrowserLoader,
} from '../src/parts/browser-adapters.js'
import { apply as applyBrowser } from '../src/plugins/browser-part.js'
import { createBrowserPart } from '../src/parts/browser.js'
import { SlimeRuntime } from '../src/runtime.js'

function expectSlimeError(code, pattern) {
  return (error) => (
    error instanceof SlimeError
    && error.code === code
    && (!pattern || pattern.test(error.message))
  )
}

function createFakeCdpSocket({ page, navigationError = null, evaluate = null } = {}) {
  const instances = []
  class FakeCdpSocket {
    constructor(url) {
      this.url = url
      this.listeners = new Map()
      this.sent = []
      this.closed = false
      instances.push(this)
      queueMicrotask(() => this.emit('open', {}))
    }

    addEventListener(type, listener) {
      const listeners = this.listeners.get(type) ?? []
      listeners.push(listener)
      this.listeners.set(type, listeners)
    }

    removeEventListener(type, listener) {
      const listeners = this.listeners.get(type) ?? []
      this.listeners.set(type, listeners.filter((item) => item !== listener))
    }

    emit(type, event) {
      for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event)
    }

    respond(message, result) {
      queueMicrotask(() => this.emit('message', {
        data: JSON.stringify({
          id: message.id,
          result,
          ...(message.sessionId === undefined ? {} : { sessionId: message.sessionId }),
        }),
      }))
    }

    emitEvent(message, method, params = {}) {
      queueMicrotask(() => this.emit('message', {
        data: JSON.stringify({
          method,
          params,
          ...(message.sessionId === undefined ? {} : { sessionId: message.sessionId }),
        }),
      }))
    }

    send(raw) {
      const message = JSON.parse(raw)
      this.sent.push(message)
      if (message.method === 'Target.createTarget') {
        this.respond(message, { targetId: 'target-1' })
        return
      }
      if (message.method === 'Target.attachToTarget') {
        this.respond(message, { sessionId: 'session-1' })
        return
      }
      if (message.method === 'Target.closeTarget') {
        this.respond(message, { success: true })
        return
      }
      if (message.method === 'Page.enable' || message.method === 'Runtime.enable') {
        this.respond(message, {})
        return
      }
      if (message.method === 'Page.navigate') {
        if (navigationError) {
          this.respond(message, { frameId: 'frame-1', errorText: navigationError })
          return
        }
        this.respond(message, { frameId: 'frame-1', loaderId: 'loader-1' })
        this.emitEvent(message, 'Page.loadEventFired', { timestamp: 1 })
        return
      }
      if (message.method === 'Runtime.evaluate') {
        const outcome = typeof evaluate === 'function'
          ? evaluate(message.params.expression, message)
          : null
        if (outcome && outcome.emitLoad === true) {
          this.emitEvent(message, 'Page.loadEventFired', { timestamp: 2 })
        }
        this.respond(message, {
          result: {
            type: 'object',
            value: outcome && Object.prototype.hasOwnProperty.call(outcome, 'value')
              ? outcome.value
              : page,
          },
        })
        return
      }
      this.respond(message, {})
    }

    close() {
      if (this.closed) return
      this.closed = true
      queueMicrotask(() => this.emit('close', {}))
    }
  }
  return { WebSocketImpl: FakeCdpSocket, instances }
}

test('WebContents loader creates a sandboxed page, extracts semantics, and destroys it', async () => {
  const calls = []
  let destroyed = false
  const loader = createWebContentsBrowserLoader({
    timeoutMs: 1000,
    createWebContents(url, options) {
      calls.push({ type: 'create', url, options })
      return {
        async loadURL(value) {
          calls.push({ type: 'load', value })
        },
        async executeJavaScript(script, userGesture) {
          calls.push({ type: 'execute', script, userGesture })
          return {
            url: 'https://example.test/final',
            title: 'WebContents page',
            text: 'Loaded through a real WebContents adapter.',
            links: [{ text: 'Docs', href: '/docs' }],
          }
        },
        getURL() {
          return 'https://example.test/final'
        },
        destroy() {
          destroyed = true
        },
      }
    },
  })

  const page = await loader('https://example.test/start')
  assert.equal(calls[0].type, 'create')
  assert.equal(calls[0].url, 'https://example.test/start')
  assert.deepEqual(calls[0].options, {
    show: false,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
  })
  assert.deepEqual(calls[1], { type: 'load', value: 'https://example.test/start' })
  assert.equal(calls[2].type, 'execute')
  assert.equal(calls[2].userGesture, true)
  assert.match(calls[2].script, /document\.querySelectorAll/)
  assert.equal(page.url, 'https://example.test/final')
  assert.equal(page.title, 'WebContents page')
  assert.deepEqual(page.links, [{ text: 'Docs', href: 'https://example.test/docs' }])
  assert.equal(destroyed, true)
})

test('WebContents loader destroys the page and reports unavailable on load failure', async () => {
  let destroyed = false
  const loader = createWebContentsBrowserLoader({
    timeoutMs: 1000,
    createWebContents() {
      return {
        async loadURL() {
          throw new Error('navigation crashed')
        },
        async executeJavaScript() {
          return {}
        },
        destroy() {
          destroyed = true
        },
      }
    },
  })

  await assert.rejects(
    loader('https://example.test/fail'),
    expectSlimeError('unavailable', /navigation crashed/),
  )
  assert.equal(destroyed, true)
})

test('WebContents loader times out a hanging page and still destroys it', async () => {
  let destroyed = false
  const loader = createWebContentsBrowserLoader({
    timeoutMs: 20,
    createWebContents() {
      return {
        loadURL() {
          return new Promise(() => {})
        },
        async executeJavaScript() {
          return {}
        },
        destroy() {
          destroyed = true
        },
      }
    },
  })

  await assert.rejects(
    loader('https://example.test/hang'),
    expectSlimeError('unavailable', /timed out/),
  )
  assert.equal(destroyed, true)
})

test('CDP browser loader creates a temporary target, extracts a page, and closes it', async () => {
  const { WebSocketImpl, instances } = createFakeCdpSocket({
    page: {
      url: 'https://example.test/final',
      title: 'CDP page',
      text: 'Loaded through Chromium DevTools Protocol.',
      links: [{ text: 'Guide', href: 'https://example.test/guide' }],
    },
  })
  const loader = createCdpBrowserLoader({
    endpoint: 'ws://127.0.0.1:9222/devtools/browser/test',
    WebSocketImpl,
    timeoutMs: 1000,
  })

  const page = await loader('https://example.test/start')
  assert.equal(page.url, 'https://example.test/final')
  assert.equal(page.title, 'CDP page')
  assert.deepEqual(page.links, [{ text: 'Guide', href: 'https://example.test/guide' }])

  const socket = instances[0]
  assert.deepEqual(socket.sent.map((message) => message.method), [
    'Target.createTarget',
    'Target.attachToTarget',
    'Page.enable',
    'Runtime.enable',
    'Page.navigate',
    'Runtime.evaluate',
    'Target.closeTarget',
  ])
  assert.equal(socket.sent[2].sessionId, 'session-1')
  assert.equal(socket.sent[3].sessionId, 'session-1')
  assert.equal(socket.sent[4].sessionId, 'session-1')
  assert.equal(socket.sent[5].sessionId, 'session-1')
  assert.equal(socket.closed, true)
})

test('CDP page loader reuses a page target and fails closed on navigation errors', async () => {
  const { WebSocketImpl, instances } = createFakeCdpSocket({
    navigationError: 'net::ERR_NAME_NOT_RESOLVED',
  })
  const loader = createCdpBrowserLoader({
    endpoint: 'ws://127.0.0.1:9222/devtools/page/page-1',
    WebSocketImpl,
    timeoutMs: 1000,
  })

  await assert.rejects(
    loader('https://missing.test/'),
    expectSlimeError('unavailable', /ERR_NAME_NOT_RESOLVED/),
  )
  const socket = instances[0]
  assert.deepEqual(socket.sent.map((message) => message.method), [
    'Page.enable',
    'Runtime.enable',
    'Page.navigate',
  ])
  assert.equal(socket.sent.every((message) => message.sessionId === undefined), true)
  assert.equal(socket.closed, true)
})

test('CDP loader discovers a browser WebSocket from an HTTP endpoint', async () => {
  const fetched = []
  const { WebSocketImpl, instances } = createFakeCdpSocket({
    page: {
      url: 'https://example.test/discovered',
      title: 'Discovered page',
      text: 'CDP endpoint discovery works.',
      links: [],
    },
  })
  const loader = createCdpBrowserLoader({
    endpoint: 'http://127.0.0.1:9222',
    WebSocketImpl,
    timeoutMs: 1000,
    fetchImpl: async (url) => {
      fetched.push(url)
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/discovered',
          }
        },
      }
    },
  })

  const page = await loader('https://example.test/start')
  assert.equal(page.title, 'Discovered page')
  assert.deepEqual(fetched, ['http://127.0.0.1:9222/json/version'])
  assert.equal(instances[0].url, 'ws://127.0.0.1:9222/devtools/browser/discovered')
})

test('browser plugin rejects unknown adapter names', () => {
  assert.throws(
    () => applyBrowser({}, { adapter: 'unknown' }),
    expectSlimeError('validation_failed', /Unsupported browser adapter/),
  )
})

test('browser plugin wires the CDP adapter into a registered browser part', async () => {
  const { WebSocketImpl } = createFakeCdpSocket({
    page: {
      url: 'https://example.test/final',
      title: 'Plugin CDP page',
      text: 'The browser part uses the configured CDP loader.',
      links: [],
    },
  })
  const runtime = new SlimeRuntime()
  applyBrowser({
    slime: runtime,
    effect(callback) {
      return callback()
    },
  }, {
    adapter: 'cdp',
    cdp: {
      endpoint: 'ws://127.0.0.1:9222/devtools/page/page-1',
      WebSocketImpl,
      timeoutMs: 1000,
    },
  })

  const opened = await runtime.invoke(
    'browser.open_url',
    { url: 'https://example.test/start' },
    {
      grants: ['browser.read', 'browser.navigate'],
      idempotencyKey: 'plugin-cdp-open-1',
    },
  )
  assert.equal(opened.result.title, 'Plugin CDP page')
  assert.equal(opened.result.url, 'https://example.test/final')
})

test('CDP browser sessions execute generic fill, select, and form submission by semantic element ids', async () => {
  const actions = []
  let submitted = false
  const formPage = {
    url: 'https://example.test/login',
    title: 'Sign in',
    text: 'Generic CDP form.',
    links: [],
    forms: [{
      id: 'form_001',
      action: 'https://example.test/session',
      method: 'post',
      enctype: 'application/x-www-form-urlencoded',
    }],
    elements: [
      {
        id: 'el_001',
        role: 'textbox',
        type: 'email',
        name: 'Email',
        fieldName: 'email',
        value: '',
        formId: 'form_001',
      },
      {
        id: 'el_002',
        role: 'combobox',
        type: 'select',
        name: 'Role',
        fieldName: 'role',
        formId: 'form_001',
        options: [
          { value: 'reader', label: 'Reader', selected: true },
          { value: 'editor', label: 'Editor', selected: false },
        ],
      },
      {
        id: 'el_003',
        role: 'checkbox',
        type: 'checkbox',
        name: 'Remember me',
        fieldName: 'remember',
        value: 'on',
        checked: false,
        formId: 'form_001',
      },
    ],
  }
  const accountPage = {
    url: 'https://example.test/account',
    title: 'Account',
    text: 'Signed in through CDP.',
    links: [],
    elements: [],
    forms: [],
  }
  const { WebSocketImpl } = createFakeCdpSocket({
    page: formPage,
    evaluate(expression) {
      if (expression.includes('action:"extract"') || expression.includes('"action":"extract"')) {
        return { value: submitted ? accountPage : formPage }
      }
      const start = expression.lastIndexOf('})(') + 3
      const payload = start >= 3 ? JSON.parse(expression.slice(start, -1)) : null
      if (!payload || !payload.action || payload.action === 'extract') return { value: formPage }
      actions.push(payload)
      if (payload.action === 'submit') {
        submitted = true
        return { value: { ok: true }, emitLoad: true }
      }
      return { value: { ok: true } }
    },
  })
  const session = createCdpBrowserSession({
    endpoint: 'ws://127.0.0.1:9222/devtools/browser/test',
    WebSocketImpl,
    timeoutMs: 1000,
    settleMs: 10,
  })
  const runtime = new SlimeRuntime()
  runtime.register(createBrowserPart({ session }))
  const commandContext = (key, approval = false) => ({
    grants: ['browser.read', 'browser.navigate'],
    idempotencyKey: key,
    ...(approval ? { approvalRefs: ['approval-cdp'] } : {}),
  })

  const opened = await runtime.invoke(
    'browser.open_url',
    { url: 'https://example.test/login' },
    commandContext('cdp-open'),
  )
  assert.equal(opened.result.title, 'Sign in')

  await runtime.invoke(
    'browser.fill',
    { elementId: 'el_001', value: 'alice@example.test' },
    commandContext('cdp-fill'),
  )
  await runtime.invoke(
    'browser.select_option',
    { elementId: 'el_002', value: 'editor' },
    commandContext('cdp-select'),
  )
  const clicked = await runtime.invoke(
    'browser.click',
    { elementId: 'el_003' },
    commandContext('cdp-click', true),
  )
  assert.equal(clicked.result.action, 'toggle')
  assert.equal(clicked.result.navigated, false)
  const submittedResult = await runtime.invoke(
    'browser.submit_form',
    { formId: 'form_001' },
    commandContext('cdp-submit', true),
  )

  assert.equal(submittedResult.result.navigated, true)
  assert.equal(submittedResult.result.url, 'https://example.test/account')
  assert.deepEqual(actions.map((action) => action.action), ['fill', 'select', 'click', 'submit'])
  assert.equal(actions[0].elementId, 'el_001')
  assert.equal(actions[0].value, 'alice@example.test')
  assert.equal(actions[1].elementId, 'el_002')
  assert.deepEqual(actions[1].values, ['editor'])
  assert.equal(actions[2].elementId, 'el_003')
  assert.equal(actions[3].formId, 'form_001')
  assert.equal(actions.every((action) => !JSON.stringify(action).includes('selector')), true)

  const finalPage = await runtime.invoke(
    'browser.read_page',
    {},
    { grants: ['browser.read'] },
  )
  assert.equal(finalPage.result.title, 'Account')
  await session.close()
})
