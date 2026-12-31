#!/usr/bin/env node

import { Buffer } from 'node:buffer'
import process from 'node:process'
import { parseObjectRef } from '../src/contract.js'
import { launchCdpPipeBrowser } from '../src/parts/cdp-pipe.js'
import { createBrowserPart } from '../src/parts/browser.js'
import { createNotesPart } from '../src/parts/notes.js'
import { SlimeRuntime } from '../src/runtime.js'
import { createSlimeTools } from '../src/tools.js'
import { findChromiumBrowser } from './browser-locator.mjs'
import {
  BROKEN_URL,
  CONTRACT_URL,
  START_URL,
  TARGET_TITLE,
  TARGET_SENTENCE,
  createFixture,
  createRecorder,
  createTraditionalNotes,
  extractTargetSentence,
  summarizeCalls,
} from './comparison-fixture.mjs'

const DEFAULT_TIMEOUT_MS = 15000

const DOM_SNAPSHOT_EXPRESSION = String.raw`(() => {
  const normalize = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
  const elements = Array.from(document.querySelectorAll('a[href]')).map((element) => {
    const name = normalize(element.innerText || element.textContent || '')
    return {
      selector: element.id ? '#' + element.id : null,
      role: 'link',
      name,
      href: element.href,
      text: name,
    }
  }).filter((element) => element.selector)
  return {
    url: location.href,
    title: document.title,
    text: document.body ? document.body.innerText : '',
    elements,
  }
})()`

const SEMANTIC_PAGE_EXPRESSION = String.raw`(() => {
  const normalize = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
  const article = document.querySelector('article')
  const links = article
    ? Array.from(article.querySelectorAll('a[href]')).map((element) => ({
        text: normalize(element.innerText || element.textContent || '').slice(0, 200),
        href: element.href,
      })).filter((link) => /^https?:/i.test(link.href))
    : []
  return {
    url: location.href,
    title: normalize(document.title) || location.href,
    text: article ? normalize(article.innerText || article.textContent || '') : '',
    links,
  }
})()`

function parseArgs(argv) {
  const options = {
    json: false,
    help: false,
    browser: undefined,
    noSandbox: false,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') {
      options.json = true
      continue
    }
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (arg === '--no-sandbox') {
      options.noSandbox = true
      continue
    }
    if (arg === '--browser' || arg === '--timeout-ms') {
      const value = argv[index + 1]
      if (value === undefined) throw new Error(`Missing value for ${arg}`)
      index += 1
      if (arg === '--browser') options.browser = value
      if (arg === '--timeout-ms') options.timeoutMs = Number(value)
      continue
    }
    throw new Error(`Unknown option: ${arg}`)
  }
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 1000 || options.timeoutMs > 120000) {
    throw new Error('--timeout-ms must be an integer between 1000 and 120000')
  }
  return options
}

function printHelp() {
  console.log(`Usage: node scripts/compare-cdp.mjs [options]

Options:
  --browser <path>     Browser executable to launch.
  --timeout-ms <ms>    CDP timeout, 1000-120000 (default ${DEFAULT_TIMEOUT_MS}).
  --no-sandbox         Add --no-sandbox when launching Chromium.
  --json               Print the full JSON report.
  --help               Show this help.
`)
}

function createFetchInterceptor(fixture) {
  return {
    async attach(connection, sessionId) {
      const unsubscribe = connection.onEvent((message) => {
        if (message.method !== 'Fetch.requestPaused' || message.sessionId !== sessionId) return
        const url = message.params.request.url
        const page = fixture.pages[url]
        if (!page) {
          void connection.send('Fetch.failRequest', {
            requestId: message.params.requestId,
            errorReason: 'Failed',
          }, { sessionId }).catch(() => {})
          return
        }
        void connection.send('Fetch.fulfillRequest', {
          requestId: message.params.requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
          body: Buffer.from(page.html, 'utf8').toString('base64'),
        }, { sessionId }).catch(() => {})
      })
      try {
        await connection.send('Fetch.enable', {
          patterns: [{ urlPattern: 'https://example.test/*' }],
        }, { sessionId })
      } catch (error) {
        unsubscribe()
        throw error
      }
      return unsubscribe
    },
  }
}

