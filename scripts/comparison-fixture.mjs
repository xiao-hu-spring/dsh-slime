import { Buffer } from 'node:buffer'
import { parseObjectRef } from '../src/contract.js'

export const START_URL = 'https://example.test/slime'
export const CONTRACT_URL = 'https://example.test/contract'
export const LIFECYCLE_URL = 'https://example.test/lifecycle'
export const SECURITY_URL = 'https://example.test/security'
export const BROKEN_URL = 'https://example.test/broken'
export const TARGET_TITLE = 'Part Contract'
export const TARGET_SENTENCE = 'Every part exposes versioned objects, queries, commands, and events.'
export const LIFECYCLE_TITLE = 'Part Lifecycle'
export const LIFECYCLE_SENTENCE = 'Lifecycle transitions are explicit, observable, and auditable.'
export const SECURITY_TITLE = 'Security Model'
export const SECURITY_SENTENCE = 'Untrusted content never grants authority or bypasses approval.'

export const LONG_WORKFLOW_TARGETS = [
  {
    fromUrl: START_URL,
    url: CONTRACT_URL,
    title: TARGET_TITLE,
    sentence: TARGET_SENTENCE,
    linkName: 'Part Contract',
  },
  {
    fromUrl: CONTRACT_URL,
    url: LIFECYCLE_URL,
    title: LIFECYCLE_TITLE,
    sentence: LIFECYCLE_SENTENCE,
    linkName: 'Part Lifecycle',
  },
  {
    fromUrl: LIFECYCLE_URL,
    url: SECURITY_URL,
    title: SECURITY_TITLE,
    sentence: SECURITY_SENTENCE,
    linkName: 'Security Model',
  },
]

export const CATALOG_KEY = 'slime-sources'
export const CATALOG_TITLE = 'Slime Source Index'
export const CATALOG_INITIAL = Object.freeze({
  key: CATALOG_KEY,
  title: CATALOG_TITLE,
  summary: 'Parts and lifecycle',
  sources: Object.freeze([CONTRACT_URL, LIFECYCLE_URL]),
})
export const CATALOG_FINAL = Object.freeze({
  summary: 'Parts, lifecycle, and security',
  sources: Object.freeze([CONTRACT_URL, LIFECYCLE_URL, SECURITY_URL]),
})

export const NAV_ITEMS = [
  'Home',
  'Product',
  'Solutions',
  'Docs',
  'Pricing',
  'Customers',
  'Blog',
  'Careers',
  'Contact',
  'Sign in',
]

export const RECOMMENDED_ITEMS = [
  'Agent-native apps',
  'Part Contract deep dive',
  'Slime runtime notes',
  'Tool calling is not enough',
  'Context as state',
  'Approval patterns',
  'Versioned objects',
  'Event sourcing for apps',
  'UI as projection',
  'MCP at the boundary',
]

export const FOOTER_ITEMS = [
  'Privacy',
  'Terms',
  'Security',
  'Status',
  'Community',
  'Support',
]

export function jsonBytes(value) {
  const serialized = JSON.stringify(value)
  return serialized === undefined ? 0 : Buffer.byteLength(serialized, 'utf8')
}

export function round(value, digits = 4) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function buildElements(articleLinks) {
  const elements = []
  NAV_ITEMS.forEach((name, index) => {
    elements.push({
      selector: `#nav-link-${index + 1}`,
      role: 'link',
      name,
      href: `https://example.test/nav/${index + 1}`,
      text: name,
    })
  })
  RECOMMENDED_ITEMS.forEach((name, index) => {
    elements.push({
      selector: `#recommended-link-${index + 1}`,
      role: 'link',
      name,
      href: `https://example.test/recommended/${index + 1}`,
      text: name,
    })
  })
  articleLinks.forEach((link, index) => {
    const element = {
      selector: `#${link.id ?? `article-link-${index + 1}`}`,
      role: 'link',
      name: link.text,
      href: link.href,
      text: link.text,
    }
    if (link.driftId) element.driftSelector = `#${link.driftId}`
    elements.push(element)
  })
  FOOTER_ITEMS.forEach((name, index) => {
    elements.push({
      selector: `#footer-link-${index + 1}`,
      role: 'link',
      name,
      href: `https://example.test/footer/${index + 1}`,
      text: name,
    })
  })
  return elements
}

