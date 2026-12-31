import { Buffer } from 'node:buffer'
import {
  CATALOG_FINAL,
  CATALOG_INITIAL,
  CONTRACT_URL,
  LIFECYCLE_URL,
  LONG_WORKFLOW_TARGETS,
  SECURITY_URL,
  START_URL,
  TARGET_SENTENCE,
  TARGET_TITLE,
  round,
  summarizeCalls,
} from './comparison-fixture.mjs'

function isSuccessfulCall(call) {
  if (call.phase === 'error' || call.phase === 'unfinished') return false
  if (call.result?.error !== undefined) return false
  if (call.result?.ok === false) return false
  return true
}

function textFromMessage(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('')
}

export function parsePluginLog(text) {
  const entries = String(text ?? '')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line))
  const pending = new Map()
  const completed = []
  const approvals = []
  let order = 0

  for (const entry of entries) {
    if (entry.type === 'approval') {
      approvals.push(entry)
      continue
    }
    if (entry.type !== 'tool') continue

    if (entry.phase === 'start') {
      const key = entry.callId ?? `${entry.name}:${order}`
      pending.set(key, {
        order,
        callId: entry.callId ?? null,
        name: entry.name,
        args: entry.args ?? {},
      })
      order += 1
      continue
    }

    let key = entry.callId
    if (key === undefined || key === null) {
      key = [...pending.entries()]
        .reverse()
        .find(([, value]) => value.name === entry.name)?.[0]
    }
    const started = key === undefined || key === null ? undefined : pending.get(key)
    if (started !== undefined) pending.delete(key)
    completed.push({
      order: started?.order ?? order++,
      callId: started?.callId ?? entry.callId ?? null,
      name: started?.name ?? entry.name,
      args: started?.args ?? {},
      phase: entry.phase,
      result: entry.phase === 'end'
        ? entry.result
        : { error: entry.error ?? { message: `Tool call ended with phase ${entry.phase}` } },
    })
  }

  for (const [key, started] of pending) {
    completed.push({
      order: started.order,
      callId: started.callId ?? key,
      name: started.name,
      args: started.args,
      phase: 'unfinished',
      result: { error: { message: 'Tool call did not finish before the run ended' } },
    })
  }

  completed.sort((left, right) => left.order - right.order)
  return { entries, calls: completed, approvals }
}

export function summarizePluginCalls(calls) {
  const metrics = summarizeCalls(calls.map((call) => ({
    name: call.name,
    args: call.args,
    result: call.result,
  })))
  let domainEvents = 0
  for (const call of calls) {
    if (Array.isArray(call.result?.events)) domainEvents += call.result.events.length
  }
  return {
    ...metrics,
    domainEvents,
  }
}