async function createTarget(connection, timeoutMs) {
  const created = await connection.send('Target.createTarget', { url: 'about:blank' }, { timeoutMs })
  if (typeof created?.targetId !== 'string' || created.targetId.length === 0) {
    throw new Error('CDP did not return a targetId')
  }
  const attached = await connection.send(
    'Target.attachToTarget',
    { targetId: created.targetId, flatten: true },
    { timeoutMs },
  )
  if (typeof attached?.sessionId !== 'string' || attached.sessionId.length === 0) {
    throw new Error('CDP did not return a sessionId')
  }
  return { targetId: created.targetId, sessionId: attached.sessionId }
}

async function closeTarget(connection, targetId, timeoutMs) {
  try {
    await connection.send(
      'Target.closeTarget',
      { targetId },
      { timeoutMs: Math.min(timeoutMs, 2000) },
    )
  } catch {}
}

async function enablePage(connection, sessionId, timeoutMs) {
  await connection.send('Page.enable', {}, { sessionId, timeoutMs })
  await connection.send('Runtime.enable', {}, { sessionId, timeoutMs })
}

async function navigatePage(connection, sessionId, url, timeoutMs) {
  const loadWaiter = connection.waitForEvent('Page.loadEventFired', { sessionId, timeoutMs })
  try {
    const navigation = await connection.send('Page.navigate', { url }, { sessionId, timeoutMs })
    if (navigation?.errorText) {
      throw new Error(`CDP failed to load ${url}: ${navigation.errorText}`)
    }
    await loadWaiter.promise
  } finally {
    loadWaiter.cancel()
  }
}

async function evaluate(connection, sessionId, expression, timeoutMs) {
  const evaluation = await connection.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  }, { sessionId, timeoutMs })
  if (evaluation?.exceptionDetails) {
    const description = evaluation.exceptionDetails.exception?.description
      ?? evaluation.exceptionDetails.text
      ?? 'unknown browser exception'
    throw new Error(`CDP evaluation failed: ${description}`)
  }
  return evaluation?.result?.value
}

function createTraditionalCdpBrowser({ connection, fixture, timeoutMs }) {
  let targetId = null
  let sessionId = null
  let unsubscribeFetch = null
  let open = false

  async function ensureTarget() {
    if (sessionId) return
    const target = await createTarget(connection, timeoutMs)
    targetId = target.targetId
    sessionId = target.sessionId
    await enablePage(connection, sessionId, timeoutMs)
    unsubscribeFetch = await createFetchInterceptor(fixture).attach(connection, sessionId)
  }

  return {
    async goto(url) {
      await ensureTarget()
      await navigatePage(connection, sessionId, url, timeoutMs)
      open = true
      const title = await evaluate(connection, sessionId, 'document.title', timeoutMs)
      return { url, title }
    },
    async snapshot() {
      if (!open) throw new Error('No open page')
      return evaluate(connection, sessionId, DOM_SNAPSHOT_EXPRESSION, timeoutMs)
    },
    async click(selector) {
      if (!open) throw new Error('No open page')
      const loadWaiter = connection.waitForEvent('Page.loadEventFired', { sessionId, timeoutMs })
      try {
        const clicked = await evaluate(connection, sessionId, `(() => {
          const element = document.querySelector(${JSON.stringify(selector)})
          if (!element || typeof element.click !== 'function') return false
          element.click()
          return true
        })()`, timeoutMs)
        if (!clicked) throw new Error(`Selector not found: ${selector}`)
        await loadWaiter.promise
      } finally {
        loadWaiter.cancel()
      }
      const title = await evaluate(connection, sessionId, 'document.title', timeoutMs)
      const url = await evaluate(connection, sessionId, 'location.href', timeoutMs)
      return { url, title }
    },
    async mutateDomForDrift() {
      if (!open) throw new Error('No open page')
      await evaluate(connection, sessionId, `(() => {
        const element = document.getElementById('contract-link')
        if (!element) return false
        element.id = 'contract-link-v2'
        return true
      })()`, timeoutMs)
    },
    async close() {
      open = false
      if (unsubscribeFetch) {
        unsubscribeFetch()
        unsubscribeFetch = null
      }
      if (targetId) {
        await closeTarget(connection, targetId, timeoutMs)
        targetId = null
        sessionId = null
      }
      return { closed: true }
    },
    isOpen() {
      return open
    },
  }
}

