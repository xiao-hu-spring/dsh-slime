import { SlimeError } from '../errors.js'

const DEFAULT_TIMEOUT_MS = 15000
const MAX_REDIRECTS = 10
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function normalizeHttpUrl(rawUrl) {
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

function headerValue(headers, name) {
  if (!headers) return ''
  if (typeof headers.get === 'function') {
    return headers.get(name) ?? ''
  }
  const key = Object.keys(headers).find((item) => item.toLowerCase() === name.toLowerCase())
  return key === undefined ? '' : String(headers[key] ?? '')
}

function setCookieHeaders(headers) {
  if (!headers) return []
  if (typeof headers.getSetCookie === 'function') {
    const values = headers.getSetCookie()
    return Array.isArray(values) ? values : []
  }
  const raw = headerValue(headers, 'set-cookie')
  if (!raw) return []
  return raw.split(/,(?=\s*[^;,\s]+=)/).map((item) => item.trim()).filter(Boolean)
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

function defaultCookiePath(pathname) {
  if (!pathname || pathname === '/') return '/'
  const index = pathname.lastIndexOf('/')
  return index <= 0 ? '/' : pathname.slice(0, index)
}

function domainMatches(hostname, domain) {
  const normalizedHost = hostname.toLowerCase()
  const normalizedDomain = domain.toLowerCase().replace(/^\./, '')
  return normalizedHost === normalizedDomain || normalizedHost.endsWith(`.${normalizedDomain}`)
}

function parseCookieExpiry(attributes, nowMs) {
  if (attributes['max-age'] !== undefined) {
    const seconds = Number.parseInt(attributes['max-age'], 10)
    if (Number.isFinite(seconds)) return nowMs + (seconds * 1000)
  }
  if (attributes.expires !== undefined) {
    const parsed = Date.parse(attributes.expires)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

export function createHttpCookieJar({ now = () => Date.now() } = {}) {
  if (typeof now !== 'function') {
    throw new SlimeError('validation_failed', 'Browser cookie clock must be a function')
  }
  const cookies = new Map()

  function keyOf(cookie) {
    return `${cookie.domain}|${cookie.path}|${cookie.name}`
  }

  function purgeExpired() {
    const current = now()
    for (const [key, cookie] of cookies) {
      if (cookie.expiresAt !== null && cookie.expiresAt <= current) cookies.delete(key)
    }
  }

  function storeFromSetCookie(rawHeader, requestUrl) {
    if (typeof rawHeader !== 'string' || rawHeader.trim().length === 0) return false
    let url
    try {
      url = new URL(requestUrl)
    } catch {
      return false
    }
    const parts = rawHeader.split(';').map((item) => item.trim()).filter(Boolean)
    if (parts.length === 0) return false
    const first = parts.shift()
    const separator = first.indexOf('=')
    if (separator <= 0) return false
    const name = first.slice(0, separator).trim()
    const value = first.slice(separator + 1).trim()
    if (!name) return false

    const attributes = {}
    for (const part of parts) {
      const index = part.indexOf('=')
      const attributeName = (index === -1 ? part : part.slice(0, index)).trim().toLowerCase()
      const attributeValue = index === -1 ? '' : part.slice(index + 1).trim()
      attributes[attributeName] = attributeValue
    }

    const host = url.hostname.toLowerCase()
    const domain = attributes.domain ? attributes.domain.toLowerCase().replace(/^\./, '') : host
    if (!domainMatches(host, domain)) return false
    const path = attributes.path?.startsWith('/') ? attributes.path : defaultCookiePath(url.pathname)
    const current = now()
    const expiresAt = parseCookieExpiry(attributes, current)
    const cookie = {
      name,
      value,
      domain,
      path,
      secure: Object.prototype.hasOwnProperty.call(attributes, 'secure'),
      httpOnly: Object.prototype.hasOwnProperty.call(attributes, 'httponly'),
      sameSite: attributes.samesite || null,
      expiresAt,
    }
    const key = keyOf(cookie)
    if (expiresAt !== null && expiresAt <= current) {
      cookies.delete(key)
      return false
    }
    cookies.set(key, cookie)
    return true
  }

  function cookieHeader(requestUrl) {
    let url
    try {
      url = new URL(requestUrl)
    } catch {
      return ''
    }
    purgeExpired()
    const host = url.hostname.toLowerCase()
    const path = url.pathname || '/'
    return [...cookies.values()]
      .filter((cookie) => (
        domainMatches(host, cookie.domain)
        && path.startsWith(cookie.path)
        && (!cookie.secure || url.protocol === 'https:')
      ))
      .sort((left, right) => right.path.length - left.path.length || left.name.localeCompare(right.name))
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join('; ')
  }

  function list() {
    purgeExpired()
    return [...cookies.values()]
      .map((cookie) => ({
        name: cookie.name,
        domain: cookie.domain,
        path: cookie.path,
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        sameSite: cookie.sameSite,
        expiresAt: cookie.expiresAt === null ? null : new Date(cookie.expiresAt).toISOString(),
      }))
      .sort((left, right) => (
        left.domain.localeCompare(right.domain)
        || left.path.localeCompare(right.path)
        || left.name.localeCompare(right.name)
      ))
  }

  function clear() {
    const count = cookies.size
    cookies.clear()
    return count
  }

  return {
    storeFromSetCookie,
    cookieHeader,
    list,
    clear,
  }
}

function normalizeTimeout(timeoutMs) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) {
    throw new SlimeError('validation_failed', 'Browser timeoutMs must be an integer between 1 and 120000')
  }
  return timeoutMs
}

function encodeFormFields(fields, enctype) {
  const entries = []
  for (const field of fields) {
    if (!isObject(field) || typeof field.name !== 'string' || field.name.length === 0) continue
    entries.push([field.name, typeof field.value === 'string' ? field.value : String(field.value ?? '')])
  }
  const normalizedType = String(enctype || '').toLowerCase()
  if (normalizedType.startsWith('multipart/form-data')) {
    const form = new FormData()
    for (const [name, value] of entries) form.append(name, value)
    return { body: form, contentType: null }
  }
  if (normalizedType.startsWith('text/plain')) {
    return {
      body: entries.map(([name, value]) => `${name}=${value}`).join('\r\n'),
      contentType: 'text/plain',
    }
  }
  return {
    body: new URLSearchParams(entries).toString(),
    contentType: 'application/x-www-form-urlencoded',
  }
}

export function createHttpBrowserSession({
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = () => Date.now(),
  userAgent = 'dsh-slime-browser/0.1',
} = {}) {
  normalizeTimeout(timeoutMs)
  if (typeof now !== 'function') {
    throw new SlimeError('validation_failed', 'Browser session clock must be a function')
  }
  const cookieJar = createHttpCookieJar({ now })

  async function request(rawUrl, {
    method = 'GET',
    headers = {},
    body,
  } = {}) {
    if (typeof fetchImpl !== 'function') {
      throw new SlimeError('unavailable', 'No fetch implementation is available for the browser part')
    }
    let url = normalizeHttpUrl(rawUrl)
    let currentMethod = String(method || 'GET').toUpperCase()
    let currentBody = body
    const currentHeaders = {
      accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8',
      'user-agent': userAgent,
      ...headers,
    }

    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
      const requestHeaders = { ...currentHeaders }
      const cookieHeader = cookieJar.cookieHeader(url)
      if (cookieHeader) {
        requestHeaders.cookie = requestHeaders.cookie
          ? `${requestHeaders.cookie}; ${cookieHeader}`
          : cookieHeader
      }
      const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(timeoutMs)
        : undefined
      let response
      try {
        response = await fetchImpl(url, {
          method: currentMethod,
          redirect: 'manual',
          ...(currentBody === undefined ? {} : { body: currentBody }),
          ...(signal === undefined ? {} : { signal }),
          headers: requestHeaders,
        })
      } catch (error) {
        throw new SlimeError(
          'unavailable',
          `Browser failed to load ${url}: ${errorMessage(error)}`,
        )
      }
      if (!response || typeof response !== 'object') {
        throw new SlimeError('unavailable', `Browser failed to load ${url}: empty response`)
      }
      for (const header of setCookieHeaders(response.headers)) {
        cookieJar.storeFromSetCookie(header, url)
      }
      const status = Number(response.status) || 0
      const location = headerValue(response.headers, 'location')
      if (REDIRECT_STATUSES.has(status) && location) {
        if (redirects === MAX_REDIRECTS) {
          throw new SlimeError('unavailable', `Browser exceeded ${MAX_REDIRECTS} redirects while loading ${url}`)
        }
        const nextUrl = normalizeHttpUrl(new URL(location, url).href)
        if (status === 303 || ((status === 301 || status === 302) && currentMethod === 'POST')) {
          currentMethod = 'GET'
          currentBody = undefined
          delete currentHeaders['content-type']
        }
        url = nextUrl
        continue
      }
      if (response.ok === false || status >= 400) {
        throw new SlimeError('unavailable', `Browser failed to load ${url}: HTTP ${response.status}`)
      }
      const contentType = String(headerValue(response.headers, 'content-type')).toLowerCase()
      const responseBody = await readLimitedText(response)
      return {
        url,
        status: response.status ?? 200,
        contentType,
        body: responseBody,
      }
    }
    throw new SlimeError('unavailable', `Browser failed to load ${rawUrl}`)
  }

  async function load(rawUrl) {
    return request(rawUrl, { method: 'GET' })
  }

  async function submitForm({
    url: rawUrl,
    method = 'get',
    enctype = 'application/x-www-form-urlencoded',
    fields = [],
  } = {}) {
    const normalizedMethod = String(method || 'get').toLowerCase()
    if (normalizedMethod !== 'get' && normalizedMethod !== 'post') {
      throw new SlimeError(
        'precondition_failed',
        `Browser form method "${method}" is not supported; only GET and POST are supported`,
      )
    }
    if (!Array.isArray(fields)) {
      throw new SlimeError('validation_failed', 'Browser form fields must be an array')
    }
    const actionUrl = normalizeHttpUrl(rawUrl)
    if (normalizedMethod === 'get') {
      const target = new URL(actionUrl)
      for (const field of fields) {
        if (!isObject(field) || typeof field.name !== 'string' || field.name.length === 0) continue
        target.searchParams.append(field.name, String(field.value ?? ''))
      }
      return request(target.href, { method: 'GET' })
    }
    const encoded = encodeFormFields(fields, enctype)
    const headers = encoded.contentType === null ? {} : { 'content-type': encoded.contentType }
    return request(actionUrl, {
      method: 'POST',
      headers,
      body: encoded.body,
    })
  }

  return {
    load,
    submitForm,
    cookies: cookieJar,
  }
}
