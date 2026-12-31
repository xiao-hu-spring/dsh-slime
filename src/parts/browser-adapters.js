import { SlimeError } from '../errors.js'
import { normalizeBrowserPage, normalizeBrowserUrl } from './browser.js'

const DEFAULT_TIMEOUT_MS = 15000
const MAX_CDP_MESSAGE_LENGTH = 8 * 1024 * 1024
const CDP_MODES = new Set(['auto', 'browser', 'page'])

const WEB_CONTENTS_OPTIONS = Object.freeze({
  show: false,
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
})

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function normalizeTimeout(timeoutMs) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) {
    throw new SlimeError('validation_failed', 'Browser adapter timeoutMs must be an integer between 1 and 120000')
  }
  return timeoutMs
}

function withTimeout(value, timeoutMs, message) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new SlimeError('unavailable', message)), timeoutMs)
  })
  return Promise.race([Promise.resolve(value), timeout]).finally(() => clearTimeout(timer))
}

function parsePageResult(value, source) {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch (error) {
    throw new SlimeError(
      'unavailable',
      `${source} returned an invalid semantic page payload: ${errorMessage(error)}`,
    )
  }
}

function normalizeSemanticPage(value, fallbackUrl, source) {
  const page = parsePageResult(value, source)
  try {
    return normalizeBrowserPage(page, fallbackUrl)
  } catch (error) {
    throw new SlimeError(
      'unavailable',
      `${source} returned an invalid semantic page: ${errorMessage(error)}`,
    )
  }
}