function createSemanticCdpLoader({ connection, fixture, timeoutMs }) {
  return async function loadCdpPage(url) {
    const target = await createTarget(connection, timeoutMs)
    let unsubscribeFetch
    try {
      await enablePage(connection, target.sessionId, timeoutMs)
      unsubscribeFetch = await createFetchInterceptor(fixture).attach(connection, target.sessionId)
      await navigatePage(connection, target.sessionId, url, timeoutMs)
      return await evaluate(connection, target.sessionId, SEMANTIC_PAGE_EXPRESSION, timeoutMs)
    } finally {
      unsubscribeFetch?.()
      await closeTarget(connection, target.targetId, timeoutMs)
    }
  }
}

function findLink(snapshot, name) {
  const link = snapshot.elements.find((element) => element.role === 'link' && element.name === name)
  if (!link) throw new Error(`Link not found: ${name}`)
  return link
}

function agentExec(callId) {
  return {
    agent: { id: 'comparison-session' },
    callId,
    signal: new AbortController().signal,
  }
}

async function runTraditionalScenario({
  connection,
  fixture,
  timeoutMs,
  domDrift = false,
  failureMode = false,
}) {
  const startedAt = Date.now()
  const browser = createTraditionalCdpBrowser({ connection, fixture, timeoutMs })
  const notes = createTraditionalNotes()
  const recorder = createRecorder()
  const call = (name, args, operation) => recorder.call(name, args, operation)
  let noteId
  let taskCompleted = false
  let cleanupSucceeded = true
  let domDriftRecovered = false

  try {
    await call('browser.goto', { url: START_URL }, () => browser.goto(START_URL))
    let snapshot = await call('browser.snapshot', {}, () => browser.snapshot())
    let link = findLink(snapshot, 'Part Contract')
    if (domDrift) {
      await browser.mutateDomForDrift()
    }
    try {
      await call('browser.click', { selector: link.selector }, () => browser.click(link.selector))
    } catch (error) {
      if (!domDrift) throw error
      domDriftRecovered = true
      snapshot = await call('browser.snapshot', {}, () => browser.snapshot())
      link = findLink(snapshot, 'Part Contract')
      await call('browser.click', { selector: link.selector }, () => browser.click(link.selector))
    }

    const contractSnapshot = await call('browser.snapshot', {}, () => browser.snapshot())
    const body = extractTargetSentence(contractSnapshot.text)
    const saved = await call(
      'notes.save',
      { title: TARGET_TITLE, body },
      () => notes.save({ title: TARGET_TITLE, body }),
    )
    noteId = saved.id

    if (failureMode) {
      await call('browser.goto', { url: BROKEN_URL }, () => browser.goto(BROKEN_URL))
    }

    await call('browser.close', {}, () => browser.close())
    taskCompleted = !failureMode
  } catch {
    if (failureMode) {
      if (noteId !== undefined) {
        try {
          await call('notes.delete', { id: noteId }, () => notes.delete(noteId))
        } catch {
          cleanupSucceeded = false
        }
      }
      try {
        await call('browser.close', {}, () => browser.close())
      } catch {
        cleanupSucceeded = false
      }
    } else {
      cleanupSucceeded = false
      try {
        await call('browser.close', {}, () => browser.close())
      } catch {}
    }
  }

  const finalNotes = notes.list()
  const noteCount = finalNotes.length
  const openTabs = browser.isOpen() ? 1 : 0
  const noteBodyMatches = finalNotes.some((note) => note.body === TARGET_SENTENCE)
  const success = failureMode
    ? cleanupSucceeded && noteCount === 0 && openTabs === 0
    : taskCompleted && noteCount === 1 && openTabs === 0 && noteBodyMatches

  return {
    mode: 'traditional',
    outcome: failureMode ? (success ? 'failed-clean' : 'failed-dirty') : (success ? 'completed' : 'failed'),
    success,
    taskCompleted,
    cleanupSucceeded,
    domDriftRecovered: domDrift ? domDriftRecovered && taskCompleted : null,
    approvalRequests: 0,
    domainEvents: 0,
    durationMs: Date.now() - startedAt,
    finalState: { noteCount, openTabs, noteBodyMatches },
    metrics: summarizeCalls(recorder.calls),
  }
}