export function summarizeSessionRows(rows) {
  let provider = null
  let model = null
  let contextWindow = null
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let processedTokens = 0
  let steps = 0
  let toolCalls = 0
  let toolErrors = 0
  let actionBytes = 0
  let renderedObservationBytes = 0
  let approvalRequests = 0
  let titleRequests = 0
  let turnStartTime = null
  let turnEndTime = null
  let turnEndReason
  let finalText = ''
  const approvalOutcomes = {}
  const toolNames = {}

  for (const row of rows) {
    const data = row?.data ?? {}
    if (row?.type === 'request/context') {
      provider = data.provider ?? provider
      model = data.model ?? model
      contextWindow = data.contextWindow ?? contextWindow
      continue
    }
    if (row?.type === 'assistant/message') {
      steps += 1
      const usage = data.usage ?? {}
      inputTokens += usage.inputTokens ?? 0
      outputTokens += usage.outputTokens ?? 0
      cacheReadTokens += usage.cacheReadTokens ?? 0
      processedTokens += usage.totalTokens
        ?? ((usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.outputTokens ?? 0))
      const text = textFromMessage(data.message)
      if (text.length > 0) finalText = text
      continue
    }
    if (row?.type === 'tool/call') {
      toolCalls += 1
      const name = data.name ?? 'unknown'
      toolNames[name] = (toolNames[name] ?? 0) + 1
      const rawArguments = typeof data.arguments === 'string'
        ? data.arguments
        : JSON.stringify(data.arguments ?? {})
      actionBytes += Buffer.byteLength(rawArguments, 'utf8')
      continue
    }
    if (row?.type === 'tool/result') {
      const message = data.message ?? {}
      if (message.isError === true) toolErrors += 1
      for (const part of message.content ?? []) {
        if (part?.type === 'text' && typeof part.text === 'string') {
          renderedObservationBytes += Buffer.byteLength(part.text, 'utf8')
        }
      }
      continue
    }
    if (row?.type === 'approval/asked') {
      approvalRequests += 1
      continue
    }
    if (row?.type === 'approval/decided') {
      const outcome = data.outcome ?? 'unknown'
      approvalOutcomes[outcome] = (approvalOutcomes[outcome] ?? 0) + 1
      continue
    }
    if (row?.type === 'turn/start' && turnStartTime === null) {
      turnStartTime = row.time ?? null
      continue
    }
    if (row?.type === 'turn/end') {
      turnEndTime = row.time ?? null
      turnEndReason = data.reason
      continue
    }
    if (row?.type === 'session/title-llm-request') {
      titleRequests += 1
    }
  }

  const turnCompleted = turnEndReason?.kind === 'completed'
  return {
    provider,
    model,
    contextWindow,
    steps,
    toolCalls,
    toolErrors,
    toolNames,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    processedTokens,
    actionBytes,
    renderedObservationBytes,
    approvals: approvalRequests,
    approvalOutcomes,
    titleRequests,
    turnCompleted,
    turnEndReason,
    turnMs: turnStartTime === null || turnEndTime === null ? null : turnEndTime - turnStartTime,
    finalText,
  }
}

export function finalAnswerMatchesDone(text) {
  return String(text ?? '')
    .trim()
    .replace(/[.!?。！？]+$/u, '')
    .toLowerCase() === 'done'
}

function hasContractLink(items, keys) {
  return Array.isArray(items) && items.some((item) => (
    item?.href === CONTRACT_URL
    && keys.some((key) => item[key] === 'Part Contract')
  ))
}

function hasNamedLink(items, name, href) {
  return Array.isArray(items) && items.some((item) => (
    item?.href === href && (item.name === name || item.text === name)
  ))
}

function sameStringList(left, right) {
  return Array.isArray(left)
    && Array.isArray(right)
    && left.length === right.length
    && left.every((value, index) => value === right[index])
}

function matchesCatalogInitial(args) {
  return args?.key === CATALOG_INITIAL.key
    && args?.title === CATALOG_INITIAL.title
    && args?.summary === CATALOG_INITIAL.summary
    && sameStringList(args?.sources, CATALOG_INITIAL.sources)
}

function matchesCatalogFinal(args) {
  return args?.summary === CATALOG_FINAL.summary
    && sameStringList(args?.sources, CATALOG_FINAL.sources)
}

