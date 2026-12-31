#!/usr/bin/env node

import { Buffer } from 'node:buffer'
import process from 'node:process'
import { parseObjectRef } from '../src/contract.js'
import { createBrowserPart } from '../src/parts/browser.js'
import { createNotesPart } from '../src/parts/notes.js'
import { SlimeRuntime } from '../src/runtime.js'
import { createSlimeTools } from '../src/tools.js'
import { createCatalogPart } from '../experiments/real-model-ab/catalog.js'
import {
  BROKEN_URL,
  CATALOG_FINAL,
  CATALOG_INITIAL,
  CONTRACT_URL,
  LIFECYCLE_URL,
  LONG_WORKFLOW_TARGETS,
  SECURITY_URL,
  START_URL,
  TARGET_TITLE,
  TARGET_SENTENCE,
  createFixture,
  createLongFixture,
  createRecorder,
  createSemanticLoader,
  createTraditionalBrowser,
  createTraditionalCatalog,
  createTraditionalNotes,
  extractTargetSentence,
  firstSentence,
  findLink,
  summarizeCalls,
} from './comparison-fixture.mjs'

function parseArgs(argv) {
  const options = { json: false, help: false }
  for (const arg of argv) {
    if (arg === '--json') {
      options.json = true
      continue
    }
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    throw new Error(`Unknown option: ${arg}`)
  }
  return options
}

function printHelp() {
  console.log(`Usage: node scripts/compare-modes.mjs [options]

Options:
  --json    Print the full JSON report.
  --help    Show this help.
`)
}

function agentExec(callId) {
  return {
    agent: { id: 'comparison-session' },
    callId,
    signal: new AbortController().signal,
  }
}

async function runTraditionalScenario({ domDrift = false, failureMode = false } = {}) {
  const fixture = createFixture()
  const browser = createTraditionalBrowser(fixture, { domDrift })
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
    finalState: { noteCount, openTabs, noteBodyMatches },
    metrics: summarizeCalls(recorder.calls),
  }
}

async function runSlimeScenario({ domDrift = false, failureMode = false } = {}) {
  const fixture = createFixture()
  const runtime = new SlimeRuntime()
  runtime.register(createNotesPart())
  runtime.register(createBrowserPart({ loader: createSemanticLoader(fixture) }))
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
    finalState: { noteCount, openTabs, noteBodyMatches },
    metrics: summarizeCalls(recorder.calls),
  }
}

const LONG_TARGET_BYTES = LONG_WORKFLOW_TARGETS.reduce(
  (sum, target) => sum + Buffer.byteLength(target.sentence, 'utf8'),
  0,
)

function sameSources(left, right) {
  return Array.isArray(left)
    && left.length === right.length
    && left.every((value, index) => value === right[index])
}

