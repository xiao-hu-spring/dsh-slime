import { SlimeError } from '../errors.js'
import { capabilityRequiresApproval, parseObjectRef } from '../contract.js'
import { createHttpBrowserSession } from './browser-http.js'

const PART_ID = 'browser'
const READ_PERMISSION = 'browser.read'
const NAVIGATE_PERMISSION = 'browser.navigate'
const MANAGE_PERMISSION = 'browser.manage'

const MAX_TEXT_LENGTH = 200000
const MAX_LINKS = 200
const MAX_ELEMENTS = 500
const MAX_FORMS = 100
const MAX_OPTIONS = 200
const MAX_CONTROL_VALUE_LENGTH = 100000
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
const LOAD_TIMEOUT_MS = 15000

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cloneElement(element) {
  return {
    ...element,
    ...(Array.isArray(element.options)
      ? { options: element.options.map((option) => ({ ...option })) }
      : {}),
  }
}

function collapseWhitespace(text) {
  return text.replace(/\s+/g, ' ').trim()
}

function codePoint(value) {
  return Number.isInteger(value) && value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : ''
}

function decodeEntities(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => codePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => codePoint(Number.parseInt(dec, 10)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
}

function stripTags(html) {
  return html.replace(/<[^>]+>/g, ' ')
}

function stripInactiveHtml(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
}

function resolveHttpUrl(raw, baseUrl) {
  if (typeof raw !== 'string' || raw.trim().length === 0) return null
  try {
    const resolved = new URL(raw.trim(), baseUrl).href
    return /^https?:/i.test(resolved) ? resolved : null
  } catch {
    return null
  }
}

function parseAttributes(raw) {
  const attributes = {}
  const pattern = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  let match
  while ((match = pattern.exec(raw ?? '')) !== null) {
    const name = match[1].toLowerCase()
    if (!name) continue
    const rawValue = match[2] ?? match[3] ?? match[4] ?? ''
    attributes[name] = decodeEntities(rawValue)
  }
  return attributes
}

function extractTitle(html) {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  return match ? collapseWhitespace(decodeEntities(stripTags(match[1]))) : ''
}

function extractText(html) {
  const body = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
  return collapseWhitespace(decodeEntities(body))
}

export function extractPageFromHtml(html, url) {
  const cleanHtml = stripInactiveHtml(html)
  const text = extractText(html)
  const labels = new Map()
  const labelsByName = new Map()
  const labelPattern = /<label\b([^>]*)>([\s\S]*?)<\/label>/gi
  let labelMatch
  while ((labelMatch = labelPattern.exec(cleanHtml)) !== null) {
    const attributes = parseAttributes(labelMatch[1])
    const labelText = collapseWhitespace(decodeEntities(stripTags(labelMatch[2])))
    if (attributes.for) {
      labels.set(attributes.for, labelText)
      continue
    }
    const controlMatch = /<(?:input|textarea|select)\b([^>]*)>/i.exec(labelMatch[2])
    if (controlMatch) {
      const controlAttributes = parseAttributes(controlMatch[1])
      if (controlAttributes.name) labelsByName.set(controlAttributes.name, labelText)
    }
  }

  const forms = []
  const formRanges = []
  const formIdByDomId = new Map()
  const formPattern = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi
  let formMatch
  while ((formMatch = formPattern.exec(cleanHtml)) !== null && forms.length < MAX_FORMS) {
    const attributes = parseAttributes(formMatch[1])
    const form = {
      id: `form_${String(forms.length + 1).padStart(3, '0')}`,
      action: resolveHttpUrl(attributes.action, url) ?? url,
      method: (attributes.method || 'get').trim().toLowerCase(),
      enctype: (attributes.enctype || 'application/x-www-form-urlencoded').trim().toLowerCase(),
    }
    if (attributes.name) form.name = attributes.name.slice(0, 200)
    forms.push(form)
    formRanges.push({ start: formMatch.index, end: formPattern.lastIndex, formId: form.id })
    if (attributes.id) formIdByDomId.set(attributes.id, form.id)
  }

  function formIdFor(position, attributes) {
    if (attributes.form && formIdByDomId.has(attributes.form)) {
      return formIdByDomId.get(attributes.form)
    }
    for (const range of formRanges) {
      if (position >= range.start && position < range.end) return range.formId
    }
    return undefined
  }

  function nameFor(attributes, fallback) {
    const label = (attributes.id ? labels.get(attributes.id) : '')
      || (attributes.name ? labelsByName.get(attributes.name) : '')
    return collapseWhitespace(
      label
      || attributes['aria-label']
      || attributes.placeholder
      || attributes.name
      || attributes.title
      || fallback
      || '',
    ).slice(0, 200)
  }

  const matches = []
  let match
  const anchorPattern = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi
  while ((match = anchorPattern.exec(cleanHtml)) !== null) {
    matches.push({ kind: 'a', index: match.index, attributes: parseAttributes(match[1]), inner: match[2] })
  }
  const buttonPattern = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi
  while ((match = buttonPattern.exec(cleanHtml)) !== null) {
    matches.push({ kind: 'button', index: match.index, attributes: parseAttributes(match[1]), inner: match[2] })
  }
  const inputPattern = /<input\b([^>]*)>/gi
  while ((match = inputPattern.exec(cleanHtml)) !== null) {
    matches.push({ kind: 'input', index: match.index, attributes: parseAttributes(match[1]), inner: '' })
  }
  const textareaPattern = /<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi
  while ((match = textareaPattern.exec(cleanHtml)) !== null) {
    matches.push({ kind: 'textarea', index: match.index, attributes: parseAttributes(match[1]), inner: match[2] })
  }
  const selectPattern = /<select\b([^>]*)>([\s\S]*?)<\/select>/gi
  while ((match = selectPattern.exec(cleanHtml)) !== null) {
    matches.push({ kind: 'select', index: match.index, attributes: parseAttributes(match[1]), inner: match[2] })
  }
  matches.sort((left, right) => left.index - right.index)

  const links = []
  const elements = []
  const hiddenFields = []
  for (const item of matches) {
    const attributes = item.attributes
    const formId = formIdFor(item.index, attributes)
    const fieldName = attributes.name ? attributes.name.slice(0, 200) : undefined

    if (item.kind === 'input') {
      const inputType = (attributes.type || 'text').trim().toLowerCase()
      if (inputType === 'hidden') {
        if (formId && fieldName) {
          hiddenFields.push({
            formId,
            name: fieldName,
            value: (attributes.value ?? '').slice(0, MAX_CONTROL_VALUE_LENGTH),
          })
        }
        continue
      }
    }
    if (elements.length >= MAX_ELEMENTS) break

    const elementId = `el_${String(elements.length + 1).padStart(3, '0')}`
    let element
    if (item.kind === 'a') {
      if ((attributes.href ?? '').trim().startsWith('#')) continue
      const href = resolveHttpUrl(attributes.href, url)
      if (!href) continue
      const visibleText = collapseWhitespace(decodeEntities(stripTags(item.inner))).slice(0, 200)
      const name = nameFor(attributes, visibleText || href)
      element = { id: elementId, role: 'link', name, href }
      if (links.length < MAX_LINKS) links.push({ text: visibleText || name, href })
    } else if (item.kind === 'button') {
      const type = (attributes.type || (formId ? 'submit' : 'button')).trim().toLowerCase()
      const visibleText = collapseWhitespace(decodeEntities(stripTags(item.inner))).slice(0, 200)
      element = {
        id: elementId,
        role: 'button',
        type,
        name: nameFor(attributes, visibleText || attributes.value || 'Button'),
      }
      if (fieldName) element.fieldName = fieldName
      if (attributes.value) element.value = attributes.value.slice(0, MAX_CONTROL_VALUE_LENGTH)
      if (attributes.disabled !== undefined) element.disabled = true
    } else if (item.kind === 'input') {
      const inputType = (attributes.type || 'text').trim().toLowerCase()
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
      const fallback = isButton
        ? (attributes.value || inputType)
        : `Input ${inputType}`
      element = {
        id: elementId,
        role,
        type: inputType,
        name: nameFor(attributes, fallback),
      }
      if (fieldName) element.fieldName = fieldName
      if (role === 'password') {
        element.sensitive = true
      } else if (role === 'checkbox' || role === 'radio') {
        element.value = (attributes.value ?? 'on').slice(0, MAX_CONTROL_VALUE_LENGTH)
        element.checked = attributes.checked !== undefined
      } else if (role !== 'file' && attributes.value !== undefined) {
        element.value = attributes.value.slice(0, MAX_CONTROL_VALUE_LENGTH)
      }
      if (attributes.disabled !== undefined) element.disabled = true
      if (attributes.readonly !== undefined && role === 'textbox') element.readonly = true
      if (attributes.required !== undefined) element.required = true
    } else if (item.kind === 'textarea') {
      element = {
        id: elementId,
        role: 'textbox',
        type: 'textarea',
        name: nameFor(attributes, attributes.name || 'Textarea'),
        multiline: true,
        value: decodeEntities(stripTags(item.inner)).trim().slice(0, MAX_CONTROL_VALUE_LENGTH),
      }
      if (fieldName) element.fieldName = fieldName
      if (attributes.disabled !== undefined) element.disabled = true
      if (attributes.readonly !== undefined) element.readonly = true
      if (attributes.required !== undefined) element.required = true
    } else {
      const multiple = attributes.multiple !== undefined
      const options = []
      const optionPattern = /<option\b([^>]*)>([\s\S]*?)<\/option>/gi
      let optionMatch
      while ((optionMatch = optionPattern.exec(item.inner)) !== null && options.length < MAX_OPTIONS) {
        const optionAttributes = parseAttributes(optionMatch[1])
        const label = collapseWhitespace(decodeEntities(stripTags(optionMatch[2]))).slice(0, 200)
        options.push({
          value: decodeEntities(optionAttributes.value ?? label).slice(0, MAX_CONTROL_VALUE_LENGTH),
          label,
          selected: optionAttributes.selected !== undefined,
        })
      }
      if (!multiple && options.length > 0 && !options.some((option) => option.selected)) {
        options[0].selected = true
      }
      element = {
        id: elementId,
        role: 'combobox',
        type: 'select',
        name: nameFor(attributes, attributes.name || 'Select'),
        options,
      }
      if (fieldName) element.fieldName = fieldName
      if (multiple) element.multiple = true
      if (attributes.disabled !== undefined) element.disabled = true
      if (attributes.required !== undefined) element.required = true
    }
    if (formId) element.formId = formId
    elements.push(element)
  }

  return {
    title: extractTitle(html) || url,
    text: text.slice(0, MAX_TEXT_LENGTH),
    links,
    elements,
    forms,
    hiddenFields,
  }
}

export function normalizeBrowserUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new SlimeError('validation_failed', 'Browser URL must be a non-empty string')
  }
  let parsed
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new SlimeError('validation_failed', `Invalid browser URL: ${rawUrl}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SlimeError('validation_failed', `Browser only supports http and https URLs, got "${parsed.protocol}"`)
  }
  return parsed.href
}

async function readLimitedText(response) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = typeof response.text === 'function' ? await response.text() : ''
    return text.slice(0, MAX_RESPONSE_BYTES)
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let total = 0
  let text = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      text += decoder.decode(value, { stream: true })
      if (total >= MAX_RESPONSE_BYTES) {
        await reader.cancel()
        break
      }
    }
    text += decoder.decode()
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // The stream may already be closed after cancellation.
    }
  }
  return text
}

export async function loadHttpPage(rawUrl, { fetchImpl = globalThis.fetch, timeoutMs = LOAD_TIMEOUT_MS } = {}) {
  const url = normalizeBrowserUrl(rawUrl)
  if (typeof fetchImpl !== 'function') {
    throw new SlimeError('unavailable', 'No fetch implementation is available for the browser part')
  }
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : undefined
  let response
  try {
    response = await fetchImpl(url, {
      redirect: 'follow',
      ...(signal === undefined ? {} : { signal }),
      headers: {
        accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8',
        'user-agent': 'dsh-slime-browser/0.1',
      },
    })
  } catch (error) {
    throw new SlimeError(
      'unavailable',
      `Browser failed to load ${url}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!response || typeof response !== 'object') {
    throw new SlimeError('unavailable', `Browser failed to load ${url}: empty response`)
  }
  if (response.ok === false) {
    throw new SlimeError('unavailable', `Browser failed to load ${url}: HTTP ${response.status}`)
  }
  const finalUrl = normalizeBrowserUrl(response.url || url)
  const contentType = String(response.headers?.get?.('content-type') ?? '').toLowerCase()
  const body = await readLimitedText(response)
  if (contentType === '' || contentType.includes('html')) {
    return { url: finalUrl, ...extractPageFromHtml(body, finalUrl) }
  }
  return {
    url: finalUrl,
    title: finalUrl,
    text: body.slice(0, MAX_TEXT_LENGTH).trim(),
    links: [],
    elements: [],
    forms: [],
    hiddenFields: [],
  }
}