function semanticPageOperation(options = {}) {
  const collapse = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
  const action = options && typeof options.action === 'string' ? options.action : 'extract'
  const body = document.body
  const bodyText = body ? (body.innerText || body.textContent || '') : ''
  const formElements = Array.from(document.forms || []).slice(0, 100)
  const formIds = new Map()
  const forms = formElements.map((form, index) => {
    const id = `form_${String(index + 1).padStart(3, '0')}`
    formIds.set(form, id)
    return {
      id,
      action: form.action || location.href,
      method: (form.getAttribute('method') || 'get').toLowerCase(),
      enctype: (form.getAttribute('enctype') || 'application/x-www-form-urlencoded').toLowerCase(),
      ...(form.getAttribute('name') ? { name: form.getAttribute('name').slice(0, 200) } : {}),
    }
  })

  function buildSnapshot() {
    const hiddenFields = []
    const links = []
    const elements = []
    const entries = []
    const controls = document.querySelectorAll('a[href], button, input, textarea, select')
    for (let index = 0; index < controls.length && elements.length < 500; index += 1) {
      const control = controls[index]
      const tag = control.tagName.toLowerCase()
      const formId = control.form ? formIds.get(control.form) : undefined
      const fieldName = control.getAttribute('name') || undefined
      const inputType = tag === 'input'
        ? (control.getAttribute('type') || 'text').toLowerCase()
        : tag === 'button'
          ? (control.getAttribute('type') || (formId ? 'submit' : 'button')).toLowerCase()
          : tag
      if (tag === 'input' && inputType === 'hidden') {
        if (formId && fieldName && hiddenFields.length < 500) {
          hiddenFields.push({ formId, name: fieldName.slice(0, 200), value: String(control.value ?? '') })
        }
        continue
      }
      const visibleText = collapse(control.innerText || control.textContent || '').slice(0, 200)
      const labelText = control.labels && control.labels.length > 0
        ? collapse(control.labels[0].innerText || control.labels[0].textContent || '')
        : ''
      const fallback = tag === 'button' || ['submit', 'button', 'reset', 'image'].includes(inputType)
        ? (control.getAttribute('value') || inputType || 'Button')
        : `${tag} ${inputType}`
      const name = collapse(
        labelText
        || control.getAttribute('aria-label')
        || control.getAttribute('placeholder')
        || fieldName
        || control.getAttribute('title')
        || visibleText
        || fallback,
      ).slice(0, 200)
      const base = {
        id: `el_${String(elements.length + 1).padStart(3, '0')}`,
        name,
        ...(fieldName ? { fieldName: fieldName.slice(0, 200) } : {}),
        ...(formId ? { formId } : {}),
      }
      let descriptor
      if (tag === 'a') {
        if (!/^https?:/i.test(control.href)) continue
        descriptor = { ...base, role: 'link', href: control.href }
        if (links.length < 200) {
          links.push({ text: visibleText || name, href: control.href })
        }
      } else if (tag === 'button') {
        descriptor = {
          ...base,
          role: 'button',
          type: inputType,
          ...(control.getAttribute('value') ? { value: control.getAttribute('value') } : {}),
          ...(control.disabled ? { disabled: true } : {}),
        }
      } else if (tag === 'input') {
        const isButton = ['submit', 'button', 'reset', 'image'].includes(inputType)
        const role = isButton
          ? 'button'
          : inputType === 'checkbox'
            ? 'checkbox'
            : inputType === 'radio'
              ? 'radio'
              : inputType === 'file'
                ? 'file'
                : inputType === 'password'
                  ? 'password'
                  : 'textbox'
        descriptor = {
          ...base,
          role,
          type: inputType,
        }
        if (role === 'password') {
          descriptor.sensitive = true
        } else if (role === 'checkbox' || role === 'radio') {
          descriptor.value = String(control.getAttribute('value') ?? 'on')
          descriptor.checked = control.checked === true
        } else if (role !== 'file' && control.value !== '') {
          descriptor.value = String(control.value).slice(0, 100000)
        }
        if (control.disabled) descriptor.disabled = true
        if (control.readOnly && role === 'textbox') descriptor.readonly = true
        if (control.required) descriptor.required = true
      } else if (tag === 'textarea') {
        descriptor = {
          ...base,
          role: 'textbox',
          type: 'textarea',
          multiline: true,
          value: String(control.value ?? '').slice(0, 100000),
          ...(control.disabled ? { disabled: true } : {}),
          ...(control.readOnly ? { readonly: true } : {}),
          ...(control.required ? { required: true } : {}),
        }
      } else {
        descriptor = {
          ...base,
          role: 'combobox',
          type: 'select',
          options: Array.from(control.options || []).slice(0, 200).map((option) => ({
            value: String(option.value ?? option.text ?? ''),
            label: collapse(option.textContent || ''),
            selected: option.selected === true,
          })),
          ...(control.multiple ? { multiple: true } : {}),
          ...(control.disabled ? { disabled: true } : {}),
          ...(control.required ? { required: true } : {}),
        }
      }
      elements.push(descriptor)
      entries.push({ control, descriptor })
    }
    return { hiddenFields, links, elements, entries }
  }

  const snapshot = buildSnapshot()
  if (action === 'extract') {
    return {
      url: location.href,
      title: collapse(document.title) || location.href,
      text: collapse(bodyText).slice(0, 200000),
      links: snapshot.links,
      elements: snapshot.elements,
      forms,
      hiddenFields: snapshot.hiddenFields,
    }
  }

  function findEntry(elementId) {
    const entry = snapshot.entries.find((item) => item.descriptor.id === elementId)
    if (!entry) return { ok: false, error: 'element_not_found' }
    if (options.role && entry.descriptor.role !== options.role) {
      return { ok: false, error: 'element_changed' }
    }
    if (options.fieldName !== undefined && entry.descriptor.fieldName !== options.fieldName) {
      return { ok: false, error: 'element_changed' }
    }
    return { ok: true, entry }
  }

  if (action === 'fill') {
    const found = findEntry(options.elementId)
    if (!found.ok) return found
    const control = found.entry.control
    if (control.disabled || control.readOnly) return { ok: false, error: 'element_not_editable' }
    control.value = String(options.value ?? '')
    control.dispatchEvent(new Event('input', { bubbles: true }))
    control.dispatchEvent(new Event('change', { bubbles: true }))
    return { ok: true }
  }

  if (action === 'select') {
    const found = findEntry(options.elementId)
    if (!found.ok) return found
    const control = found.entry.control
    if (control.disabled) return { ok: false, error: 'element_disabled' }
    const values = Array.isArray(options.values) ? options.values.map(String) : []
    for (const option of Array.from(control.options || [])) {
      option.selected = values.includes(String(option.value))
    }
    control.dispatchEvent(new Event('input', { bubbles: true }))
    control.dispatchEvent(new Event('change', { bubbles: true }))
    return { ok: true }
  }

  if (action === 'click') {
    const found = findEntry(options.elementId)
    if (!found.ok) return found
    const control = found.entry.control
    if (control.disabled) return { ok: false, error: 'element_disabled' }
    control.click()
    return { ok: true }
  }

  if (action === 'submit') {
    let form
    if (typeof options.formId === 'string' && /^form_\d+$/.test(options.formId)) {
      const index = Number.parseInt(options.formId.slice(5), 10) - 1
      form = formElements[index]
    }
    let submitter = null
    if (options.submitterElementId) {
      const found = findEntry(options.submitterElementId)
      if (!found.ok) return found
      submitter = found.entry.control
      if (!form) form = submitter.form || null
    }
    if (!form) return { ok: false, error: 'form_not_found' }
    if (typeof form.requestSubmit === 'function') {
      if (submitter) form.requestSubmit(submitter)
      else form.requestSubmit()
    } else {
      form.submit()
    }
    return { ok: true }
  }

  return { ok: false, error: 'unsupported_action' }
}