async function runTraditionalLongScenario({ domDrift = false } = {}) {
  const fixture = createLongFixture()
  const browser = createTraditionalBrowser(fixture, { domDrift })
  const notes = createTraditionalNotes()
  const catalog = createTraditionalCatalog()
  const recorder = createRecorder()
  const call = (name, args, operation) => recorder.call(name, args, operation)
  let taskCompleted = false
  let cleanupSucceeded = true

  async function clickWithRecovery(linkName, pageSnapshot) {
    const link = findLink(pageSnapshot, linkName)
    try {
      await call('browser.click', { selector: link.selector }, () => browser.click(link.selector))
    } catch (error) {
      if (!domDrift) throw error
      const freshSnapshot = await call('browser.snapshot', {}, () => browser.snapshot())
      const freshLink = findLink(freshSnapshot, linkName)
      await call(
        'browser.click',
        { selector: freshLink.selector },
        () => browser.click(freshLink.selector),
      )
    }
  }

  try {
    await call('browser.goto', { url: START_URL }, () => browser.goto(START_URL))
    const startSnapshot = await call('browser.snapshot', {}, () => browser.snapshot())
    await clickWithRecovery('Part Contract', startSnapshot)

    const contractSnapshot = await call('browser.snapshot', {}, () => browser.snapshot())
    await call(
      'notes.save',
      { title: TARGET_TITLE, body: firstSentence(fixture.pages[CONTRACT_URL].semanticText) },
      () => notes.save({
        title: TARGET_TITLE,
        body: firstSentence(fixture.pages[CONTRACT_URL].semanticText),
      }),
    )
    await clickWithRecovery('Part Lifecycle', contractSnapshot)

    const lifecycleSnapshot = await call('browser.snapshot', {}, () => browser.snapshot())
    await call(
      'notes.save',
      {
        title: fixture.pages[LIFECYCLE_URL].title,
        body: firstSentence(fixture.pages[LIFECYCLE_URL].semanticText),
      },
      () => notes.save({
        title: fixture.pages[LIFECYCLE_URL].title,
        body: firstSentence(fixture.pages[LIFECYCLE_URL].semanticText),
      }),
    )
    const createdCatalog = await call(
      'catalog.create',
      {
        key: CATALOG_INITIAL.key,
        title: CATALOG_INITIAL.title,
        summary: CATALOG_INITIAL.summary,
        sources: [...CATALOG_INITIAL.sources],
      },
      () => catalog.create({
        key: CATALOG_INITIAL.key,
        title: CATALOG_INITIAL.title,
        summary: CATALOG_INITIAL.summary,
        sources: [...CATALOG_INITIAL.sources],
      }),
    )
    await clickWithRecovery('Security Model', lifecycleSnapshot)

    await call('browser.snapshot', {}, () => browser.snapshot())
    await call(
      'notes.save',
      {
        title: fixture.pages[SECURITY_URL].title,
        body: firstSentence(fixture.pages[SECURITY_URL].semanticText),
      },
      () => notes.save({
        title: fixture.pages[SECURITY_URL].title,
        body: firstSentence(fixture.pages[SECURITY_URL].semanticText),
      }),
    )
    await call(
      'catalog.update',
      {
        id: createdCatalog.id,
        summary: CATALOG_FINAL.summary,
        sources: [...CATALOG_FINAL.sources],
      },
      () => catalog.update({
        id: createdCatalog.id,
        summary: CATALOG_FINAL.summary,
        sources: [...CATALOG_FINAL.sources],
      }),
    )
    await call('browser.close', {}, () => browser.close())
    taskCompleted = true
  } catch {
    cleanupSucceeded = false
    try {
      await call('browser.close', {}, () => browser.close())
      cleanupSucceeded = true
    } catch {}
  }

  const finalNotes = notes.list()
  const finalCatalog = catalog.list()[0]
  const openTabs = browser.isOpen() ? 1 : 0
  const notesExact = finalNotes.length === LONG_WORKFLOW_TARGETS.length
    && LONG_WORKFLOW_TARGETS.every((target) => finalNotes.some((note) => (
      note.title === target.title && note.body === target.sentence
    )))
  const catalogFinalMatches = finalCatalog !== undefined
    && finalCatalog.summary === CATALOG_FINAL.summary
    && sameSources(finalCatalog.sources, CATALOG_FINAL.sources)
  const failedClicks = recorder.calls.filter((entry) => (
    entry.name === 'browser.click' && entry.result?.error !== undefined
  )).length
  const success = taskCompleted && notesExact && catalogFinalMatches && openTabs === 0

  return {
    mode: 'traditional',
    outcome: success ? 'completed' : 'failed',
    success,
    taskCompleted,
    cleanupSucceeded,
    domDriftRecovered: domDrift ? taskCompleted && failedClicks === 3 : null,
    approvalRequests: 0,
    domainEvents: 0,
    finalState: {
      noteCount: finalNotes.length,
      openTabs,
      notesExact,
      catalogFinalMatches,
      failedClicks,
    },
    metrics: summarizeCalls(recorder.calls, { targetBytes: LONG_TARGET_BYTES }),
  }
}