async function runSlimeScenario({
  connection,
  fixture,
  timeoutMs,
  domDrift = false,
  failureMode = false,
}) {
  const startedAt = Date.now()
  const runtime = new SlimeRuntime()
  runtime.register(createNotesPart())
  runtime.register(createBrowserPart({
    loader: createSemanticCdpLoader({ connection, fixture, timeoutMs }),
  }))
  const approvalRequests = []
  const approval = {
    async request(request) {
      approvalRequests.push(request)
      return 'allowed-once'
    },
  }
  const tools = createSlimeTools(runtime, { getApproval: () => approval })
  const invoke = tools.find((tool) => tool.name === 'slime_invoke')
  const recorder = createRecorder()
  const call = (capabilityId, input, callId, justification) => {
    const args = {
      capabilityId,
      input,
      ...(justification === undefined ? {} : { justification }),
    }
    return recorder.call(
      `slime_invoke:${capabilityId}`,
      args,
      () => invoke.execute(args, agentExec(callId)),
    )
  }
  let tabId
  let noteRef
  let taskCompleted = false
  let cleanupSucceeded = true

  try {
    const opened = await call('browser.open_url', { url: START_URL }, 'compare-open')
    tabId = parseObjectRef(opened.result.tabRef).objectId
    const first = await call('browser.read_page', {}, 'compare-read-1')
    const link = first.result.links.find((item) => item.text === 'Part Contract')
    if (!link) throw new Error('Link not found: Part Contract')
    await call('browser.navigate', { tabId, url: link.href }, 'compare-navigate')
    const second = await call('browser.read_page', {}, 'compare-read-2')
    const body = extractTargetSentence(second.result.text)
    const created = await call(
      'notes.create_note',
      { title: TARGET_TITLE, body },
      'compare-note',
    )
    noteRef = created.result.noteRef

    if (failureMode) {
      await call('browser.navigate', { tabId, url: BROKEN_URL }, 'compare-broken')
    }

    await call(
      'browser.close_tab',
      { tabId },
      'compare-close',
      'The reading session is complete.',
    )
    taskCompleted = !failureMode
  } catch {
    if (failureMode) {
      if (noteRef !== undefined) {
        try {
          await call(
            'notes.delete_note',
            { ref: noteRef },
            'compare-delete-note',
            'Compensating the failed workflow by deleting the captured note.',
          )
        } catch {
          cleanupSucceeded = false
        }
      }
      if (tabId !== undefined) {
        try {
          await call(
            'browser.close_tab',
            { tabId },
            'compare-close-compensate',
            'Compensating the failed workflow by closing the opened tab.',
          )
        } catch {
          cleanupSucceeded = false
        }
      }
    } else {
      cleanupSucceeded = false
      if (tabId !== undefined) {
        try {
          await call(
            'browser.close_tab',
            { tabId },
            'compare-close-recovery',
            'Closing the tab after an unexpected failure.',
          )
        } catch {}
      }
    }
  }

  const stats = await runtime.invoke('notes.get_stats', {}, {
    grants: runtime.readGrants('notes'),
  })
  const tabs = await runtime.invoke('browser.list_tabs', {}, {
    grants: runtime.readGrants('browser'),
  })
  const hits = await runtime.search('notes', TARGET_SENTENCE, {
    grants: runtime.readGrants('notes'),
  })
  const events = runtime.events({ limit: 100 }).events
  const noteCount = stats.result.total
  const openTabs = tabs.result.tabs.length
  const noteBodyMatches = hits.hits.length > 0
  const success = failureMode
    ? cleanupSucceeded && noteCount === 0 && openTabs === 0
    : taskCompleted && noteCount === 1 && openTabs === 0 && noteBodyMatches

  return {
    mode: 'slime',
    outcome: failureMode ? (success ? 'failed-clean' : 'failed-dirty') : (success ? 'completed' : 'failed'),
    success,
    taskCompleted,
    cleanupSucceeded,
    domDriftRecovered: domDrift ? taskCompleted : null,
    approvalRequests: approvalRequests.length,
    domainEvents: events.length,
    durationMs: Date.now() - startedAt,
    finalState: { noteCount, openTabs, noteBodyMatches },
    metrics: summarizeCalls(recorder.calls),
  }
}