function pageFromHttpResponse(response, fallbackUrl) {
  if (!isObject(response) || typeof response.body !== 'string') {
    throw new SlimeError('unavailable', 'Browser session returned an invalid HTTP response')
  }
  const url = normalizeBrowserUrl(response.url ?? fallbackUrl)
  const contentType = typeof response.contentType === 'string' ? response.contentType.toLowerCase() : ''
  if (contentType === '' || contentType.includes('html')) {
    return { url, ...extractPageFromHtml(response.body, url) }
  }
  return {
    url,
    title: url,
    text: response.body.slice(0, MAX_TEXT_LENGTH).trim(),
    links: [],
    elements: [],
    forms: [],
    hiddenFields: [],
  }
}

const LINK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['text', 'href'],
  properties: {
    text: { type: 'string' },
    href: { type: 'string', minLength: 1 },
  },
}

const OPTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['value', 'label', 'selected'],
  properties: {
    value: { type: 'string' },
    label: { type: 'string' },
    selected: { type: 'boolean' },
  },
}

const ELEMENT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'role', 'name'],
  properties: {
    id: { type: 'string', minLength: 1 },
    role: { type: 'string', minLength: 1 },
    name: { type: 'string' },
    type: { type: 'string' },
    fieldName: { type: 'string' },
    value: { type: 'string' },
    href: { type: 'string', minLength: 1 },
    formId: { type: 'string', minLength: 1 },
    disabled: { type: 'boolean' },
    checked: { type: 'boolean' },
    multiple: { type: 'boolean' },
    required: { type: 'boolean' },
    readonly: { type: 'boolean' },
    multiline: { type: 'boolean' },
    sensitive: { type: 'boolean' },
    options: { type: 'array', items: OPTION_SCHEMA },
  },
}

const FORM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'action', 'method', 'enctype'],
  properties: {
    id: { type: 'string', minLength: 1 },
    action: { type: 'string', minLength: 1 },
    method: { type: 'string', minLength: 1 },
    enctype: { type: 'string', minLength: 1 },
    name: { type: 'string' },
  },
}

const TAB_SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['tabId', 'title', 'url', 'active', 'canGoBack', 'canGoForward', 'pageRef', 'version'],
  properties: {
    tabId: { type: 'string', minLength: 1 },
    title: { type: 'string' },
    url: { type: 'string', minLength: 1 },
    active: { type: 'boolean' },
    canGoBack: { type: 'boolean' },
    canGoForward: { type: 'boolean' },
    pageRef: { type: 'string', minLength: 1 },
    version: { type: 'integer', minimum: 1 },
  },
}

const PAGE_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['tabId', 'tabRef', 'pageRef', 'title', 'url', 'text', 'links', 'elements', 'forms'],
  properties: {
    tabId: { type: 'string', minLength: 1 },
    tabRef: { type: 'string', minLength: 1 },
    pageRef: { type: 'string', minLength: 1 },
    title: { type: 'string' },
    url: { type: 'string', minLength: 1 },
    text: { type: 'string' },
    links: { type: 'array', items: LINK_SCHEMA },
    elements: { type: 'array', items: ELEMENT_SCHEMA },
    forms: { type: 'array', items: FORM_SCHEMA },
  },
}

const NAVIGATION_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['tabId', 'tabRef', 'pageRef', 'title', 'url', 'version'],
  properties: {
    tabId: { type: 'string', minLength: 1 },
    tabRef: { type: 'string', minLength: 1 },
    pageRef: { type: 'string', minLength: 1 },
    title: { type: 'string' },
    url: { type: 'string', minLength: 1 },
    version: { type: 'integer', minimum: 1 },
  },
}

const HISTORY_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['tabId', 'tabRef', 'pageRef', 'title', 'url', 'historyIndex', 'version'],
  properties: {
    tabId: { type: 'string', minLength: 1 },
    tabRef: { type: 'string', minLength: 1 },
    pageRef: { type: 'string', minLength: 1 },
    title: { type: 'string' },
    url: { type: 'string', minLength: 1 },
    historyIndex: { type: 'integer', minimum: 0 },
    version: { type: 'integer', minimum: 1 },
  },
}

const CONTROL_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['tabId', 'tabRef', 'pageRef', 'elementId', 'role', 'name', 'version'],
  properties: {
    tabId: { type: 'string', minLength: 1 },
    tabRef: { type: 'string', minLength: 1 },
    pageRef: { type: 'string', minLength: 1 },
    elementId: { type: 'string', minLength: 1 },
    role: { type: 'string', minLength: 1 },
    name: { type: 'string' },
    sensitive: { type: 'boolean' },
    version: { type: 'integer', minimum: 1 },
  },
}

const SELECT_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['tabId', 'tabRef', 'pageRef', 'elementId', 'name', 'selectedCount', 'version'],
  properties: {
    tabId: { type: 'string', minLength: 1 },
    tabRef: { type: 'string', minLength: 1 },
    pageRef: { type: 'string', minLength: 1 },
    elementId: { type: 'string', minLength: 1 },
    name: { type: 'string' },
    selectedCount: { type: 'integer', minimum: 1 },
    version: { type: 'integer', minimum: 1 },
  },
}

const CLICK_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['tabId', 'tabRef', 'pageRef', 'elementId', 'role', 'action', 'navigated', 'title', 'url', 'version'],
  properties: {
    tabId: { type: 'string', minLength: 1 },
    tabRef: { type: 'string', minLength: 1 },
    pageRef: { type: 'string', minLength: 1 },
    elementId: { type: 'string', minLength: 1 },
    role: { type: 'string', minLength: 1 },
    action: { type: 'string', minLength: 1 },
    navigated: { type: 'boolean' },
    title: { type: 'string' },
    url: { type: 'string', minLength: 1 },
    version: { type: 'integer', minimum: 1 },
  },
}

const SUBMIT_FORM_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'tabId',
    'tabRef',
    'pageRef',
    'formId',
    'action',
    'method',
    'fieldCount',
    'navigated',
    'title',
    'url',
    'version',
  ],
  properties: {
    tabId: { type: 'string', minLength: 1 },
    tabRef: { type: 'string', minLength: 1 },
    pageRef: { type: 'string', minLength: 1 },
    formId: { type: 'string', minLength: 1 },
    action: { type: 'string', minLength: 1 },
    method: { type: 'string', minLength: 1 },
    fieldCount: { type: 'integer', minimum: 0 },
    navigated: { type: 'boolean' },
    title: { type: 'string' },
    url: { type: 'string', minLength: 1 },
    version: { type: 'integer', minimum: 1 },
  },
}