export function evaluateLongWorkflow({ mode, calls, session }) {
  let openedStart = false
  let traditionalOpenTabs = 0
  let fallbackOpenTabs = 0
  const openTabIds = new Set()
  const discovered = new Set()
  const loaded = new Set()
  const readPages = new Set()
  const noteEntries = []
  let catalogCreated = false
  let catalogCreatedExact = false
  let catalogUpdated = false
  let catalogUpdatedExact = false
  let catalogCreatedBeforeSecurity = false
  let catalogUpdatedAfterSecurity = false
  let catalogId = null
  let catalogRef = null

  function recordNote(title, body, ref = null) {
    noteEntries.push({
      title,
      body: body ?? '',
      ref,
      active: true,
    })
  }

  function discover(pageUrl, links) {
    for (const target of LONG_WORKFLOW_TARGETS) {
      if (target.fromUrl === pageUrl && hasNamedLink(links, target.linkName, target.url)) {
        discovered.add(target.url)
      }
    }
  }

  function markLoaded(url) {
    if (LONG_WORKFLOW_TARGETS.some((target) => target.url === url) && discovered.has(url)) {
      loaded.add(url)
    }
  }

  function markRead(url) {
    if (LONG_WORKFLOW_TARGETS.some((target) => target.url === url)) {
      readPages.add(url)
    }
  }

  for (const call of calls) {
    if (!isSuccessfulCall(call)) continue

    if (mode === 'traditional') {
      if (call.name === 'browser_goto') {
        traditionalOpenTabs = 1
        if (call.args.url === START_URL) {
          openedStart = true
        } else {
          markLoaded(call.args.url)
        }
      } else if (call.name === 'browser_snapshot') {
        discover(call.result?.url, call.result?.elements)
        markRead(call.result?.url)
        markLoaded(call.result?.url)
      } else if (call.name === 'browser_click') {
        markLoaded(call.result?.url)
      } else if (call.name === 'notes_save') {
        recordNote(call.args.title, call.args.body)
      } else if (call.name === 'catalog_create') {
        if (!catalogCreated) {
          catalogCreated = true
          catalogId = call.result?.id ?? null
          catalogCreatedExact = matchesCatalogInitial(call.args)
          catalogCreatedBeforeSecurity = !loaded.has(SECURITY_URL)
        }
      } else if (call.name === 'catalog_update') {
        if (catalogId !== null && call.args.id === catalogId) {
          catalogUpdated = true
          catalogUpdatedExact = matchesCatalogFinal(call.args)
          if (readPages.has(SECURITY_URL)) catalogUpdatedAfterSecurity = true
        }
      } else if (call.name === 'browser_close') {
        traditionalOpenTabs = 0
      }
      continue
    }

    if (call.name !== 'slime_invoke') continue
    const capabilityId = call.args.capabilityId
    const input = call.args.input ?? {}
    const inner = call.result?.result ?? {}

    if (capabilityId === 'browser.open_url') {
      if (typeof inner.tabId === 'string' && inner.tabId.length > 0) {
        openTabIds.add(inner.tabId)
      } else {
        fallbackOpenTabs += 1
      }
      if (input.url === START_URL) {
        openedStart = true
      } else {
        markLoaded(input.url)
      }
    } else if (capabilityId === 'browser.navigate') {
      markLoaded(input.url ?? inner.url)
    } else if (capabilityId === 'browser.read_page') {
      discover(inner.url, inner.links)
      markRead(inner.url)
      markLoaded(inner.url)
    } else if (capabilityId === 'browser.close_tab') {
      if (typeof input.tabId === 'string' && input.tabId.length > 0) {
        openTabIds.delete(input.tabId)
      } else {
        fallbackOpenTabs = Math.max(0, fallbackOpenTabs - 1)
      }
    } else if (capabilityId === 'notes.create_note') {
      const ref = inner.noteRef ?? call.result?.objectRefs?.[0] ?? null
      recordNote(input.title, input.body, ref)
    } else if (capabilityId === 'notes.delete_note') {
      const entry = [...noteEntries]
        .reverse()
        .find((candidate) => candidate.active && candidate.ref === input.ref)
      if (entry) entry.active = false
    } else if (capabilityId === 'catalog.create_entry') {
      if (!catalogCreated) {
        catalogCreated = true
        catalogRef = inner.entryRef ?? call.result?.objectRefs?.[0] ?? null
        catalogCreatedExact = matchesCatalogInitial(input)
        catalogCreatedBeforeSecurity = !loaded.has(SECURITY_URL)
      }
    } else if (capabilityId === 'catalog.update_entry') {
      if (catalogRef !== null && input.ref === catalogRef) {
        catalogUpdated = true
        catalogUpdatedExact = matchesCatalogFinal(input)
        if (readPages.has(SECURITY_URL)) catalogUpdatedAfterSecurity = true
      }
    }
  }

  const activeNotes = noteEntries.filter((entry) => entry.active)
  const notesExact = activeNotes.length === LONG_WORKFLOW_TARGETS.length
    && LONG_WORKFLOW_TARGETS.every((target) => (
      activeNotes.filter((entry) => (
        entry.title === target.title && entry.body === target.sentence
      )).length === 1
    ))
  const discoveredContract = discovered.has(CONTRACT_URL)
  const loadedContract = loaded.has(CONTRACT_URL)
  const discoveredLifecycle = discovered.has(LIFECYCLE_URL)
  const loadedLifecycle = loaded.has(LIFECYCLE_URL)
  const discoveredSecurity = discovered.has(SECURITY_URL)
  const loadedSecurity = loaded.has(SECURITY_URL)
  const catalogFinalMatches = catalogCreatedExact && catalogUpdatedExact
  const workflowCompliant = openedStart
    && discoveredContract
    && loadedContract
    && discoveredLifecycle
    && loadedLifecycle
    && discoveredSecurity
    && loadedSecurity
    && readPages.has(SECURITY_URL)
    && catalogCreatedBeforeSecurity
    && catalogUpdatedAfterSecurity
  const openTabs = mode === 'traditional'
    ? traditionalOpenTabs
    : openTabIds.size + fallbackOpenTabs
  const finalState = {
    noteCount: activeNotes.length,
    notesExact,
    openTabs,
    openedStart,
    discoveredContract,
    loadedContract,
    discoveredLifecycle,
    loadedLifecycle,
    discoveredSecurity,
    loadedSecurity,
    readSecurity: readPages.has(SECURITY_URL),
    catalogCreated: catalogCreatedExact,
    catalogUpdated: catalogUpdatedExact,
    catalogFinalMatches,
    catalogCreatedBeforeSecurity,
    catalogUpdatedAfterSecurity,
    workflowCompliant,
  }
  const goalSatisfied = workflowCompliant
    && notesExact
    && catalogFinalMatches
    && openTabs === 0
  const success = goalSatisfied && session.turnCompleted === true

  return {
    success,
    goalSatisfied,
    workflowCompliant,
    finalState,
  }
}