function formatTable(rows) {
  const headers = [
    'Scenario',
    'Mode',
    'Outcome',
    'Calls',
    'ObsBytes',
    'TextBytes',
    'Signal',
    'Approvals',
    'Events',
    'Refs',
    'ms',
  ]
  const values = rows.map(({ scenario, result }) => [
    scenario.id,
    result.mode,
    result.outcome,
    String(result.metrics.toolCalls),
    String(result.metrics.observationBytes),
    String(result.metrics.textPayloadBytes),
    result.metrics.textSignalRatio.toFixed(4),
    String(result.approvalRequests),
    String(result.domainEvents),
    String(result.metrics.versionedRefs),
    String(result.durationMs),
  ])
  const widths = headers.map((header, index) => Math.max(
    header.length,
    ...values.map((row) => row[index].length),
  ))
  const render = (row) => row.map((cell, index) => cell.padEnd(widths[index])).join('  ')
  return [render(headers), ...values.map(render)].join('\n')
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    printHelp()
    return
  }

  const browserPath = findChromiumBrowser(options.browser)
  const launch = await launchCdpPipeBrowser({
    browserPath,
    args: options.noSandbox ? ['--no-sandbox'] : [],
    timeoutMs: options.timeoutMs,
  })
  const fixture = createFixture()
  const scenarios = [
    { id: 'happy-path', label: 'Happy path', domDrift: false, failureMode: false },
    { id: 'dom-drift', label: 'DOM drift', domDrift: true, failureMode: false },
    { id: 'failure-compensation', label: 'Failure + compensation', domDrift: false, failureMode: true },
  ]
  const results = []
  try {
    for (const scenario of scenarios) {
      const traditional = await runTraditionalScenario({
        connection: launch.connection,
        fixture,
        timeoutMs: options.timeoutMs,
        domDrift: scenario.domDrift,
        failureMode: scenario.failureMode,
      })
      const slime = await runSlimeScenario({
        connection: launch.connection,
        fixture,
        timeoutMs: options.timeoutMs,
        domDrift: scenario.domDrift,
        failureMode: scenario.failureMode,
      })
      results.push({ scenario, modes: { traditional, slime } })
    }
  } finally {
    await launch.dispose()
  }

  const report = {
    browser: launch.version?.product ?? 'unknown',
    targetSentence: TARGET_SENTENCE,
    scenarios: results,
  }
  if (options.json) {
    console.log(JSON.stringify(report, null, 2))
    return
  }

  const rows = results.flatMap(({ scenario, modes }) => [
    { scenario, result: modes.traditional },
    { scenario, result: modes.slime },
  ])
  console.log(`Browser: ${report.browser}`)
  console.log(formatTable(rows))
  console.log('')
  console.log('Notes:')
  console.log('- Real Edge/Chromium via CDP pipe; pages are served by Fetch interception, no network.')
  console.log('- Traditional mode uses real DOM snapshots and selector clicks; Slime uses semantic page extraction.')
  console.log('- ObsBytes/TextBytes are model-visible payload proxies, not tokenizer counts.')
}

main().catch((error) => {
  console.error(error?.stack ?? error)
  process.exitCode = 1
})