function buildManifest() {
  return {
    protocolVersion: '0.1',
    partId: PART_ID,
    name: 'Browser',
    version: '0.1.0',
    description: 'A semantic browser kernel with tabs, history, versioned pages, generic controls and forms, and pluggable loader/session backends.',
    trustLevel: 'native',
    coverage: 'partial',
    permissions: [READ_PERMISSION, NAVIGATE_PERMISSION, MANAGE_PERMISSION],
    objectTypes: [
      {
        id: 'tab',
        title: 'Browser tab',
        description: 'A browser tab with its navigation history position and current page reference.',
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'title', 'url', 'canGoBack', 'canGoForward', 'pageRef', 'version', 'createdAt', 'updatedAt'],
          properties: {
            id: { type: 'string', minLength: 1 },
            title: { type: 'string' },
            url: { type: 'string', minLength: 1 },
            canGoBack: { type: 'boolean' },
            canGoForward: { type: 'boolean' },
            pageRef: { type: 'string', minLength: 1 },
            version: { type: 'integer', minimum: 1 },
            createdAt: { type: 'string' },
            updatedAt: { type: 'string' },
          },
        },
      },
      {
        id: 'page',
        title: 'Browser page',
        description: 'The semantic document loaded in a tab: text, links, form controls, and form metadata.',
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'tabId', 'url', 'title', 'text', 'links', 'elements', 'forms', 'version', 'fetchedAt'],
          properties: {
            id: { type: 'string', minLength: 1 },
            tabId: { type: 'string', minLength: 1 },
            url: { type: 'string', minLength: 1 },
            title: { type: 'string' },
            text: { type: 'string' },
            links: { type: 'array', items: LINK_SCHEMA },
            elements: { type: 'array', items: ELEMENT_SCHEMA },
            forms: { type: 'array', items: FORM_SCHEMA },
            version: { type: 'integer', minimum: 1 },
            fetchedAt: { type: 'string' },
          },
        },
      },
    ],
    events: [
      {
        id: 'browser.tab_opened',
        title: 'Browser tab opened',
        objectTypes: ['tab'],
        payloadSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['tabId', 'url', 'title', 'version'],
          properties: {
            tabId: { type: 'string', minLength: 1 },
            url: { type: 'string', minLength: 1 },
            title: { type: 'string' },
            version: { type: 'integer', minimum: 1 },
          },
        },
      },
      {
        id: 'browser.tab_navigated',
        title: 'Browser tab navigated',
        objectTypes: ['tab'],
        payloadSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['tabId', 'url', 'title', 'version'],
          properties: {
            tabId: { type: 'string', minLength: 1 },
            url: { type: 'string', minLength: 1 },
            title: { type: 'string' },
            version: { type: 'integer', minimum: 1 },
          },
        },
      },
      {
        id: 'browser.tab_activated',
        title: 'Browser tab activated',
        objectTypes: ['tab'],
        payloadSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['tabId', 'url', 'version'],
          properties: {
            tabId: { type: 'string', minLength: 1 },
            url: { type: 'string', minLength: 1 },
            version: { type: 'integer', minimum: 1 },
          },
        },
      },
      {
        id: 'browser.tab_closed',
        title: 'Browser tab closed',
        objectTypes: ['tab'],
        payloadSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['tabId', 'url', 'previousVersion'],
          properties: {
            tabId: { type: 'string', minLength: 1 },
            url: { type: 'string', minLength: 1 },
            previousVersion: { type: 'integer', minimum: 1 },
          },
        },
      },
      {
        id: 'browser.control_filled',
        title: 'Browser control filled',
        objectTypes: ['tab', 'page'],
        payloadSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['tabId', 'url', 'elementId', 'role', 'sensitive', 'version'],
          properties: {
            tabId: { type: 'string', minLength: 1 },
            url: { type: 'string', minLength: 1 },
            elementId: { type: 'string', minLength: 1 },
            role: { type: 'string', minLength: 1 },
            formId: { type: 'string', minLength: 1 },
            sensitive: { type: 'boolean' },
            version: { type: 'integer', minimum: 1 },
          },
        },
      },
      {
        id: 'browser.option_selected',
        title: 'Browser option selected',
        objectTypes: ['tab', 'page'],
        payloadSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['tabId', 'url', 'elementId', 'selectedCount', 'version'],
          properties: {
            tabId: { type: 'string', minLength: 1 },
            url: { type: 'string', minLength: 1 },
            elementId: { type: 'string', minLength: 1 },
            formId: { type: 'string', minLength: 1 },
            selectedCount: { type: 'integer', minimum: 1 },
            version: { type: 'integer', minimum: 1 },
          },
        },
      },
      {
        id: 'browser.element_clicked',
        title: 'Browser element activated',
        objectTypes: ['tab', 'page'],
        payloadSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['tabId', 'url', 'elementId', 'role', 'action', 'navigated', 'version'],
          properties: {
            tabId: { type: 'string', minLength: 1 },
            url: { type: 'string', minLength: 1 },
            elementId: { type: 'string', minLength: 1 },
            role: { type: 'string', minLength: 1 },
            action: { type: 'string', minLength: 1 },
            navigated: { type: 'boolean' },
            version: { type: 'integer', minimum: 1 },
          },
        },
      },
      {
        id: 'browser.form_submitted',
        title: 'Browser form submitted',
        objectTypes: ['tab', 'page'],
        payloadSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['tabId', 'url', 'formId', 'action', 'method', 'fieldCount', 'navigated', 'version'],
          properties: {
            tabId: { type: 'string', minLength: 1 },
            url: { type: 'string', minLength: 1 },
            formId: { type: 'string', minLength: 1 },
            action: { type: 'string', minLength: 1 },
            method: { type: 'string', minLength: 1 },
            fieldCount: { type: 'integer', minimum: 0 },
            navigated: { type: 'boolean' },
            version: { type: 'integer', minimum: 1 },
          },
        },
      },
    ],
    capabilities: [
      {
        id: 'browser.list_tabs',
        kind: 'query',
        title: 'List browser tabs',
        description: 'List open browser tabs and identify the active tab.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {},
        },
        outputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['tabs', 'activeTabId'],
          properties: {
            tabs: { type: 'array', items: TAB_SUMMARY_SCHEMA },
            activeTabId: { type: ['string', 'null'] },
          },
        },
        permissions: [READ_PERMISSION],
        risk: 'read',
        approval: 'never',
        idempotency: 'not-applicable',
      },
      {
        id: 'browser.read_page',
        kind: 'query',
        title: 'Read browser page',
        description: 'Read the semantic document of the active tab or a specified tab.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            tabId: { type: 'string', minLength: 1 },
          },
        },
        outputSchema: PAGE_RESULT_SCHEMA,
        permissions: [READ_PERMISSION],
        risk: 'read',
        approval: 'never',
        idempotency: 'not-applicable',
      },
      {
        id: 'browser.open_url',
        kind: 'command',
        title: 'Open URL in a new tab',
        description: 'Load an http(s) URL into a new browser tab and make it the semantic page document.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['url'],
          properties: {
            url: { type: 'string', minLength: 1 },
            activate: { type: 'boolean' },
          },
        },
        outputSchema: NAVIGATION_RESULT_SCHEMA,
        permissions: [NAVIGATE_PERMISSION],
        risk: 'low',
        approval: 'never',
        idempotency: 'required',
        effects: ['tab', 'page'],
        emits: ['browser.tab_opened'],
        timeoutMs: 20000,
      },
      {
        id: 'browser.navigate',
        kind: 'command',
        title: 'Navigate a browser tab',
        description: 'Load an http(s) URL in an existing tab, truncating forward history.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['tabId', 'url'],
          properties: {
            tabId: { type: 'string', minLength: 1 },
            url: { type: 'string', minLength: 1 },
          },
        },
        outputSchema: NAVIGATION_RESULT_SCHEMA,
        permissions: [NAVIGATE_PERMISSION],
        risk: 'low',
        approval: 'never',
        idempotency: 'required',
        effects: ['tab', 'page'],
        emits: ['browser.tab_navigated'],
        timeoutMs: 20000,
      },
      {
        id: 'browser.follow_link',
        kind: 'command',
        title: 'Follow a semantic link',
        description: 'Navigate an existing tab to the unique link on its current page whose visible text matches linkText.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['linkText'],
          properties: {
            tabId: { type: 'string', minLength: 1 },
            linkText: { type: 'string', minLength: 1, maxLength: 500 },
            exact: { type: 'boolean' },
          },
        },
        outputSchema: NAVIGATION_RESULT_SCHEMA,
        permissions: [NAVIGATE_PERMISSION],
        risk: 'low',
        approval: 'never',
        idempotency: 'required',
        preconditions: ['The current page must contain exactly one matching link target.'],
        effects: ['tab', 'page'],
        emits: ['browser.tab_navigated'],
        timeoutMs: 20000,
      },
      {
        id: 'browser.fill',
        kind: 'command',
        title: 'Fill a semantic form control',
        description: 'Set the value of a text or password control on the current page without submitting the form.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['elementId', 'value'],
          properties: {
            tabId: { type: 'string', minLength: 1 },
            elementId: { type: 'string', minLength: 1 },
            value: { type: 'string', maxLength: 100000 },
          },
        },
        outputSchema: CONTROL_RESULT_SCHEMA,
        permissions: [NAVIGATE_PERMISSION],
        risk: 'low',
        approval: 'never',
        idempotency: 'required',
        preconditions: ['The element must be an enabled text or password control on the current page.'],
        effects: ['tab', 'page'],
        emits: ['browser.control_filled'],
        timeoutMs: 5000,
      },
      {
        id: 'browser.select_option',
        kind: 'command',
        title: 'Select form options',
        description: 'Select one option, or one or more values on a multiple select, on the current page.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['elementId'],
          properties: {
            tabId: { type: 'string', minLength: 1 },
            elementId: { type: 'string', minLength: 1 },
            value: { type: 'string', minLength: 1 },
            values: {
              type: 'array',
              minItems: 1,
              maxItems: 50,
              items: { type: 'string', minLength: 1 },
            },
          },
        },
        outputSchema: SELECT_RESULT_SCHEMA,
        permissions: [NAVIGATE_PERMISSION],
        risk: 'low',
        approval: 'never',
        idempotency: 'required',
        preconditions: ['The element must be a select control with a matching option.'],
        effects: ['tab', 'page'],
        emits: ['browser.option_selected'],
        timeoutMs: 5000,
      },
      {
        id: 'browser.click',
        kind: 'command',
        title: 'Activate a semantic control',
        description: 'Activate a link, button, checkbox, or radio control by its semantic elementId. CSS selectors are not accepted.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['elementId'],
          properties: {
            tabId: { type: 'string', minLength: 1 },
            elementId: { type: 'string', minLength: 1 },
          },
        },
        outputSchema: CLICK_RESULT_SCHEMA,
        permissions: [NAVIGATE_PERMISSION],
        risk: 'medium',
        approval: 'conditional',
        idempotency: 'required',
        preconditions: ['The element must be an enabled clickable control on the current page.'],
        effects: ['tab', 'page'],
        emits: ['browser.element_clicked', 'browser.form_submitted', 'browser.tab_navigated'],
        timeoutMs: 20000,
      },
      {
        id: 'browser.submit_form',
        kind: 'command',
        title: 'Submit a semantic form',
        description: 'Submit a form using its action, method, enctype, hidden fields, and current control values.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            tabId: { type: 'string', minLength: 1 },
            formId: { type: 'string', minLength: 1 },
            elementId: { type: 'string', minLength: 1 },
          },
        },
        outputSchema: SUBMIT_FORM_RESULT_SCHEMA,
        permissions: [NAVIGATE_PERMISSION],
        risk: 'medium',
        approval: 'conditional',
        idempotency: 'required',
        preconditions: ['The target form must exist and use a supported GET or POST submission backend.'],
        effects: ['tab', 'page'],
        emits: ['browser.form_submitted', 'browser.tab_navigated'],
        timeoutMs: 20000,
      },
      {
        id: 'browser.go_back',
        kind: 'command',
        title: 'Go back in browser history',
        description: 'Move a tab back to the previous page in its history.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            tabId: { type: 'string', minLength: 1 },
          },
        },
        outputSchema: HISTORY_RESULT_SCHEMA,
        permissions: [NAVIGATE_PERMISSION],
        risk: 'low',
        approval: 'never',
        idempotency: 'required',
        preconditions: ['The tab must have back history.'],
        effects: ['tab'],
        emits: ['browser.tab_navigated'],
        timeoutMs: 5000,
      },
      {
        id: 'browser.go_forward',
        kind: 'command',
        title: 'Go forward in browser history',
        description: 'Move a tab forward to the next page in its history.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            tabId: { type: 'string', minLength: 1 },
          },
        },
        outputSchema: HISTORY_RESULT_SCHEMA,
        permissions: [NAVIGATE_PERMISSION],
        risk: 'low',
        approval: 'never',
        idempotency: 'required',
        preconditions: ['The tab must have forward history.'],
        effects: ['tab'],
        emits: ['browser.tab_navigated'],
        timeoutMs: 5000,
      },
      {
        id: 'browser.activate_tab',
        kind: 'command',
        title: 'Activate browser tab',
        description: 'Make one open tab the active tab used for focus context and read_page defaults.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['tabId'],
          properties: {
            tabId: { type: 'string', minLength: 1 },
          },
        },
        outputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['tabRef', 'activeTabId', 'version'],
          properties: {
            tabRef: { type: 'string', minLength: 1 },
            activeTabId: { type: 'string', minLength: 1 },
            version: { type: 'integer', minimum: 1 },
          },
        },
        permissions: [NAVIGATE_PERMISSION],
        risk: 'low',
        approval: 'never',
        idempotency: 'required',
        effects: ['tab'],
        emits: ['browser.tab_activated'],
        timeoutMs: 5000,
      },
      {
        id: 'browser.close_tab',
        kind: 'command',
        title: 'Close browser tab',
        description: 'Close a browser tab and discard its page documents after confirmation.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['tabId'],
          properties: {
            tabId: { type: 'string', minLength: 1 },
          },
        },
        outputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['closed', 'previousRef'],
          properties: {
            closed: { const: true },
            previousRef: { type: 'string', minLength: 1 },
          },
        },
        permissions: [MANAGE_PERMISSION],
        risk: 'medium',
        approval: 'conditional',
        idempotency: 'required',
        preconditions: ['The tab must exist.'],
        effects: ['tab', 'page'],
        emits: ['browser.tab_closed'],
        timeoutMs: 5000,
      },
    ],
  }
}