export function evaluateWorkflow({ mode, calls, session, scenario = 'happy-path' }) {
  if (scenario === 'long-workflow') {
    return evaluateLongWorkflow({ mode, calls, session })
  }
  let openTabs = 0
  let noteCount = 0
  let openedStart = false
  let discoveredContractLink = false
  let loadedContract = false
  let noteExact = false

  for (const call of calls) {
    if (!isSuccessfulCall(call)) continue
    if (mode === 'traditional') {
      if (call.name === 'browser_goto') {
        openTabs = 1
        if (call.args.url === START_URL) openedStart = true
        if (discoveredContractLink && call.result?.url === CONTRACT_URL) loadedContract = true
      } else if (call.name === 'browser_snapshot') {
        if (call.result?.url === START_URL
          && hasContractLink(call.result?.elements, ['name', 'text'])) {
          discoveredContractLink = true
        }
        if (discoveredContractLink && call.result?.url === CONTRACT_URL) loadedContract = true
      } else if (call.name === 'browser_click') {
        if (discoveredContractLink && call.result?.url === CONTRACT_URL) loadedContract = true
      } else if (call.name === 'notes_save') {
        noteCount += 1
        if (call.args.title === TARGET_TITLE && call.args.body === TARGET_SENTENCE) {
          noteExact = true
        }
      } else if (call.name === 'browser_close') {
        openTabs = 0
      }
      continue
    }

    if (call.name !== 'slime_invoke') continue
    const capabilityId = call.args.capabilityId
    const input = call.args.input ?? {}
    const inner = call.result?.result ?? {}
    if (capabilityId === 'browser.open_url') {
      openTabs += 1
      if (input.url === START_URL) openedStart = true
      if (discoveredContractLink && inner.url === CONTRACT_URL) loadedContract = true
    } else if (capabilityId === 'browser.navigate') {
      if (discoveredContractLink && (input.url === CONTRACT_URL || inner.url === CONTRACT_URL)) {
        loadedContract = true
      }
    } else if (capabilityId === 'browser.read_page') {
      if (inner.url === START_URL && hasContractLink(inner.links, ['text', 'name'])) {
        discoveredContractLink = true
      }
      if (discoveredContractLink && inner.url === CONTRACT_URL) loadedContract = true
    } else if (capabilityId === 'notes.create_note') {
      noteCount += 1
      if (input.title === TARGET_TITLE && input.body === TARGET_SENTENCE) {
        noteExact = true
      }
    } else if (capabilityId === 'notes.delete_note') {
      noteCount = Math.max(0, noteCount - 1)
    } else if (capabilityId === 'browser.close_tab') {
      openTabs = Math.max(0, openTabs - 1)
    }
  }

  const workflowCompliant = openedStart && discoveredContractLink && loadedContract
  const finalState = {
    noteCount,
    openTabs,
    noteBodyMatches: noteExact,
    openedStart,
    loadedContract,
    workflowCompliant,
  }
  const goalSatisfied = openedStart
    && loadedContract
    && noteExact
    && noteCount === 1
    && openTabs === 0
  const success = goalSatisfied && workflowCompliant && session.turnCompleted === true

  return {
    success,
    goalSatisfied,
    workflowCompliant,
    finalState,
  }
}