const EXTRACT_PAGE_SCRIPT = `(${semanticPageOperation.toString()})({action:"extract"})`

function semanticActionScript(options) {
  return `(${semanticPageOperation.toString()})(${JSON.stringify(options)})`
}

function disposeWebContents(webContents) {
  for (const method of ['destroy', 'close', 'stop']) {
    if (typeof webContents[method] === 'function') {
      try {
        webContents[method]()
      } catch {
        // Cleanup must not hide the original load result or error.
      }
      return
    }
  }
}

export function createWebContentsBrowserLoader({
  createWebContents,
  destroyWebContents = disposeWebContents,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (typeof createWebContents !== 'function') {
    throw new SlimeError('validation_failed', 'WebContents loader requires a createWebContents function')
  }
  if (typeof destroyWebContents !== 'function') {
    throw new SlimeError('validation_failed', 'WebContents loader destroyWebContents must be a function')
  }
  normalizeTimeout(timeoutMs)

  return async function loadWebContentsPage(rawUrl) {
    const url = normalizeBrowserUrl(rawUrl)
    let webContents
    try {
      webContents = await withTimeout(
        Promise.resolve().then(() => createWebContents(url, WEB_CONTENTS_OPTIONS)),
        timeoutMs,
        `WebContents timed out creating a page for ${url}`,
      )
      if (
        !webContents
        || typeof webContents.loadURL !== 'function'
        || typeof webContents.executeJavaScript !== 'function'
      ) {
        throw new SlimeError(
          'unavailable',
          'WebContents factory must return loadURL and executeJavaScript methods',
        )
      }

      await withTimeout(
        Promise.resolve(webContents.loadURL(url)),
        timeoutMs,
        `WebContents timed out loading ${url}`,
      )
      const rawPage = await withTimeout(
        Promise.resolve(webContents.executeJavaScript(EXTRACT_PAGE_SCRIPT, true)),
        timeoutMs,
        `WebContents timed out reading ${url}`,
      )
      const fallbackUrl = typeof webContents.getURL === 'function'
        ? webContents.getURL()
        : url
      return normalizeSemanticPage(rawPage, fallbackUrl || url, 'WebContents')
    } catch (error) {
      if (error instanceof SlimeError) throw error
      throw new SlimeError(
        'unavailable',
        `WebContents failed to load ${url}: ${errorMessage(error)}`,
      )
    } finally {
      if (webContents) {
        try {
          await Promise.resolve(destroyWebContents(webContents))
        } catch {
          // Cleanup must not hide the original load result or error.
        }
      }
    }
  }
}

function decodeSocketData(data) {
  if (typeof data === 'string') return data
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data))
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data)
  return String(data)
}

class CdpConnection {
  constructor(WebSocketImpl, url, timeoutMs) {
    this.WebSocketImpl = WebSocketImpl
    this.url = url
    this.timeoutMs = timeoutMs
    this.socket = null
    this.nextId = 1
    this.pending = new Map()
    this.waiters = new Set()
    this.closed = false
  }