function requireGrants(actionContext, permissions) {
  if (!isObject(actionContext) || !Array.isArray(actionContext.grants)) {
    throw new SlimeError('permission_denied', 'Browser part received an invalid action context')
  }
  const missing = permissions.filter((permission) => !actionContext.grants.includes(permission))
  if (missing.length > 0) {
    throw new SlimeError('permission_denied', 'Browser part denied access', {
      requiredPermissions: [...permissions],
      missingPermissions: missing,
    })
  }
}

function requireApproval(actionContext, capability) {
  if (capabilityRequiresApproval(capability)
    && (!Array.isArray(actionContext.approvalRefs) || actionContext.approvalRefs.length === 0)) {
    throw new SlimeError('approval_required', `Browser command "${capability.id}" requires approval`)
  }
}

export function normalizeBrowserPage(loaded, fallbackUrl) {
  if (!isObject(loaded)) {
    throw new SlimeError('internal_error', 'Browser loader returned an invalid page')
  }
  const url = normalizeBrowserUrl(loaded.url ?? fallbackUrl)
  const title = typeof loaded.title === 'string' && loaded.title.length > 0 ? loaded.title : url
  const text = typeof loaded.text === 'string' ? loaded.text : ''
  const forms = []
  const formIdMap = new Map()
  const rawForms = Array.isArray(loaded.forms) ? loaded.forms : []
  for (const rawForm of rawForms) {
    if (!isObject(rawForm) || forms.length >= MAX_FORMS) continue
    const id = `form_${String(forms.length + 1).padStart(3, '0')}`
    const action = normalizeBrowserUrl(resolveHttpUrl(rawForm.action, url) ?? url)
    const method = typeof rawForm.method === 'string' && rawForm.method.trim().length > 0
      ? rawForm.method.trim().toLowerCase()
      : 'get'
    const enctype = typeof rawForm.enctype === 'string' && rawForm.enctype.trim().length > 0
      ? rawForm.enctype.trim().toLowerCase()
      : 'application/x-www-form-urlencoded'
    const form = { id, action, method, enctype }
    if (typeof rawForm.name === 'string' && rawForm.name.length > 0) {
      form.name = rawForm.name.slice(0, 200)
    }
    forms.push(form)
    if (typeof rawForm.id === 'string' && rawForm.id.length > 0) {
      formIdMap.set(rawForm.id, id)
    }
    formIdMap.set(id, id)
  }

  function normalizeFormId(value) {
    if (typeof value !== 'string' || value.length === 0) return undefined
    return formIdMap.get(value)
  }

  const rawLinks = Array.isArray(loaded.links) ? loaded.links : []
  const links = []
  for (const link of rawLinks) {
    if (!isObject(link) || typeof link.href !== 'string' || links.length >= MAX_LINKS) continue
    const href = resolveHttpUrl(link.href, url)
    if (!href) continue
    links.push({ text: typeof link.text === 'string' ? link.text.slice(0, 200) : '', href })
  }

  const sourceElements = Array.isArray(loaded.elements) && loaded.elements.length > 0
    ? loaded.elements
    : links.map((link) => ({ role: 'link', name: link.text, href: link.href }))
  const allowedRoles = new Set(['link', 'textbox', 'password', 'combobox', 'checkbox', 'radio', 'button', 'file'])
  const elements = []
  for (const rawElement of sourceElements) {
    if (!isObject(rawElement) || elements.length >= MAX_ELEMENTS) continue
    const role = typeof rawElement.role === 'string' ? rawElement.role.trim().toLowerCase() : ''
    if (!allowedRoles.has(role)) continue
    const element = {
      id: `el_${String(elements.length + 1).padStart(3, '0')}`,
      role,
      name: typeof rawElement.name === 'string' ? rawElement.name.slice(0, 200) : '',
    }
    if (typeof rawElement.type === 'string' && rawElement.type.length > 0) {
      element.type = rawElement.type.slice(0, 40)
    }
    if (typeof rawElement.fieldName === 'string' && rawElement.fieldName.length > 0) {
      element.fieldName = rawElement.fieldName.slice(0, 200)
    }
    const sensitive = role === 'password' || rawElement.sensitive === true
    if (sensitive) element.sensitive = true
    if (
      !sensitive
      && role !== 'file'
      && role !== 'combobox'
      && typeof rawElement.value === 'string'
    ) {
      element.value = rawElement.value.slice(0, MAX_CONTROL_VALUE_LENGTH)
    }
    if (role === 'link') {
      const href = resolveHttpUrl(rawElement.href, url)
      if (!href) continue
      element.href = href
      if (links.length < MAX_LINKS && !links.some((link) => link.href === href)) {
        links.push({ text: element.name, href })
      }
    }
    const formId = normalizeFormId(rawElement.formId)
    if (formId) element.formId = formId
    for (const field of ['disabled', 'multiple', 'required', 'readonly', 'multiline']) {
      if (rawElement[field] === true) element[field] = true
    }
    if (role === 'checkbox' || role === 'radio') {
      element.checked = rawElement.checked === true
      if (element.value === undefined) element.value = 'on'
    }
    if (role === 'combobox') {
      const options = []
      const rawOptions = Array.isArray(rawElement.options) ? rawElement.options : []
      for (const rawOption of rawOptions) {
        if (!isObject(rawOption) || options.length >= MAX_OPTIONS) continue
        const label = typeof rawOption.label === 'string' ? rawOption.label.slice(0, 200) : ''
        const value = typeof rawOption.value === 'string' ? rawOption.value : label
        options.push({
          value: value.slice(0, MAX_CONTROL_VALUE_LENGTH),
          label,
          selected: rawOption.selected === true,
        })
      }
      if (!element.multiple && options.length > 0 && !options.some((option) => option.selected)) {
        options[0].selected = true
      }
      element.options = options
    }
    elements.push(element)
  }

  const hiddenFields = []
  const rawHiddenFields = Array.isArray(loaded.hiddenFields) ? loaded.hiddenFields : []
  for (const field of rawHiddenFields) {
    if (!isObject(field) || hiddenFields.length >= MAX_ELEMENTS) continue
    const formId = normalizeFormId(field.formId)
    if (!formId || typeof field.name !== 'string' || field.name.length === 0) continue
    hiddenFields.push({
      formId,
      name: field.name.slice(0, 200),
      value: typeof field.value === 'string'
        ? field.value.slice(0, MAX_CONTROL_VALUE_LENGTH)
        : String(field.value ?? ''),
    })
  }

  return {
    url,
    title: title.slice(0, 500),
    text: text.slice(0, MAX_TEXT_LENGTH),
    links,
    elements,
    forms,
    hiddenFields,
  }
}