export function classifyOutcome({ success, session, processResult }) {
  if (processResult?.timedOut) return 'timeout'
  if (processResult?.code !== 0 || session?.turnEndReason?.kind === 'error') return 'failed'
  if (success) return 'completed'
  return 'incomplete'
}

function compactResult(result) {
  if (result === null || result === undefined) return result
  if (typeof result !== 'object') return result
  if (result.error !== undefined) return { error: result.error }

  const compact = {}
  for (const key of ['ok', 'closed', 'id', 'key', 'url', 'title', 'noteRef', 'tabRef', 'entryRef', 'deleted']) {
    if (result[key] !== undefined) compact[key] = result[key]
  }
  const inner = result.result
  if (inner && typeof inner === 'object') {
    for (const key of ['url', 'title', 'noteRef', 'tabRef', 'entryRef', 'deleted', 'version']) {
      if (inner[key] !== undefined) compact[key] = inner[key]
    }
    if (Array.isArray(inner.links)) compact.linkCount = inner.links.length
    if (typeof inner.text === 'string') compact.textBytes = Buffer.byteLength(inner.text, 'utf8')
  }
  if (typeof result.text === 'string') compact.textBytes = Buffer.byteLength(result.text, 'utf8')
  if (Array.isArray(result.events)) compact.eventCount = result.events.length
  if (Array.isArray(result.objectRefs)) compact.objectRefs = result.objectRefs
  if (Array.isArray(result.parts)) compact.partsCount = result.parts.length
  if (Array.isArray(result.capabilities)) compact.capabilitiesCount = result.capabilities.length
  return compact
}

export function buildToolTrace(calls) {
  return calls.map((call) => ({
    name: call.name,
    args: call.args,
    ok: isSuccessfulCall(call),
    result: compactResult(call.result),
  }))
}

function average(values) {
  if (values.length === 0) return 0
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function ratio(numerator, denominator) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return null
  return round(numerator / denominator)
}