  async open() {
    let socket
    try {
      socket = new this.WebSocketImpl(this.url)
    } catch (error) {
      throw new SlimeError(
        'unavailable',
        `CDP failed to connect to ${this.url}: ${errorMessage(error)}`,
      )
    }
    if (
      !socket
      || typeof socket.addEventListener !== 'function'
      || typeof socket.send !== 'function'
      || typeof socket.close !== 'function'
    ) {
      throw new SlimeError('unavailable', 'CDP WebSocket implementation is invalid')
    }
    this.socket = socket

    await new Promise((resolve, reject) => {
      let settled = false
      let timer
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        socket.removeEventListener?.('open', onOpen)
        socket.removeEventListener?.('error', onError)
        socket.removeEventListener?.('close', onClose)
      }
      const finish = (callback, value) => {
        if (settled) return
        settled = true
        cleanup()
        callback(value)
      }
      const onOpen = () => finish(resolve)
      const onError = (event) => finish(
        reject,
        new SlimeError(
          'unavailable',
          `CDP failed to connect to ${this.url}${event?.message ? `: ${event.message}` : ''}`,
        ),
      )
      const onClose = () => finish(
        reject,
        new SlimeError('unavailable', `CDP connection closed before open: ${this.url}`),
      )
      timer = setTimeout(() => {
        finish(reject, new SlimeError('unavailable', `CDP connection timed out: ${this.url}`))
        try {
          socket.close()
        } catch {
          // The socket may already be closed.
        }
      }, this.timeoutMs)
      socket.addEventListener('open', onOpen)
      socket.addEventListener('error', onError)
      socket.addEventListener('close', onClose)
    }).catch((error) => {
      this.closed = true
      this.socket = null
      try {
        socket.close()
      } catch {
        // The socket may already be closed.
      }
      throw error
    })