async function runSlimeLongScenario({ domDrift = false } = {}) {
  const fixture = createLongFixture()
  const runtime = new SlimeRuntime()
  runtime.register(createNotesPart())
  runtime.register(createCatalogPart())
  runtime.register(createBrowserPart({ loader: createSemanticLoader(fixture) }))
  const approvalRequests = []
  const approval = {
    async request(request) {
      approvalRequests.push(request)
      return 'allowed-once'
    },
  }
  const tools = createSlimeTools(runtime, { getApproval: () => approval })
  const invokeTool = tools.find((tool) => tool.name === 'slime_invoke')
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
      () => invokeTool.execute(args, agentExec(callId)),
    )
  }
  let tabId
  let taskCompleted = false
  let cleanupSucceeded = true

  try {
    const opened = await call('browser.open_url', { url: START_URL }, 'long-open')
    tabId = opened.result.tabId
    const startPage = await call('browser.read_page', { tabId }, 'long-read-start')
    const contractLink = startPage.result.links.find((link) => link.text === 'Part Contract')
    await call('browser.navigate', { tabId, url: contractLink.href }, 'long-nav-contract')

    const contractPage = await call('browser.read_page', { tabId }, 'long-read-contract')
    await call(
      'notes.create_note',
      { title: contractPage.result.title, body: firstSentence(contractPage.result.text) },
      'long-note-contract',
    )
    const lifecycleLink = contractPage.result.links.find((link) => link.text === 'Part Lifecycle')
    await call('browser.navigate', { tabId, url: lifecycleLink.href }, 'long-nav-lifecycle')

    const lifecyclePage = await call('browser.read_page', { tabId }, 'long-read-lifecycle')
    await call(
      'notes.create_note',
      { title: lifecyclePage.result.title, body: firstSentence(lifecyclePage.result.text) },
      'long-note-lifecycle',
    )
    const createdCatalog = await call(
      'catalog.create_entry',
      {
        key: CATALOG_INITIAL.key,
        title: CATALOG_INITIAL.title,
        summary: CATALOG_INITIAL.summary,
        sources: [...CATALOG_INITIAL.sources],
      },
      'long-catalog-create',
    )
    const securityLink = lifecyclePage.result.links.find((link) => link.text === 'Security Model')
    await call('browser.navigate', { tabId, url: securityLink.href }, 'long-nav-security')

    const securityPage = await call('browser.read_page', { tabId }, 'long-read-security')
    await call(
      'notes.create_note',
      { title: securityPage.result.title, body: firstSentence(securityPage.result.text) },
      'long-note-security',
    )
    await call(
      'catalog.update_entry',
      {
        ref: createdCatalog.result.entryRef,
        summary: CATALOG_FINAL.summary,
        sources: [...CATALOG_FINAL.sources],
      },
      'long-catalog-update',
    )
    await call(
      'browser.close_tab',
      { tabId },
      'long-close',
      'The long reading workflow is complete.',
    )
    taskCompleted = true
  } catch {
    cleanupSucceeded = false
    if (tabId !== undefined) {
      try {
        await call(
          'browser.close_tab',
          { tabId },
          'long-close-recovery',
          'Closing the tab after an unexpected failure.',
        )
        cleanupSucceeded = true
      } catch {}
    }
  }

  const notesPage = await runtime.query('notes', {}, {
    grants: runtime.readGrants('notes'),
    limit: 200,
  })
  const noteValues = notesPage.items.map((item) => item.value)
  const notesExact = noteValues.length === LONG_WORKFLOW_TARGETS.length
    && LONG_WORKFLOW_TARGETS.every((target) => noteValues.some((note) => (
      note.title === target.title && note.body === target.sentence
    )))
  const catalogEntry = await runtime.invoke('catalog.get_entry', {
    key: CATALOG_INITIAL.key,
  }, {
    grants: runtime.readGrants('catalog'),
  })
  const catalogFinalMatches = catalogEntry.result.summary === CATALOG_FINAL.summary
    && sameSources(catalogEntry.result.sources, CATALOG_FINAL.sources)
  const tabs = await runtime.invoke('browser.list_tabs', {}, {
    grants: runtime.readGrants('browser'),
  })
  const events = runtime.events({ limit: 100 }).events
  const openTabs = tabs.result.tabs.length
  const success = taskCompleted
    && notesExact
    && catalogFinalMatches
    && openTabs === 0

  return {
    mode: 'slime',
    outcome: success ? 'completed' : 'failed',
    success,
    taskCompleted,
    cleanupSucceeded,
    domDriftRecovered: domDrift ? taskCompleted : null,
    approvalRequests: approvalRequests.length,
    domainEvents: events.length,
    finalState: {
      noteCount: noteValues.length,
      openTabs,
      notesExact,
      catalogFinalMatches,
    },
    metrics: summarizeCalls(recorder.calls, { targetBytes: LONG_TARGET_BYTES }),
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

  const scenarios = [
    { id: 'happy-path', label: 'Happy path', domDrift: false, failureMode: false },
    { id: 'dom-drift', label: 'DOM drift', domDrift: true, failureMode: false },
    { id: 'failure-compensation', label: 'Failure + compensation', domDrift: false, failureMode: true },
    { id: 'long-workflow', label: 'Long workflow', domDrift: true, failureMode: false, long: true },
  ]
  const results = []
  for (const scenario of scenarios) {
    const traditional = scenario.long
      ? await runTraditionalLongScenario({ domDrift: scenario.domDrift })
      : await runTraditionalScenario({
        domDrift: scenario.domDrift,
        failureMode: scenario.failureMode,
      })
    const slime = scenario.long
      ? await runSlimeLongScenario({ domDrift: scenario.domDrift })
      : await runSlimeScenario({
        domDrift: scenario.domDrift,
        failureMode: scenario.failureMode,
      })
    results.push({ scenario, modes: { traditional, slime } })
  }

  const report = {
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
  console.log(formatTable(rows))
  console.log('')
  console.log('Notes:')
  console.log('- Deterministic in-process fixture; no LLM randomness or real browser latency.')
  console.log('- ObsBytes/TextBytes are model-visible payload proxies, not tokenizer counts.')
  console.log('- DOM drift: traditional selector becomes stale and must re-snapshot; Slime uses the semantic link href.')
  console.log('- Failure + compensation: both clean up; Slime enforces approvals and emits domain events.')
  console.log('- Long workflow: four pages, three notes, catalog create/update, per-page drift, and cross-part references.')
}

main().catch((error) => {
  console.error(error?.stack ?? error)
  process.exitCode = 1
})