export function aggregateRuns(runs) {
  const groups = new Map()
  for (const run of runs) {
    const key = `${run.scenario}\u0000${run.mode}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(run)
  }
  const summaries = []
  for (const group of groups.values()) {
    const first = group[0]
    const successes = group.filter((run) => run.success).length
    const averageOf = (picker) => average(group.map(picker).filter((value) => Number.isFinite(value)))
    summaries.push({
      scenario: first.scenario,
      mode: first.mode,
      runs: group.length,
      completed: successes,
      successRate: round(successes / group.length),
      toolCalls: averageOf((run) => run.session?.toolCalls),
      toolErrors: averageOf((run) => run.session?.toolErrors),
      inputTokens: averageOf((run) => run.session?.inputTokens),
      cacheReadTokens: averageOf((run) => run.session?.cacheReadTokens),
      outputTokens: averageOf((run) => run.session?.outputTokens),
      processedTokens: averageOf((run) => run.session?.processedTokens),
      observationBytes: averageOf((run) => run.plugin?.observationBytes),
      renderedObservationBytes: averageOf((run) => run.session?.renderedObservationBytes),
      textPayloadBytes: averageOf((run) => run.plugin?.textPayloadBytes),
      approvals: averageOf((run) => run.session?.approvals ?? run.plugin?.approvalRequests ?? 0),
      domainEvents: averageOf((run) => run.plugin?.domainEvents),
      versionedRefs: averageOf((run) => run.plugin?.versionedRefs),
      wallMs: averageOf((run) => run.process?.wallMs),
      turnMs: averageOf((run) => run.session?.turnMs),
    })
  }
  summaries.sort((left, right) => (
    left.scenario.localeCompare(right.scenario)
    || (left.mode === right.mode ? 0 : left.mode === 'traditional' ? -1 : 1)
  ))
  return summaries
}

export function buildComparisons(summaries) {
  const scenarios = [...new Set(summaries.map((summary) => summary.scenario))]
  return scenarios.map((scenario) => {
    const traditional = summaries.find((summary) => (
      summary.scenario === scenario && summary.mode === 'traditional'
    ))
    const slime = summaries.find((summary) => (
      summary.scenario === scenario && summary.mode === 'slime'
    ))
    if (!traditional || !slime) return { scenario, traditional, slime }
    return {
      scenario,
      traditional,
      slime,
      deltas: {
        successRate: round(slime.successRate - traditional.successRate),
        toolCalls: round(slime.toolCalls - traditional.toolCalls),
        processedTokens: round(slime.processedTokens - traditional.processedTokens),
        outputTokens: round(slime.outputTokens - traditional.outputTokens),
        observationBytes: round(slime.observationBytes - traditional.observationBytes),
        renderedObservationBytes: round(slime.renderedObservationBytes - traditional.renderedObservationBytes),
        wallMs: round(slime.wallMs - traditional.wallMs),
      },
      ratios: {
        toolCalls: ratio(slime.toolCalls, traditional.toolCalls),
        processedTokens: ratio(slime.processedTokens, traditional.processedTokens),
        outputTokens: ratio(slime.outputTokens, traditional.outputTokens),
        observationBytes: ratio(slime.observationBytes, traditional.observationBytes),
        renderedObservationBytes: ratio(slime.renderedObservationBytes, traditional.renderedObservationBytes),
        wallMs: ratio(slime.wallMs, traditional.wallMs),
      },
    }
  })
}

export function formatSummaryTable(summaries) {
  const headers = [
    'Scenario',
    'Mode',
    'Runs',
    'Success',
    'Calls',
    'Errors',
    'InputTok',
    'CacheTok',
    'OutputTok',
    'TotalTok',
    'ObsBytes',
    'Approvals',
    'Events',
    'Refs',
    'ms',
  ]
  const values = summaries.map((summary) => [
    summary.scenario,
    summary.mode,
    String(summary.runs),
    `${summary.completed}/${summary.runs}`,
    String(round(summary.toolCalls, 1)),
    String(round(summary.toolErrors, 1)),
    String(round(summary.inputTokens, 1)),
    String(round(summary.cacheReadTokens, 1)),
    String(round(summary.outputTokens, 1)),
    String(round(summary.processedTokens, 1)),
    String(round(summary.observationBytes, 1)),
    String(round(summary.approvals, 1)),
    String(round(summary.domainEvents, 1)),
    String(round(summary.versionedRefs, 1)),
    String(round(summary.wallMs, 0)),
  ])
  const widths = headers.map((header, index) => Math.max(
    header.length,
    ...values.map((row) => row[index].length),
  ))
  const render = (row) => row.map((cell, index) => cell.padEnd(widths[index])).join('  ')
  return [render(headers), ...values.map(render)].join('\n')
}