    socket.addEventListener('message', (event) => this._onMessage(event))
    socket.addEventListener('close', () => this._fail(
      new SlimeError('unavailable', `CDP connection closed: ${this.url}`),
    ))
    socket.addEventListener('error', () => this._fail(
      new SlimeError('unavailable', `CDP connection failed: ${this.url}`),
    ))
  }

  send(method, params = {}, { sessionId, timeoutMs = this.timeoutMs } = {}) {
    if (this.closed || !this.socket) {
      return Promise.reject(new SlimeError('unavailable', `CDP connection is closed: ${this.url}`))
    }
    const id = this.nextId
    this.nextId += 1
    const message = {
      id,
      method,
      params,
      ...(sessionId === undefined ? {} : { sessionId }),
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new SlimeError('unavailable', `CDP ${method} timed out: ${this.url}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, method })
      try {
        this.socket.send(JSON.stringify(message))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new SlimeError(
          'unavailable',
          `CDP failed to send ${method}: ${errorMessage(error)}`,
        ))
      }
    })
  }

  waitForEvent(method, { sessionId, timeoutMs = this.timeoutMs, predicate } = {}) {
    let waiter
    let timer
    const promise = new Promise((resolve, reject) => {
      waiter = {
        method,
        sessionId,
        predicate,
        finish: (params) => {
          if (!this.waiters.delete(waiter)) return
          clearTimeout(timer)
          resolve(params)
        },
        cancel: () => {
          if (!this.waiters.delete(waiter)) return
          clearTimeout(timer)
          resolve(null)
        },
        reject: (error) => {
          if (!this.waiters.delete(waiter)) return
          clearTimeout(timer)
          reject(error)
        },
      }
      this.waiters.add(waiter)
      timer = setTimeout(() => {
        waiter.reject(new SlimeError('unavailable', `CDP event ${method} timed out: ${this.url}`))
      }, timeoutMs)
    })
    return {
      promise,
      cancel: () => waiter?.cancel(),
    }
  }

  close() {
    this._fail(new SlimeError('unavailable', `CDP connection closed: ${this.url}`))
  }

  _fail(error) {
    if (this.closed) return
    this.closed = true
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    for (const waiter of [...this.waiters]) waiter.reject(error)
    const socket = this.socket
    this.socket = null
    try {
      socket?.close()
    } catch {
      // The socket may already be closed.
    }
  }

  _onMessage(event) {
    let raw
    try {
      raw = decodeSocketData(event.data)
    } catch (error) {
      this._fail(new SlimeError('unavailable', `CDP returned unreadable data: ${errorMessage(error)}`))
      return
    }
    if (raw.length > MAX_CDP_MESSAGE_LENGTH) {
      this._fail(new SlimeError('unavailable', 'CDP message exceeded the size limit'))
      return
    }
    let message
    try {
      message = JSON.parse(raw)
    } catch (error) {
      this._fail(new SlimeError('unavailable', `CDP returned invalid JSON: ${errorMessage(error)}`))
      return
    }
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.error) {
        pending.reject(new SlimeError(
          'unavailable',
          `CDP ${pending.method} failed: ${message.error.message ?? 'unknown error'}`,
          { code: message.error.code, data: message.error.data },
        ))
      } else {
        pending.resolve(message.result ?? {})
      }
      return
    }
    if (typeof message.method !== 'string') return
    for (const waiter of [...this.waiters]) {
      if (waiter.method !== message.method) continue
      if (waiter.sessionId !== undefined && waiter.sessionId !== message.sessionId) continue
      if (waiter.predicate && !waiter.predicate(message.params ?? {})) continue
      waiter.finish(message.params ?? {})
    }
  }
}

async function resolveCdpEndpoint(endpoint, { mode, fetchImpl, timeoutMs }) {
  if (typeof endpoint !== 'string' || endpoint.trim().length === 0) {
    throw new SlimeError('validation_failed', 'CDP loader requires a non-empty endpoint')
  }
  if (!CDP_MODES.has(mode)) {
    throw new SlimeError('validation_failed', 'CDP mode must be auto, browser, or page')
  }
  const value = endpoint.trim()

  if (/^https?:\/\//i.test(value)) {
    if (mode === 'page') {
      throw new SlimeError(
        'validation_failed',
        'HTTP CDP endpoints resolve to a browser target; pass a page WebSocket URL for page mode',
      )
    }
    if (typeof fetchImpl !== 'function') {
      throw new SlimeError('unavailable', 'No fetch implementation is available for CDP discovery')
    }
    let versionUrl
    try {
      versionUrl = new URL(value)
    } catch {
      throw new SlimeError('validation_failed', `Invalid CDP endpoint: ${endpoint}`)
    }
    if (!/\/json\/version$/.test(versionUrl.pathname)) {
      versionUrl.pathname = '/json/version'
    }
    let response
    try {
      response = await withTimeout(
        fetchImpl(versionUrl.href, { headers: { accept: 'application/json' } }),
        timeoutMs,
        `CDP discovery timed out: ${versionUrl.href}`,
      )
    } catch (error) {
      if (error instanceof SlimeError) throw error
      throw new SlimeError(
        'unavailable',
        `CDP discovery failed for ${versionUrl.href}: ${errorMessage(error)}`,
      )
    }
    if (!response || response.ok === false) {
      throw new SlimeError(
        'unavailable',
        `CDP discovery failed for ${versionUrl.href}: HTTP ${response?.status ?? 'unknown'}`,
      )
    }
    let body
    try {
      body = await withTimeout(
        response.json(),
        timeoutMs,
        `CDP discovery response timed out: ${versionUrl.href}`,
      )
    } catch (error) {
      if (error instanceof SlimeError) throw error
      throw new SlimeError(
        'unavailable',
        `CDP discovery returned invalid JSON: ${errorMessage(error)}`,
      )
    }
    const wsUrl = body?.webSocketDebuggerUrl
    if (typeof wsUrl !== 'string' || !/^wss?:\/\//i.test(wsUrl)) {
      throw new SlimeError('unavailable', 'CDP discovery response did not include a WebSocket URL')
    }
    return { wsUrl, mode: 'browser' }
  }

  if (!/^wss?:\/\//i.test(value)) {
    throw new SlimeError('validation_failed', 'CDP endpoint must be an http(s) or ws(s) URL')
  }
  let resolvedMode = mode
  if (resolvedMode === 'auto') {
    let pathname
    try {
      pathname = new URL(value).pathname
    } catch {
      throw new SlimeError('validation_failed', `Invalid CDP endpoint: ${endpoint}`)
    }
    resolvedMode = pathname.includes('/devtools/page/') ? 'page' : 'browser'
  }
  return { wsUrl: value, mode: resolvedMode }
}

async function loadPageInSession(connection, url, sessionId, timeoutMs) {
  const session = sessionId === undefined ? {} : { sessionId }
  await connection.send('Page.enable', {}, { ...session, timeoutMs })
  await connection.send('Runtime.enable', {}, { ...session, timeoutMs })

  const loadWaiter = connection.waitForEvent('Page.loadEventFired', { ...session, timeoutMs })
  try {
    const navigation = await connection.send('Page.navigate', { url }, { ...session, timeoutMs })
    if (navigation?.errorText) {
      throw new SlimeError('unavailable', `CDP failed to load ${url}: ${navigation.errorText}`)
    }
    await loadWaiter.promise
  } finally {
    loadWaiter.cancel()
  }

  const evaluation = await connection.send('Runtime.evaluate', {
    expression: EXTRACT_PAGE_SCRIPT,
    returnByValue: true,
    awaitPromise: true,
  }, { ...session, timeoutMs })
  if (evaluation?.exceptionDetails) {
    const description = evaluation.exceptionDetails.exception?.description
      ?? evaluation.exceptionDetails.text
      ?? 'unknown browser exception'
    throw new SlimeError('unavailable', `CDP failed to extract ${url}: ${description}`)
  }
  return normalizeSemanticPage(evaluation?.result?.value, url, 'CDP')
}

async function loadViaCdp({
  wsUrl,
  mode,
  url,
  WebSocketImpl,
  timeoutMs,
  targetId,
}) {
  const connection = new CdpConnection(WebSocketImpl, wsUrl, timeoutMs)
  await connection.open()
  try {
    if (mode === 'browser') {
      let target = targetId
      let temporary = false
      if (target === undefined) {
        const created = await connection.send('Target.createTarget', { url: 'about:blank' }, { timeoutMs })
        if (typeof created?.targetId !== 'string' || created.targetId.length === 0) {
          throw new SlimeError('unavailable', 'CDP did not return a targetId')
        }
        target = created.targetId
        temporary = true
      }
      try {
        const attached = await connection.send(
          'Target.attachToTarget',
          { targetId: target, flatten: true },
          { timeoutMs },
        )
        if (typeof attached?.sessionId !== 'string' || attached.sessionId.length === 0) {
          throw new SlimeError('unavailable', 'CDP did not return an attached sessionId')
        }
        return await loadPageInSession(connection, url, attached.sessionId, timeoutMs)
      } finally {
        if (temporary) {
          try {
            await connection.send(
              'Target.closeTarget',
              { targetId: target },
              { timeoutMs: Math.min(timeoutMs, 2000) },
            )
          } catch {
            // Closing a temporary target is best-effort cleanup.
          }
        }
      }
    }
    return await loadPageInSession(connection, url, undefined, timeoutMs)
  } finally {
    connection.close()
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function mapActionError(error) {
  const code = error === 'element_not_found'
    ? 'not_found'
    : ['element_changed', 'element_not_editable', 'element_disabled', 'form_not_found', 'unsupported_action'].includes(error)
      ? 'precondition_failed'
      : 'unavailable'
  return new SlimeError(code, `CDP semantic action failed: ${error}`)
}

export function createCdpBrowserSession({
  endpoint,
  mode = 'auto',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  targetId,
  settleMs = 1500,
} = {}) {
  if (typeof WebSocketImpl !== 'function') {
    throw new SlimeError('unavailable', 'No WebSocket implementation is available for the CDP session')
  }
  if (targetId !== undefined && (typeof targetId !== 'string' || targetId.length === 0)) {
    throw new SlimeError('validation_failed', 'CDP targetId must be a non-empty string')
  }
  if (!Number.isInteger(settleMs) || settleMs < 0 || settleMs > 10000) {
    throw new SlimeError('validation_failed', 'CDP settleMs must be an integer between 0 and 10000')
  }
  normalizeTimeout(timeoutMs)

  let connectionPromise = null
  let configuredTargetUsed = false
  let closed = false
  const tabs = new Map()

  async function getConnection() {
    if (closed) {
      throw new SlimeError('unavailable', 'CDP browser session is closed')
    }
    if (!connectionPromise) {
      connectionPromise = (async () => {
        const resolved = await resolveCdpEndpoint(endpoint, { mode, fetchImpl, timeoutMs })
        const connection = new CdpConnection(WebSocketImpl, resolved.wsUrl, timeoutMs)
        await connection.open()
        return { connection, mode: resolved.mode }
      })().catch((error) => {
        connectionPromise = null
        throw error
      })
    }
    return connectionPromise
  }

  async function ensureTab(rawTabId) {
    const key = typeof rawTabId === 'string' && rawTabId.length > 0 ? rawTabId : '__default__'
    const existing = tabs.get(key)
    if (existing) return existing
    const { connection, mode: resolvedMode } = await getConnection()

    if (resolvedMode === 'page') {
      if (tabs.size > 0) {
        throw new SlimeError(
          'precondition_failed',
          'CDP page mode supports one browser tab; use a browser endpoint for multi-tab sessions',
        )
      }
      const state = {
        key,
        sessionId: undefined,
        targetId: null,
        temporary: false,
      }
      tabs.set(key, state)
      return state
    }

    let target = null
    let temporary = false
    if (targetId !== undefined && !configuredTargetUsed) {
      target = targetId
      configuredTargetUsed = true
    } else {
      const created = await connection.send('Target.createTarget', { url: 'about:blank' }, { timeoutMs })
      if (typeof created?.targetId !== 'string' || created.targetId.length === 0) {
        throw new SlimeError('unavailable', 'CDP did not return a targetId')
      }
      target = created.targetId
      temporary = true
    }
    try {
      const attached = await connection.send(
        'Target.attachToTarget',
        { targetId: target, flatten: true },
        { timeoutMs },
      )
      if (typeof attached?.sessionId !== 'string' || attached.sessionId.length === 0) {
        throw new SlimeError('unavailable', 'CDP did not return an attached sessionId')
      }
      const state = {
        key,
        sessionId: attached.sessionId,
        targetId: target,
        temporary,
      }
      tabs.set(key, state)
      return state
    } catch (error) {
      if (temporary) {
        try {
          await connection.send(
            'Target.closeTarget',
            { targetId: target },
            { timeoutMs: Math.min(timeoutMs, 2000) },
          )
        } catch {
          // Best-effort cleanup for a failed target attachment.
        }
      }
      throw error
    }
  }

  async function evaluate(connection, state, expression) {
    const target = state.sessionId === undefined ? {} : { sessionId: state.sessionId }
    const evaluation = await connection.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    }, { ...target, timeoutMs })
    if (evaluation?.exceptionDetails) {
      const description = evaluation.exceptionDetails.exception?.description
        ?? evaluation.exceptionDetails.text
        ?? 'unknown browser exception'
      throw new SlimeError('unavailable', `CDP semantic action failed: ${description}`)
    }
    return evaluation?.result?.value
  }

  async function extractCurrentPage(connection, state, fallbackUrl) {
    const value = await evaluate(connection, state, EXTRACT_PAGE_SCRIPT)
    return normalizeSemanticPage(value, fallbackUrl, 'CDP session')
  }

  async function runAction(connection, state, options) {
    let value
    try {
      value = await evaluate(connection, state, semanticActionScript(options))
    } catch (error) {
      throw error
    }
    if (!isObject(value)) {
      throw new SlimeError('unavailable', 'CDP semantic action returned an invalid result')
    }
    if (value.ok === false) throw mapActionError(value.error)
    return value
  }

  async function runActionAndWaitForNavigation(connection, state, options) {
    const target = state.sessionId === undefined ? {} : { sessionId: state.sessionId }
    const loadWaiter = connection.waitForEvent('Page.loadEventFired', { ...target, timeoutMs })
    let actionError = null
    try {
      await runAction(connection, state, options)
    } catch (error) {
      actionError = error
      if (
        !(error instanceof SlimeError)
        || !/(execution context was destroyed|cannot find context|inspected target navigated)/i.test(error.message)
      ) {
        loadWaiter.cancel()
        throw error
      }
    }
    const navigated = await Promise.race([
      loadWaiter.promise.then(() => true).catch(() => false),
      delay(settleMs).then(() => false),
    ])
    loadWaiter.cancel()
    if (actionError && !navigated) throw actionError
    return { navigated, result: actionError === null }
  }

  async function load(rawUrl, { tabId } = {}) {
    const url = normalizeBrowserUrl(rawUrl)
    const key = typeof tabId === 'string' && tabId.length > 0 ? tabId : '__default__'
    const existed = tabs.has(key)
    const state = await ensureTab(tabId)
    const { connection } = await getConnection()
    try {
      return await loadPageInSession(connection, url, state.sessionId, timeoutMs)
    } catch (error) {
      if (!existed) await closeTab(key)
      throw error
    }
  }

  async function fill({ tabId, element, value } = {}) {
    const state = await ensureTab(tabId)
    const { connection } = await getConnection()
    return runAction(connection, state, {
      action: 'fill',
      elementId: element?.id,
      role: element?.role,
      fieldName: element?.fieldName,
      value,
    })
  }

  async function selectOption({ tabId, element, values } = {}) {
    const state = await ensureTab(tabId)
    const { connection } = await getConnection()
    return runAction(connection, state, {
      action: 'select',
      elementId: element?.id,
      role: element?.role,
      fieldName: element?.fieldName,
      values,
    })
  }

  async function click({ tabId, element, pageUrl } = {}) {
    const state = await ensureTab(tabId)
    const { connection } = await getConnection()
    const options = {
      action: 'click',
      elementId: element?.id,
      role: element?.role,
      fieldName: element?.fieldName,
    }
    if (element?.role === 'checkbox' || element?.role === 'radio') {
      await runAction(connection, state, options)
      return { navigated: false }
    }
    await runActionAndWaitForNavigation(connection, state, options)
    return extractCurrentPage(connection, state, pageUrl)
  }

  async function submitForm({ tabId, formId, submitter, url } = {}) {
    const state = await ensureTab(tabId)
    const { connection } = await getConnection()
    await runActionAndWaitForNavigation(connection, state, {
      action: 'submit',
      formId,
      submitterElementId: submitter
        && (submitter.type === undefined || submitter.type === 'submit')
        ? submitter.elementId
        : undefined,
    })
    return extractCurrentPage(connection, state, url)
  }

  async function traverseHistory(tabId, direction) {
    const state = await ensureTab(tabId)
    const { connection } = await getConnection()
    const target = state.sessionId === undefined ? {} : { sessionId: state.sessionId }
    const loadWaiter = connection.waitForEvent('Page.loadEventFired', { ...target, timeoutMs })
    try {
      await evaluate(
        connection,
        state,
        direction === 'back' ? 'history.back()' : 'history.forward()',
      )
    } catch (error) {
      loadWaiter.cancel()
      throw error
    }
    await Promise.race([
      loadWaiter.promise.then(() => true).catch(() => false),
      delay(settleMs).then(() => false),
    ])
    loadWaiter.cancel()
    return { navigated: true }
  }

  async function closeTab(tabId) {
    const key = typeof tabId === 'string' && tabId.length > 0 ? tabId : '__default__'
    const state = tabs.get(key)
    if (!state) return
    tabs.delete(key)
    if (!state.temporary || !connectionPromise) return
    try {
      const { connection } = await connectionPromise
      await connection.send(
        'Target.closeTarget',
        { targetId: state.targetId },
        { timeoutMs: Math.min(timeoutMs, 2000) },
      )
    } catch {
      // Best-effort cleanup for a closed tab.
    }
  }

  async function close() {
    if (closed) return
    closed = true
    const entries = [...tabs.values()]
    tabs.clear()
    if (connectionPromise) {
      try {
        const { connection } = await connectionPromise
        for (const state of entries) {
          if (!state.temporary || !state.targetId) continue
          try {
            await connection.send(
              'Target.closeTarget',
              { targetId: state.targetId },
              { timeoutMs: Math.min(timeoutMs, 2000) },
            )
          } catch {
            // Best-effort cleanup while closing the session.
          }
        }
        connection.close()
      } catch {
        // A failed connection has no live targets to clean up.
      }
      connectionPromise = null
    }
  }

  return {
    load,
    fill,
    selectOption,
    click,
    submitForm,
    goBack: ({ tabId } = {}) => traverseHistory(tabId, 'back'),
    goForward: ({ tabId } = {}) => traverseHistory(tabId, 'forward'),
    closeTab,
    close,
  }
}

export function createCdpBrowserLoader({
  endpoint,
  mode = 'auto',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  targetId,
} = {}) {
  if (typeof WebSocketImpl !== 'function') {
    throw new SlimeError('unavailable', 'No WebSocket implementation is available for the CDP loader')
  }
  if (targetId !== undefined && (typeof targetId !== 'string' || targetId.length === 0)) {
    throw new SlimeError('validation_failed', 'CDP targetId must be a non-empty string')
  }
  normalizeTimeout(timeoutMs)

  return async function loadCdpPage(rawUrl) {
    const url = normalizeBrowserUrl(rawUrl)
    const resolved = await resolveCdpEndpoint(endpoint, { mode, fetchImpl, timeoutMs })
    return loadViaCdp({
      wsUrl: resolved.wsUrl,
      mode: resolved.mode,
      url,
      WebSocketImpl,
      timeoutMs,
      targetId,
    })
  }
}