export function createBrowserPart({
  initialTabs = [],
  loader,
  session,
  now = () => Date.now(),
  maxTabs = 50,
  fetchImpl = globalThis.fetch,
  timeoutMs = LOAD_TIMEOUT_MS,
} = {}) {
  if (loader !== undefined && typeof loader !== 'function') {
    throw new SlimeError('validation_failed', 'Browser loader must be a function')
  }
  if (session !== undefined && !isObject(session)) {
    throw new SlimeError('validation_failed', 'Browser session must be an object')
  }
  if (session !== undefined) {
    for (const methodName of [
      'load',
      'submitForm',
      'click',
      'fill',
      'selectOption',
      'goBack',
      'goForward',
      'closeTab',
      'close',
    ]) {
      if (session[methodName] !== undefined && typeof session[methodName] !== 'function') {
        throw new SlimeError('validation_failed', `Browser session.${methodName} must be a function`)
      }
    }
  }
  if (typeof now !== 'function') {
    throw new SlimeError('validation_failed', 'Browser clock must be a function')
  }
  if (!Number.isInteger(maxTabs) || maxTabs < 1) {
    throw new SlimeError('validation_failed', 'Browser maxTabs must be a positive integer')
  }
  if (!Array.isArray(initialTabs)) {
    throw new SlimeError('validation_failed', 'Browser initialTabs must be an array')
  }

  const defaultSession = loader === undefined && session === undefined
    ? createHttpBrowserSession({ fetchImpl, timeoutMs, now })
    : null
  const attachedSession = loader !== undefined
    && (typeof loader.submitForm === 'function' || typeof loader.click === 'function')
    ? loader
    : null
  const activeSession = session ?? attachedSession ?? defaultSession
  if (loader === undefined && (!activeSession || typeof activeSession.load !== 'function')) {
    throw new SlimeError('validation_failed', 'Browser requires a loader or a session with a load function')
  }
  const resolvedLoader = loader ?? ((url) => activeSession.load(url))

  const manifest = buildManifest()
  const capabilityById = new Map(manifest.capabilities.map((capability) => [capability.id, capability]))
  const tabs = new Map()
  const pages = new Map()
  const pageStates = new Map()
  let activeTabId = null
  let nextTabId = 1
  let nextPageId = 1
  let storeVersion = 0
  let eventSeq = 0

  function nowIso() {
    return new Date(now()).toISOString()
  }

  function makeTabRef(tab) {
    return `${PART_ID}/tab/${tab.id}@${tab.version}`
  }

  function makePageRef(page) {
    return `${PART_ID}/page/${page.id}@${page.version}`
  }

  function currentPage(tab) {
    return pages.get(tab.pageId)
  }

  function tabValue(tab) {
    const page = currentPage(tab)
    return {
      id: tab.id,
      title: tab.title,
      url: tab.url,
      canGoBack: tab.historyIndex > 0,
      canGoForward: tab.historyIndex < tab.history.length - 1,
      pageRef: makePageRef(page),
      version: tab.version,
      createdAt: tab.createdAt,
      updatedAt: tab.updatedAt,
    }
  }

  function tabSummary(tab) {
    const page = currentPage(tab)
    return {
      tabId: tab.id,
      title: tab.title,
      url: tab.url,
      active: tab.id === activeTabId,
      canGoBack: tab.historyIndex > 0,
      canGoForward: tab.historyIndex < tab.history.length - 1,
      pageRef: makePageRef(page),
      version: tab.version,
    }
  }

  function tabItem(tab, observedAt) {
    return {
      ref: makeTabRef(tab),
      value: tabValue(tab),
      observedAt,
      source: 'browser',
      trust: 'untrusted',
      redactions: [],
    }
  }

  function pageItem(page, observedAt) {
    return {
      ref: makePageRef(page),
      value: {
        id: page.id,
        tabId: page.tabId,
        url: page.url,
        title: page.title,
        text: page.text,
        links: page.links.map((link) => ({ ...link })),
        elements: page.elements.map((element) => cloneElement(element)),
        forms: page.forms.map((form) => ({ ...form })),
        version: page.version,
        fetchedAt: page.fetchedAt,
      },
      observedAt,
      source: 'browser',
      trust: 'untrusted',
      redactions: [],
    }
  }

  function emit(type, objectRefs, payload, at) {
    eventSeq += 1
    const timestamp = new Date(at).toISOString()
    return {
      eventId: `${PART_ID}:event_${eventSeq}`,
      partId: PART_ID,
      seq: eventSeq,
      type,
      objectRefs,
      occurredAt: timestamp,
      committedAt: timestamp,
      payload,
    }
  }

  function allocateTabId() {
    const id = `tab_${String(nextTabId).padStart(3, '0')}`
    nextTabId += 1
    return id
  }

  function allocatePageId() {
    const id = `page_${String(nextPageId).padStart(3, '0')}`
    nextPageId += 1
    return id
  }

  function createPage(tabId, page, at) {
    const id = allocatePageId()
    const created = {
      id,
      tabId,
      url: page.url,
      title: page.title,
      text: page.text,
      links: page.links,
      elements: page.elements,
      forms: page.forms,
      hiddenFields: page.hiddenFields ?? [],
      version: 1,
      fetchedAt: new Date(at).toISOString(),
    }
    pages.set(id, created)
    pageStates.set(id, new Map())
    return created
  }

  function createTab(page, at, activate, allocatedTabId) {
    const tabId = allocatedTabId ?? allocateTabId()
    const createdPage = createPage(tabId, page, at)
    const timestamp = new Date(at).toISOString()
    const tab = {
      id: tabId,
      title: createdPage.title,
      url: createdPage.url,
      pageId: createdPage.id,
      history: [{
        url: createdPage.url,
        title: createdPage.title,
        pageId: createdPage.id,
      }],
      historyIndex: 0,
      version: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
      updatedMs: at,
    }
    tabs.set(tabId, tab)
    if (activate) activeTabId = tabId
    return tab
  }

  function resolveTabById(tabId) {
    if (typeof tabId !== 'string' || tabId.length === 0) {
      throw new SlimeError('validation_failed', 'Browser tabId must be a non-empty string')
    }
    const tab = tabs.get(tabId)
    if (!tab) throw new SlimeError('not_found', `Browser tab "${tabId}" does not exist`)
    return tab
  }

  function resolveInputTab(tabId) {
    if (tabId === undefined) {
      const active = activeTabId === null ? null : tabs.get(activeTabId)
      if (!active) throw new SlimeError('not_found', 'Browser has no active tab')
      return active
    }
    return resolveTabById(tabId)
  }

  function resolveRef(ref) {
    const parsed = parseObjectRef(ref)
    if (parsed.partId !== PART_ID) {
      throw new SlimeError('not_found', `ObjectRef "${ref}" is not a browser object`)
    }
    if (parsed.objectType === 'tab') {
      const tab = tabs.get(parsed.objectId)
      if (!tab) throw new SlimeError('not_found', `Browser tab "${parsed.objectId}" does not exist`, { ref })
      if (String(tab.version) !== parsed.version) {
        throw new SlimeError('conflict', `Browser tab "${parsed.objectId}" has a newer version`, {
          ref,
          currentRef: makeTabRef(tab),
        })
      }
      return { type: 'tab', tab }
    }
    if (parsed.objectType === 'page') {
      const page = pages.get(parsed.objectId)
      if (!page) throw new SlimeError('not_found', `Browser page "${parsed.objectId}" does not exist`, { ref })
      if (String(page.version) !== parsed.version) {
        throw new SlimeError('conflict', `Browser page "${parsed.objectId}" has a newer version`, { ref })
      }
      return { type: 'page', page }
    }
    throw new SlimeError('not_found', `ObjectRef "${ref}" is not a browser tab or page`)
  }

  async function loadPage(url, loadContext = {}) {
    let loaded
    try {
      loaded = await resolvedLoader(url, loadContext)
    } catch (error) {
      if (error instanceof SlimeError) throw error
      throw new SlimeError(
        'unavailable',
        `Browser failed to load ${url}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (isObject(loaded) && typeof loaded.body === 'string') {
      loaded = pageFromHttpResponse(loaded, url)
    }
    return normalizeBrowserPage(loaded, url)
  }

  async function moveHistory(tabId, delta, at) {
    const tab = resolveInputTab(tabId)
    const targetIndex = tab.historyIndex + delta
    if (targetIndex < 0) {
      throw new SlimeError('precondition_failed', `Browser tab "${tab.id}" has no back history`)
    }
    if (targetIndex >= tab.history.length) {
      throw new SlimeError('precondition_failed', `Browser tab "${tab.id}" has no forward history`)
    }
    if (delta < 0 && activeSession && typeof activeSession.goBack === 'function') {
      await callSession('goBack', { tabId: tab.id })
    } else if (delta > 0 && activeSession && typeof activeSession.goForward === 'function') {
      await callSession('goForward', { tabId: tab.id })
    }
    const entry = tab.history[targetIndex]
    const page = pages.get(entry.pageId)
    if (!page) throw new SlimeError('internal_error', `Browser page "${entry.pageId}" is missing`)
    tab.historyIndex = targetIndex
    tab.url = entry.url
    tab.title = entry.title
    tab.pageId = entry.pageId
    tab.version += 1
    tab.updatedAt = new Date(at).toISOString()
    tab.updatedMs = at
    storeVersion += 1
    const tabRef = makeTabRef(tab)
    const pageRef = makePageRef(page)
    return {
      result: {
        tabId: tab.id,
        tabRef,
        pageRef,
        title: tab.title,
        url: tab.url,
        historyIndex: tab.historyIndex,
        version: tab.version,
      },
      objectRefs: [tabRef, pageRef],
      events: [emit('browser.tab_navigated', [tabRef], {
        tabId: tab.id,
        url: tab.url,
        title: tab.title,
        version: tab.version,
      }, at)],
      version: storeVersion,
      warnings: [],
    }
  }

  function navigationEvents(tab, tabRef, pageRef, at, interaction = {}) {
    const events = []
    if (interaction.clickedElement) {
      events.push(emit('browser.element_clicked', [tabRef, pageRef], {
        tabId: tab.id,
        url: tab.url,
        elementId: interaction.clickedElement.id,
        role: interaction.clickedElement.role,
        action: interaction.clickAction ?? 'activate',
        navigated: true,
        version: tab.version,
      }, at))
    }
    if (interaction.formSubmission) {
      events.push(emit('browser.form_submitted', [tabRef, pageRef], {
        tabId: tab.id,
        url: tab.url,
        formId: interaction.formSubmission.formId,
        action: interaction.formSubmission.action,
        method: interaction.formSubmission.method,
        fieldCount: interaction.formSubmission.fieldCount,
        navigated: true,
        version: tab.version,
      }, at))
    }
    events.push(emit('browser.tab_navigated', [tabRef], {
      tabId: tab.id,
      url: tab.url,
      title: tab.title,
      version: tab.version,
    }, at))
    return events
  }

  function finishNavigation(tab, createdPage, pushHistory, at, interaction = {}) {
    const entry = {
      url: createdPage.url,
      title: createdPage.title,
      pageId: createdPage.id,
    }
    if (pushHistory) {
      tab.history = tab.history.slice(0, tab.historyIndex + 1)
      tab.history.push(entry)
      tab.historyIndex = tab.history.length - 1
    } else {
      tab.history[tab.historyIndex] = entry
    }
    tab.url = createdPage.url
    tab.title = createdPage.title
    tab.pageId = createdPage.id
    tab.version += 1
    tab.updatedAt = new Date(at).toISOString()
    tab.updatedMs = at
    storeVersion += 1
    const tabRef = makeTabRef(tab)
    const pageRef = makePageRef(createdPage)
    return {
      result: {
        tabId: tab.id,
        tabRef,
        pageRef,
        title: tab.title,
        url: tab.url,
        version: tab.version,
      },
      objectRefs: [tabRef, pageRef],
      events: navigationEvents(tab, tabRef, pageRef, at, interaction),
      version: storeVersion,
      warnings: [],
    }
  }

  async function navigateTab(tab, rawUrl, at, interaction = {}) {
    const url = normalizeBrowserUrl(rawUrl)
    const page = await loadPage(url, { tabId: tab.id, purpose: 'navigate' })
    const createdPage = createPage(tab.id, page, at)
    return finishNavigation(tab, createdPage, true, at, interaction)
  }

  function pageStateFor(page) {
    let state = pageStates.get(page.id)
    if (!state) {
      state = new Map()
      pageStates.set(page.id, state)
    }
    return state
  }

  function findElement(page, elementId) {
    if (typeof elementId !== 'string' || elementId.length === 0) {
      throw new SlimeError('validation_failed', 'Browser elementId must be a non-empty string')
    }
    const element = page.elements.find((item) => item.id === elementId)
    if (!element) {
      throw new SlimeError('not_found', `Browser page "${page.url}" has no element "${elementId}"`)
    }
    return element
  }

  function findForm(page, formId) {
    const form = page.forms.find((item) => item.id === formId)
    if (!form) {
      throw new SlimeError('not_found', `Browser page "${page.url}" has no form "${formId}"`)
    }
    return form
  }

  function markPageChanged(tab, page, at) {
    page.version += 1
    tab.version += 1
    tab.updatedAt = new Date(at).toISOString()
    tab.updatedMs = at
    storeVersion += 1
    return {
      tabRef: makeTabRef(tab),
      pageRef: makePageRef(page),
    }
  }

  function collectFormFields(page, formId, submitter) {
    const fields = []
    for (const field of page.hiddenFields) {
      if (field.formId === formId) fields.push({ name: field.name, value: field.value })
    }
    const state = pageStateFor(page)
    for (const element of page.elements) {
      if (element.formId !== formId || element.disabled) continue
      if (!['textbox', 'password', 'checkbox', 'radio', 'combobox'].includes(element.role)) continue
      const name = element.fieldName
      if (!name) continue
      if (element.role === 'checkbox' || element.role === 'radio') {
        if (element.checked) fields.push({ name, value: element.value ?? 'on' })
        continue
      }
      if (element.role === 'combobox') {
        for (const option of element.options) {
          if (option.selected) fields.push({ name, value: option.value })
        }
        continue
      }
      const value = state.has(element.id)
        ? state.get(element.id)
        : (element.sensitive ? '' : (element.value ?? ''))
      fields.push({ name, value })
    }
    if (submitter && submitter.fieldName) {
      fields.push({
        name: submitter.fieldName,
        value: submitter.value ?? '',
      })
    }
    return fields
  }

  function normalizeInteractionPage(value, fallbackUrl) {
    if (value === undefined || value === null) return null
    let candidate = value
    if (isObject(candidate) && isObject(candidate.page)) {
      candidate = {
        ...candidate.page,
        ...(typeof candidate.url === 'string' && candidate.page.url === undefined
          ? { url: candidate.url }
          : {}),
      }
    } else if (isObject(candidate) && candidate.navigated === false && candidate.page === undefined) {
      return null
    }
    if (isObject(candidate) && typeof candidate.body === 'string') {
      return pageFromHttpResponse(candidate, fallbackUrl)
    }
    if (!isObject(candidate)) return null
    if (
      typeof candidate.title !== 'string'
      && typeof candidate.text !== 'string'
      && !Array.isArray(candidate.links)
      && !Array.isArray(candidate.elements)
    ) {
      return null
    }
    return normalizeBrowserPage(candidate, fallbackUrl)
  }

  async function callSession(methodName, payload) {
    const target = activeSession
    if (!target || typeof target[methodName] !== 'function') return null
    try {
      return await target[methodName](payload)
    } catch (error) {
      if (error instanceof SlimeError) throw error
      throw new SlimeError(
        'unavailable',
        `Browser session ${methodName} failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  async function submitCurrentForm(tab, page, form, submitter, at, interaction = {}) {
    const fields = collectFormFields(page, form.id, submitter)
    const formInteraction = {
      ...interaction,
      formSubmission: {
        formId: form.id,
        action: form.action,
        method: form.method,
        fieldCount: fields.length,
      },
    }
    const result = await callSession('submitForm', {
      url: form.action,
      method: form.method,
      enctype: form.enctype,
      formId: form.id,
      fields,
      submitter: submitter
        ? {
            elementId: submitter.id,
            name: submitter.name,
            fieldName: submitter.fieldName,
            type: submitter.type,
          }
        : null,
      pageUrl: page.url,
      tabId: tab.id,
    })
    if (!activeSession || typeof activeSession.submitForm !== 'function') {
      throw new SlimeError(
        'precondition_failed',
        'No form submission backend is available for this browser session',
      )
    }
    const loaded = normalizeInteractionPage(result, form.action)
    if (loaded) {
      const response = commitLoadedPage(tab, loaded, at, formInteraction)
      return {
        ...response,
        result: {
          tabId: response.result.tabId,
          tabRef: response.result.tabRef,
          pageRef: response.result.pageRef,
          formId: form.id,
          action: form.action,
          method: form.method,
          fieldCount: fields.length,
          navigated: true,
          title: response.result.title,
          url: response.result.url,
          version: response.result.version,
        },
      }
    }

    const tabRef = makeTabRef(tab)
    const pageRef = makePageRef(page)
    const events = []
    if (interaction.clickedElement) {
      events.push(emit('browser.element_clicked', [tabRef, pageRef], {
        tabId: tab.id,
        url: page.url,
        elementId: interaction.clickedElement.id,
        role: interaction.clickedElement.role,
        action: interaction.clickAction ?? 'activate',
        navigated: false,
        version: tab.version,
      }, at))
    }
    events.push(emit('browser.form_submitted', [tabRef, pageRef], {
      tabId: tab.id,
      url: page.url,
      formId: form.id,
      action: form.action,
      method: form.method,
      fieldCount: fields.length,
      navigated: false,
      version: tab.version,
    }, at))
    return {
      result: {
        tabId: tab.id,
        tabRef,
        pageRef,
        formId: form.id,
        action: form.action,
        method: form.method,
        fieldCount: fields.length,
        navigated: false,
        title: tab.title,
        url: tab.url,
        version: tab.version,
      },
      objectRefs: [tabRef, pageRef],
      events,
      version: storeVersion,
      warnings: [],
    }
  }

  function commitLoadedPage(tab, loaded, at, interaction = {}) {
    const createdPage = createPage(tab.id, loaded, at)
    const pushHistory = createdPage.url !== tab.url
    return finishNavigation(tab, createdPage, pushHistory, at, interaction)
  }

  async function clickCurrentElement(tab, page, element, at) {
    if (element.disabled) {
      throw new SlimeError('precondition_failed', `Browser element "${element.id}" is disabled`)
    }
    if (element.role === 'link') {
      if (!element.href) {
        throw new SlimeError('precondition_failed', `Browser link "${element.id}" has no navigation target`)
      }
      const response = await navigateTab(tab, element.href, at, {
        clickedElement: element,
        clickAction: 'navigate',
      })
      return {
        ...response,
        result: {
          ...response.result,
          elementId: element.id,
          role: element.role,
          action: 'navigate',
          navigated: true,
        },
      }
    }

    if (element.role === 'checkbox' || element.role === 'radio') {
      const sessionResult = await callSession('click', {
        tabId: tab.id,
        pageUrl: page.url,
        element: cloneElement(element),
      })
      const loaded = normalizeInteractionPage(sessionResult, page.url)
      if (loaded) {
        const response = commitLoadedPage(tab, loaded, at, {
          clickedElement: element,
          clickAction: 'toggle',
        })
        return {
          ...response,
          result: {
            ...response.result,
            elementId: element.id,
            role: element.role,
            action: 'toggle',
            navigated: true,
          },
        }
      }
      if (element.role === 'radio') {
        for (const peer of page.elements) {
          if (
            peer.role === 'radio'
            && peer.id !== element.id
            && peer.formId === element.formId
            && peer.fieldName === element.fieldName
          ) {
            peer.checked = false
          }
        }
        element.checked = true
      } else {
        element.checked = !element.checked
      }
      const refs = markPageChanged(tab, page, at)
      return {
        result: {
          tabId: tab.id,
          ...refs,
          elementId: element.id,
          role: element.role,
          action: 'toggle',
          navigated: false,
          title: tab.title,
          url: tab.url,
          version: tab.version,
        },
        objectRefs: [refs.tabRef, refs.pageRef],
        events: [emit('browser.element_clicked', [refs.tabRef, refs.pageRef], {
          tabId: tab.id,
          url: tab.url,
          elementId: element.id,
          role: element.role,
          action: 'toggle',
          navigated: false,
          version: tab.version,
        }, at)],
        version: storeVersion,
        warnings: [],
      }
    }

    if (element.role === 'button') {
      const type = element.type ?? (element.formId ? 'submit' : 'button')
      if (type === 'reset' && element.formId) {
        const state = pageStateFor(page)
        for (const candidate of page.elements) {
          if (candidate.formId !== element.formId) continue
          state.delete(candidate.id)
          if (candidate.role === 'checkbox' || candidate.role === 'radio') {
            candidate.checked = false
          } else if (candidate.role === 'combobox') {
            candidate.options.forEach((option, index) => {
              option.selected = index === 0 && !candidate.multiple
            })
          } else if (candidate.role === 'textbox' && !candidate.sensitive) {
            candidate.value = ''
          }
        }
        const refs = markPageChanged(tab, page, at)
        return {
          result: {
            tabId: tab.id,
            ...refs,
            elementId: element.id,
            role: element.role,
            action: 'reset',
            navigated: false,
            title: tab.title,
            url: tab.url,
            version: tab.version,
          },
          objectRefs: [refs.tabRef, refs.pageRef],
          events: [emit('browser.element_clicked', [refs.tabRef, refs.pageRef], {
            tabId: tab.id,
            url: tab.url,
            elementId: element.id,
            role: element.role,
            action: 'reset',
            navigated: false,
            version: tab.version,
          }, at)],
          version: storeVersion,
          warnings: [],
        }
      }
      if (type === 'submit') {
        if (!element.formId) {
          throw new SlimeError('precondition_failed', `Browser submit button "${element.id}" has no form`)
        }
        const form = findForm(page, element.formId)
        const response = await submitCurrentForm(tab, page, form, element, at, {
          clickedElement: element,
          clickAction: 'submit_form',
        })
        return {
          ...response,
          result: {
            tabId: response.result.tabId,
            tabRef: response.result.tabRef,
            pageRef: response.result.pageRef,
            elementId: element.id,
            role: element.role,
            action: 'submit_form',
            navigated: response.result.navigated,
            title: response.result.title,
            url: response.result.url,
            version: response.result.version,
          },
        }
      }
      const sessionResult = await callSession('click', {
        tabId: tab.id,
        pageUrl: page.url,
        element: cloneElement(element),
      })
      const loaded = normalizeInteractionPage(sessionResult, page.url)
      if (loaded) {
        const response = commitLoadedPage(tab, loaded, at, {
          clickedElement: element,
          clickAction: 'click',
        })
        return {
          ...response,
          result: {
            ...response.result,
            elementId: element.id,
            role: element.role,
            action: 'click',
            navigated: true,
          },
        }
      }
      if (!activeSession || typeof activeSession.click !== 'function') {
        throw new SlimeError(
          'precondition_failed',
          `Browser button "${element.id}" requires an interaction backend`,
        )
      }
      const tabRef = makeTabRef(tab)
      const pageRef = makePageRef(page)
      return {
        result: {
          tabId: tab.id,
          tabRef,
          pageRef,
          elementId: element.id,
          role: element.role,
          action: 'click',
          navigated: false,
          title: tab.title,
          url: tab.url,
          version: tab.version,
        },
        objectRefs: [tabRef, pageRef],
        events: [emit('browser.element_clicked', [tabRef, pageRef], {
          tabId: tab.id,
          url: tab.url,
          elementId: element.id,
          role: element.role,
          action: 'click',
          navigated: false,
          version: tab.version,
        }, at)],
        version: storeVersion,
        warnings: [],
      }
    }

    throw new SlimeError(
      'precondition_failed',
      `Browser element "${element.id}" with role "${element.role}" is not clickable`,
    )
  }

  for (const initial of initialTabs) {
    if (!isObject(initial)) {
      throw new SlimeError('validation_failed', 'Browser initialTabs entries must be objects')
    }
    if (tabs.size >= maxTabs) {
      throw new SlimeError('validation_failed', `Browser cannot have more than ${maxTabs} tabs`)
    }
    const at = now()
    const page = normalizeBrowserPage({
      url: initial.url,
      title: initial.title,
      text: initial.text ?? '',
      links: initial.links ?? [],
      elements: initial.elements ?? [],
      forms: initial.forms ?? [],
      hiddenFields: initial.hiddenFields ?? [],
    }, initial.url)
    createTab(page, at, tabs.size === 0)
  }

  const context = {
    async focus(sessionId, actionContext) {
      requireGrants(actionContext, [READ_PERMISSION])
      const active = activeTabId === null ? null : tabs.get(activeTabId)
      if (!active) return { items: [] }
      return { items: [tabItem(active, nowIso())] }
    },

    async query(scope = {}, options = {}, actionContext) {
      requireGrants(actionContext, [READ_PERMISSION])
      if (!isObject(scope)) throw new SlimeError('validation_failed', 'Browser scope must be an object')
      if (scope.text !== undefined && typeof scope.text !== 'string') {
        throw new SlimeError('validation_failed', 'Browser scope.text must be a string')
      }
      if (scope.active !== undefined && typeof scope.active !== 'boolean') {
        throw new SlimeError('validation_failed', 'Browser scope.active must be a boolean')
      }
      const limit = options.limit
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new SlimeError('validation_failed', 'Browser query limit is invalid')
      }
      const hasCursor = options.cursor !== null && options.cursor !== undefined
      const offset = hasCursor ? Number.parseInt(options.cursor, 10) : 0
      if (
        !Number.isSafeInteger(offset)
        || offset < 0
        || (hasCursor && String(offset) !== String(options.cursor))
      ) {
        throw new SlimeError('validation_failed', 'Browser query cursor is invalid')
      }
      const needle = scope.text === undefined ? null : scope.text.toLowerCase()
      const ordered = [...tabs.values()]
        .filter((tab) => {
          if (scope.active === true && tab.id !== activeTabId) return false
          if (needle === null) return true
          const page = currentPage(tab)
          return tab.title.toLowerCase().includes(needle)
            || tab.url.toLowerCase().includes(needle)
            || (page !== undefined && page.text.toLowerCase().includes(needle))
        })
        .sort((left, right) => right.updatedMs - left.updatedMs || left.id.localeCompare(right.id))
      const slice = ordered.slice(offset, offset + limit)
      const observedAt = nowIso()
      const nextCursor = offset + slice.length < ordered.length ? String(offset + slice.length) : null
      return {
        items: slice.map((tab) => tabItem(tab, observedAt)),
        nextCursor,
        asOf: observedAt,
        truncated: nextCursor !== null,
      }
    },

    async snapshot(refs, actionContext) {
      requireGrants(actionContext, [READ_PERMISSION])
      if (!Array.isArray(refs)) {
        throw new SlimeError('validation_failed', 'Browser snapshot refs must be an array')
      }
      const observedAt = nowIso()
      const items = refs.map((ref) => {
        const resolved = resolveRef(ref)
        return resolved.type === 'tab'
          ? tabItem(resolved.tab, observedAt)
          : pageItem(resolved.page, observedAt)
      })
      return { items }
    },

    async search(text, options = {}, actionContext) {
      requireGrants(actionContext, [READ_PERMISSION])
      if (typeof text !== 'string' || text.length === 0) {
        throw new SlimeError('validation_failed', 'Browser search text must be a non-empty string')
      }
      if (Array.isArray(options.objectTypes) && !options.objectTypes.includes('page')) {
        return { hits: [] }
      }
      const limit = options.limit
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new SlimeError('validation_failed', 'Browser search limit is invalid')
      }
      const needle = text.toLowerCase()
      const hits = [...pages.values()]
        .map((page) => {
          const inTitle = page.title.toLowerCase().includes(needle)
          const inUrl = page.url.toLowerCase().includes(needle)
          const inText = page.text.toLowerCase().includes(needle)
          if (!inTitle && !inUrl && !inText) return null
          const source = inTitle ? page.title : (inUrl ? page.url : page.text)
          const at = source.toLowerCase().indexOf(needle)
          const snippet = source.slice(
            Math.max(0, at - 24),
            Math.min(source.length, at + needle.length + 48),
          )
          return {
            ref: makePageRef(page),
            objectType: 'page',
            score: (inTitle ? 4 : 0) + (inUrl ? 2 : 0) + (inText ? 1 : 0),
            snippet,
            fetchedMs: Date.parse(page.fetchedAt),
          }
        })
        .filter((hit) => hit !== null)
        .sort((left, right) => right.score - left.score || right.fetchedMs - left.fetchedMs)
        .slice(0, limit)
        .map(({ fetchedMs, ...hit }) => hit)
      return { hits }
    },
  }

  async function invoke(capabilityId, input, actionContext) {
    const capability = capabilityById.get(capabilityId)
    if (!capability) throw new SlimeError('not_found', `Browser capability "${capabilityId}" does not exist`)
    requireGrants(actionContext, capability.permissions)
    requireApproval(actionContext, capability)

    if (capabilityId === 'browser.list_tabs') {
      return {
        result: {
          tabs: [...tabs.values()]
            .sort((left, right) => right.updatedMs - left.updatedMs || left.id.localeCompare(right.id))
            .map(tabSummary),
          activeTabId,
        },
        objectRefs: [],
        events: [],
        version: storeVersion,
        warnings: [],
      }
    }

    if (capabilityId === 'browser.read_page') {
      const tab = resolveInputTab(input.tabId)
      const page = currentPage(tab)
      return {
        result: {
          tabId: tab.id,
          tabRef: makeTabRef(tab),
          pageRef: makePageRef(page),
          title: page.title,
          url: page.url,
          text: page.text,
          links: page.links.map((link) => ({ ...link })),
          elements: page.elements.map((element) => cloneElement(element)),
          forms: page.forms.map((form) => ({ ...form })),
        },
        objectRefs: [],
        events: [],
        version: storeVersion,
        warnings: [],
      }
    }

    if (capabilityId === 'browser.open_url') {
      if (tabs.size >= maxTabs) {
        throw new SlimeError('precondition_failed', `Browser tab limit (${maxTabs}) reached`)
      }
      const url = normalizeBrowserUrl(input.url)
      const tabId = allocateTabId()
      const page = await loadPage(url, { tabId, purpose: 'open' })
      const at = now()
      const tab = createTab(page, at, input.activate !== false, tabId)
      const createdPage = currentPage(tab)
      storeVersion += 1
      const tabRef = makeTabRef(tab)
      const pageRef = makePageRef(createdPage)
      return {
        result: {
          tabId: tab.id,
          tabRef,
          pageRef,
          title: tab.title,
          url: tab.url,
          version: tab.version,
        },
        objectRefs: [tabRef, pageRef],
        events: [emit('browser.tab_opened', [tabRef], {
          tabId: tab.id,
          url: tab.url,
          title: tab.title,
          version: tab.version,
        }, at)],
        version: storeVersion,
        warnings: [],
      }
    }

    if (capabilityId === 'browser.navigate') {
      const tab = resolveTabById(input.tabId)
      return navigateTab(tab, input.url, now())
    }

    if (capabilityId === 'browser.follow_link') {
      const tab = resolveInputTab(input.tabId)
      const page = currentPage(tab)
      const target = collapseWhitespace(input.linkText).toLowerCase()
      const matchingHrefs = new Set()
      for (const link of page.links) {
        const label = collapseWhitespace(link.text).toLowerCase()
        const matched = input.exact === false ? label.includes(target) : label === target
        if (matched) matchingHrefs.add(link.href)
      }
      if (matchingHrefs.size === 0) {
        throw new SlimeError(
          'precondition_failed',
          `Browser page "${page.url}" has no link matching "${input.linkText}"`,
        )
      }
      if (matchingHrefs.size > 1) {
        throw new SlimeError(
          'precondition_failed',
          `Browser page "${page.url}" has ${matchingHrefs.size} distinct links matching "${input.linkText}"`,
        )
      }
      const [href] = matchingHrefs
      return navigateTab(tab, href, now())
    }

    if (capabilityId === 'browser.fill') {
      const tab = resolveInputTab(input.tabId)
      const page = currentPage(tab)
      const element = findElement(page, input.elementId)
      if (!['textbox', 'password'].includes(element.role)) {
        throw new SlimeError(
          'precondition_failed',
          `Browser element "${element.id}" with role "${element.role}" is not fillable`,
        )
      }
      if (element.disabled || element.readonly) {
        throw new SlimeError('precondition_failed', `Browser element "${element.id}" is not editable`)
      }
      await callSession('fill', {
        tabId: tab.id,
        pageUrl: page.url,
        element: cloneElement(element),
        value: input.value,
        formId: element.formId ?? null,
      })
      const at = now()
      pageStateFor(page).set(element.id, input.value)
      if (!element.sensitive) element.value = input.value
      const refs = markPageChanged(tab, page, at)
      const payload = {
        tabId: tab.id,
        url: tab.url,
        elementId: element.id,
        role: element.role,
        sensitive: element.sensitive === true,
        version: tab.version,
        ...(element.formId === undefined ? {} : { formId: element.formId }),
      }
      const result = {
        tabId: tab.id,
        ...refs,
        elementId: element.id,
        role: element.role,
        name: element.name,
        version: tab.version,
        ...(element.sensitive === true ? { sensitive: true } : {}),
      }
      return {
        result,
        objectRefs: [refs.tabRef, refs.pageRef],
        events: [emit('browser.control_filled', [refs.tabRef, refs.pageRef], payload, at)],
        version: storeVersion,
        warnings: [],
      }
    }

    if (capabilityId === 'browser.select_option') {
      if (input.value !== undefined && input.values !== undefined) {
        throw new SlimeError('validation_failed', 'browser.select_option accepts value or values, not both')
      }
      const requested = input.values ?? (input.value === undefined ? [] : [input.value])
      if (requested.length === 0) {
        throw new SlimeError('validation_failed', 'browser.select_option requires value or values')
      }
      const tab = resolveInputTab(input.tabId)
      const page = currentPage(tab)
      const element = findElement(page, input.elementId)
      if (element.role !== 'combobox') {
        throw new SlimeError(
          'precondition_failed',
          `Browser element "${element.id}" with role "${element.role}" is not a select control`,
        )
      }
      if (element.disabled) {
        throw new SlimeError('precondition_failed', `Browser element "${element.id}" is disabled`)
      }
      if (!element.multiple && requested.length > 1) {
        throw new SlimeError(
          'validation_failed',
          `Browser select "${element.id}" only accepts one value`,
        )
      }
      const options = element.options ?? []
      const selected = []
      for (const token of requested) {
        const byValue = options.filter((option) => option.value === token)
        if (byValue.length === 1) {
          if (!selected.includes(byValue[0])) selected.push(byValue[0])
          continue
        }
        if (byValue.length > 1) {
          throw new SlimeError(
            'precondition_failed',
            `Browser select "${element.id}" has multiple options with value "${token}"`,
          )
        }
        const needle = collapseWhitespace(token).toLowerCase()
        const byLabel = options.filter((option) => collapseWhitespace(option.label).toLowerCase() === needle)
        if (byLabel.length === 1) {
          if (!selected.includes(byLabel[0])) selected.push(byLabel[0])
          continue
        }
        if (byLabel.length > 1) {
          throw new SlimeError(
            'precondition_failed',
            `Browser select "${element.id}" has multiple options with label "${token}"`,
          )
        }
        throw new SlimeError(
          'precondition_failed',
          `Browser select "${element.id}" has no option matching "${token}"`,
        )
      }
      await callSession('selectOption', {
        tabId: tab.id,
        pageUrl: page.url,
        element: cloneElement(element),
        values: selected.map((option) => option.value),
        formId: element.formId ?? null,
      })
      for (const option of options) option.selected = selected.includes(option)
      const at = now()
      const refs = markPageChanged(tab, page, at)
      return {
        result: {
          tabId: tab.id,
          ...refs,
          elementId: element.id,
          name: element.name,
          selectedCount: selected.length,
          version: tab.version,
        },
        objectRefs: [refs.tabRef, refs.pageRef],
        events: [emit('browser.option_selected', [refs.tabRef, refs.pageRef], {
          tabId: tab.id,
          url: tab.url,
          elementId: element.id,
          selectedCount: selected.length,
          version: tab.version,
          ...(element.formId === undefined ? {} : { formId: element.formId }),
        }, at)],
        version: storeVersion,
        warnings: [],
      }
    }

    if (capabilityId === 'browser.click') {
      const tab = resolveInputTab(input.tabId)
      const page = currentPage(tab)
      const element = findElement(page, input.elementId)
      return clickCurrentElement(tab, page, element, now())
    }

    if (capabilityId === 'browser.submit_form') {
      const tab = resolveInputTab(input.tabId)
      const page = currentPage(tab)
      const element = input.elementId === undefined ? null : findElement(page, input.elementId)
      if (
        input.formId !== undefined
        && element?.formId !== undefined
        && input.formId !== element.formId
      ) {
        throw new SlimeError(
          'validation_failed',
          `Element "${element.id}" does not belong to form "${input.formId}"`,
        )
      }
      let formId = input.formId ?? element?.formId
      if (formId === undefined) {
        if (page.forms.length !== 1) {
          throw new SlimeError(
            'precondition_failed',
            `Browser page "${page.url}" has ${page.forms.length} forms; specify formId or elementId`,
          )
        }
        formId = page.forms[0].id
      }
      const form = findForm(page, formId)
      const submitter = element?.role === 'button' ? element : null
      return submitCurrentForm(tab, page, form, submitter, now(), {})
    }

    if (capabilityId === 'browser.go_back') {
      return moveHistory(input.tabId, -1, now())
    }

    if (capabilityId === 'browser.go_forward') {
      return moveHistory(input.tabId, 1, now())
    }

    if (capabilityId === 'browser.activate_tab') {
      const tab = resolveTabById(input.tabId)
      const at = now()
      activeTabId = tab.id
      tab.version += 1
      tab.updatedAt = new Date(at).toISOString()
      tab.updatedMs = at
      storeVersion += 1
      const tabRef = makeTabRef(tab)
      return {
        result: {
          tabRef,
          activeTabId: tab.id,
          version: tab.version,
        },
        objectRefs: [tabRef],
        events: [emit('browser.tab_activated', [tabRef], {
          tabId: tab.id,
          url: tab.url,
          version: tab.version,
        }, at)],
        version: storeVersion,
        warnings: [],
      }
    }

    if (capabilityId === 'browser.close_tab') {
      const tab = resolveTabById(input.tabId)
      const at = now()
      const previousRef = makeTabRef(tab)
      const closedUrl = tab.url
      const previousVersion = tab.version
      if (activeSession && typeof activeSession.closeTab === 'function') {
        try {
          await activeSession.closeTab(tab.id)
        } catch {
          // Session cleanup is best-effort and must not block closing the semantic tab.
        }
      }
      for (const [pageId, page] of pages) {
        if (page.tabId === tab.id) {
          pages.delete(pageId)
          pageStates.delete(pageId)
        }
      }
      tabs.delete(tab.id)
      if (activeTabId === tab.id) {
        const remaining = [...tabs.values()]
          .sort((left, right) => right.updatedMs - left.updatedMs || left.id.localeCompare(right.id))
        activeTabId = remaining[0]?.id ?? null
      }
      storeVersion += 1
      return {
        result: {
          closed: true,
          previousRef,
        },
        objectRefs: [previousRef],
        events: [emit('browser.tab_closed', [previousRef], {
          tabId: tab.id,
          url: closedUrl,
          previousVersion,
        }, at)],
        version: storeVersion,
        warnings: [],
      }
    }

    throw new SlimeError('not_found', `Browser capability "${capabilityId}" is not implemented`)
  }

  async function close() {
    if (activeSession && typeof activeSession.close === 'function') {
      await activeSession.close()
    }
  }

  return {
    manifest,
    context,
    invoke,
    close,
  }
}