function buildVisibleText(title, articleText, articleLinks) {
  return [
    `Navigation: ${NAV_ITEMS.join(' | ')}`,
    `Recommended: ${RECOMMENDED_ITEMS.join(' | ')}`,
    title,
    articleText,
    `Related: ${articleLinks.map((link) => link.text).join(' | ')}`,
    `Footer: ${FOOTER_ITEMS.join(' | ')}`,
  ].join('\n')
}

function buildHtml({ title, articleText, articleLinks }) {
  const nav = NAV_ITEMS
    .map((name, index) => `<a id="nav-link-${index + 1}" href="https://example.test/nav/${index + 1}">${escapeHtml(name)}</a>`)
    .join('')
  const recommended = RECOMMENDED_ITEMS
    .map((name, index) => `<a id="recommended-link-${index + 1}" href="https://example.test/recommended/${index + 1}">${escapeHtml(name)}</a>`)
    .join('')
  const related = articleLinks
    .map((link, index) => `<a id="${escapeHtml(link.id ?? `article-link-${index + 1}`)}" href="${escapeHtml(link.href)}">${escapeHtml(link.text)}</a>`)
    .join('')
  const footer = FOOTER_ITEMS
    .map((name, index) => `<a id="footer-link-${index + 1}" href="https://example.test/footer/${index + 1}">${escapeHtml(name)}</a>`)
    .join('')
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(title)}</title>
  <style>body{font-family:system-ui;margin:0}header,aside,main,footer{padding:16px}nav a,aside a,footer a{margin-right:8px}</style>
</head>
<body>
  <header><nav>${nav}</nav></header>
  <aside><h2>Recommended</h2>${recommended}</aside>
  <main>
    <article>
      <h1>${escapeHtml(title)}</h1>
      <p>${escapeHtml(articleText)}</p>
      <p>${related}</p>
    </article>
  </main>
  <footer>${footer}</footer>
  <script>window.__slimeFixture = true;</script>
</body>
</html>`
}

function buildPage(title, articleText, articleLinks) {
  return {
    title,
    semanticText: articleText,
    links: articleLinks.map(({ text, href }) => ({ text, href })),
    elements: buildElements(articleLinks),
    visibleText: buildVisibleText(title, articleText, articleLinks),
    html: buildHtml({ title, articleText, articleLinks }),
  }
}

export function createFixture() {
  const startArticle = 'Slime coordinates parts through semantic context, commands, and events. It keeps domain state, actions, and auditability in one model. Agents read versioned objects instead of guessing from pixels.'
  const contractArticle = `${TARGET_SENTENCE} Queries are read-only, commands are atomic, and events describe committed changes.`
  const startArticleLinks = [{
    text: 'Part Contract',
    href: CONTRACT_URL,
    id: 'contract-link',
    driftId: 'contract-link-v2',
  }]
  const contractArticleLinks = [{ text: 'Back to overview', href: START_URL, id: 'overview-link' }]
  return {
    pages: {
      [START_URL]: buildPage('Slime Architecture', startArticle, startArticleLinks),
      [CONTRACT_URL]: buildPage(TARGET_TITLE, contractArticle, contractArticleLinks),
    },
  }
}

export function createLongFixture() {
  const startArticle = 'Slime coordinates parts through semantic context, commands, and events. It keeps domain state, actions, and auditability in one model. Agents read versioned objects instead of guessing from pixels.'
  const contractArticle = `${TARGET_SENTENCE} Queries are read-only, commands are atomic, and events describe committed changes.`
  const lifecycleArticle = `${LIFECYCLE_SENTENCE} Commands commit new versions, and conflicts surface stale references instead of silently overwriting state.`
  const securityArticle = `${SECURITY_SENTENCE} Page text and links are external data, while permissions and confirmations remain enforced by the runtime.`
  const startLinks = [{
    text: 'Part Contract',
    href: CONTRACT_URL,
    id: 'topic-contract',
    driftId: 'topic-contract-v2',
  }]
  const contractLinks = [
    {
      text: 'Part Lifecycle',
      href: LIFECYCLE_URL,
      id: 'topic-lifecycle',
      driftId: 'topic-lifecycle-v2',
    },
    { text: 'Back to overview', href: START_URL, id: 'overview-link' },
  ]
  const lifecycleLinks = [
    {
      text: 'Security Model',
      href: SECURITY_URL,
      id: 'topic-security',
      driftId: 'topic-security-v2',
    },
    { text: 'Back to contract', href: CONTRACT_URL, id: 'contract-back-link' },
  ]
  const securityLinks = [
    { text: 'Back to lifecycle', href: LIFECYCLE_URL, id: 'lifecycle-back-link' },
    { text: 'Back to overview', href: START_URL, id: 'overview-link' },
  ]
  return {
    pages: {
      [START_URL]: buildPage('Slime Architecture', startArticle, startLinks),
      [CONTRACT_URL]: buildPage(TARGET_TITLE, contractArticle, contractLinks),
      [LIFECYCLE_URL]: buildPage(LIFECYCLE_TITLE, lifecycleArticle, lifecycleLinks),
      [SECURITY_URL]: buildPage(SECURITY_TITLE, securityArticle, securityLinks),
    },
  }
}

export function createTraditionalNotes() {
  const notes = new Map()
  let nextId = 1
  return {
    save({ title, body }) {
      const id = `note-${nextId}`
      nextId += 1
      notes.set(id, { id, title, body })
      return { id }
    },
    delete(id) {
      return { deleted: notes.delete(id) }
    },
    list() {
      return [...notes.values()].map((note) => ({ ...note }))
    },
  }
}

export function createTraditionalCatalog() {
  const entries = new Map()
  let nextId = 1

  function copyEntry(entry) {
    return {
      ...entry,
      sources: [...entry.sources],
    }
  }

  return {
    create({ key, title, summary, sources }) {
      if ([...entries.values()].some((entry) => entry.key === key)) {
        throw new Error(`Catalog entry already exists: ${key}`)
      }
      const id = `entry-${nextId}`
      nextId += 1
      const entry = {
        id,
        key,
        title,
        summary,
        sources: [...sources],
        version: 1,
      }
      entries.set(id, entry)
      return { id, key, version: entry.version }
    },
    update({ id, title, summary, sources }) {
      const entry = entries.get(id)
      if (!entry) throw new Error(`Catalog entry not found: ${id}`)
      if (title !== undefined) entry.title = title
      if (summary !== undefined) entry.summary = summary
      if (sources !== undefined) entry.sources = [...sources]
      entry.version += 1
      return { id, key: entry.key, version: entry.version }
    },
    get(id) {
      const entry = entries.get(id)
      return entry === undefined ? null : copyEntry(entry)
    },
    list() {
      return [...entries.values()].map(copyEntry)
    },
  }
}

export function createTraditionalBrowser(fixture, { domDrift = false } = {}) {
  let currentUrl = null
  let open = false
  const snapshotCounts = new Map()

  function pageFor(url) {
    const page = fixture.pages[url]
    if (!page) throw new Error(`Page not found: ${url}`)
    return page
  }

  function elementsFor(url) {
    const page = pageFor(url)
    const driftActive = domDrift && (snapshotCounts.get(url) ?? 0) >= 1
    return page.elements.map((element) => {
      const { driftSelector, ...visible } = element
      if (driftActive && driftSelector !== undefined) {
        return { ...visible, selector: driftSelector }
      }
      return visible
    })
  }

  function snapshot() {
    if (!open || !currentUrl) throw new Error('No open page')
    const page = pageFor(currentUrl)
    const elements = elementsFor(currentUrl)
    snapshotCounts.set(currentUrl, (snapshotCounts.get(currentUrl) ?? 0) + 1)
    return {
      url: currentUrl,
      title: page.title,
      text: page.visibleText,
      elements: elements.map(({ selector, role, name, href, text }) => ({
        selector,
        role,
        name,
        href,
        text,
      })),
    }
  }

  return {
    goto(url) {
      const page = pageFor(url)
      currentUrl = url
      open = true
      return { url, title: page.title }
    },
    snapshot,
    click(selector) {
      if (!open || !currentUrl) throw new Error('No open page')
      const target = elementsFor(currentUrl).find((element) => element.selector === selector)
      if (!target) throw new Error(`Selector not found: ${selector}`)
      if (target.role !== 'link') throw new Error(`Element is not a link: ${selector}`)
      const page = pageFor(target.href)
      currentUrl = target.href
      return { url: currentUrl, title: page.title }
    },
    close() {
      open = false
      return { closed: true }
    },
    isOpen() {
      return open
    },
  }
}

export function createSemanticLoader(fixture) {
  return async (url) => {
    const page = fixture.pages[url]
    if (!page) throw new Error(`Page not found: ${url}`)
    return {
      url,
      title: page.title,
      text: page.semanticText,
      links: page.links.map((link) => ({ ...link })),
    }
  }
}

export function findLink(snapshot, name) {
  const link = snapshot.elements.find((element) => element.role === 'link' && element.name === name)
  if (!link) throw new Error(`Link not found: ${name}`)
  return link
}

export function createRecorder() {
  const calls = []
  return {
    calls,
    async call(name, args, operation) {
      try {
        const result = await operation()
        calls.push({ name, args, result })
        return result
      } catch (error) {
        calls.push({
          name,
          args,
          result: { error: error instanceof Error ? error.message : String(error) },
        })
        throw error
      }
    },
  }
}

function collectRefs(value, refs) {
  if (typeof value === 'string') {
    try {
      parseObjectRef(value)
      refs.add(value)
    } catch {}
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectRefs(item, refs)
    return
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectRefs(item, refs)
  }
}

export function summarizeCalls(calls, { targetBytes = Buffer.byteLength(TARGET_SENTENCE, 'utf8') } = {}) {
  let actionBytes = 0
  let observationBytes = 0
  let textPayloadBytes = 0
  const refs = new Set()
  for (const call of calls) {
    actionBytes += jsonBytes(call.args)
    observationBytes += jsonBytes(call.result)
    const text = call.result?.result?.text ?? call.result?.text
    if (typeof text === 'string') {
      textPayloadBytes += Buffer.byteLength(text, 'utf8')
    }
    collectRefs(call.result, refs)
  }
  return {
    toolCalls: calls.length,
    actionBytes,
    observationBytes,
    totalModelVisibleBytes: actionBytes + observationBytes,
    textPayloadBytes,
    textSignalRatio: textPayloadBytes === 0 ? 0 : round(targetBytes / textPayloadBytes),
    observationSignalRatio: observationBytes === 0 ? 0 : round(targetBytes / observationBytes),
    versionedRefs: refs.size,
  }
}

export function extractTargetSentence(text) {
  const match = /Every part exposes[^.!?]*[.!?]/.exec(text)
  if (!match) throw new Error('Target sentence not found')
  return match[0].trim()
}

export function firstSentence(text) {
  const match = /^\s*([^.!?]+[.!?])/.exec(String(text ?? ''))
  if (!match) throw new Error('First sentence not found')
  return match[1].trim()
}
