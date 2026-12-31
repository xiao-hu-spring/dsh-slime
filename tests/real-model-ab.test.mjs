import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply as applyApproval } from '../experiments/real-model-ab/approval.js'
import {
  CATALOG_FINAL,
  CATALOG_INITIAL,
  CONTRACT_URL,
  LIFECYCLE_URL,
  LIFECYCLE_SENTENCE,
  SECURITY_URL,
  SECURITY_SENTENCE,
  START_URL,
  TARGET_SENTENCE,
  TARGET_TITLE,
  createFixture,
  extractTargetSentence,
  firstSentence,
  findLink,
} from '../experiments/real-model-ab/fixture.js'
import { apply as applySlime } from '../experiments/real-model-ab/slime.js'
import { apply as applyTraditional } from '../experiments/real-model-ab/traditional.js'
import { parseObjectRef } from '../src/contract.js'
import {
  buildToolTrace,
  classifyOutcome,
  evaluateWorkflow,
  finalAnswerMatchesDone,
  parsePluginLog,
  summarizePluginCalls,
  summarizeSessionRows,
} from '../scripts/real-model-analysis.mjs'

async function withTempDir(callback) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-slime-ab-test-'))
  try {
    await callback(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function fakeToolContext(approval) {
  const tools = []
  return {
    tools,
    ctx: {
      tools: {
        register(tool) {
          tools.push(tool)
        },
      },
      get(name) {
        return name === 'approval' ? approval : undefined
      },
    },
  }
}

test('real-model experiment package declares both mode plugins', async () => {
  const pkg = JSON.parse(await readFile(
    new URL('../experiments/real-model-ab/package.json', import.meta.url),
    'utf8',
  ))
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.exports['./traditional'], './traditional.js')
  assert.equal(pkg.exports['./slime'], './slime.js')
  assert.equal(pkg.exports['./approval'], './approval.js')
  const bundlePatch = await readFile(
    new URL('../experiments/real-model-ab/cordis.patch.yml', import.meta.url),
    'utf8',
  )
  assert.match(bundlePatch, /dsh-slime-ab\/approval\b/)
  assert.match(bundlePatch, /dsh-slime-ab\/traditional\b/)
  assert.match(bundlePatch, /dsh-slime-ab\/slime\b/)
  const slimePatch = await readFile(
    new URL('../experiments/real-model-ab/patches/slime.yml', import.meta.url),
    'utf8',
  )
  assert.match(slimePatch, /id: ab-traditional\n  disabled: true/)
  assert.match(slimePatch, /id: tool-pwsh\n  disabled: true/)
})

test('traditional tools recover from DOM drift and satisfy the workflow', async () => {
  await withTempDir(async (dir) => {
    const logPath = join(dir, 'traditional.jsonl')
    const { ctx, tools } = fakeToolContext()
    applyTraditional(ctx, {
      mode: 'traditional',
      scenario: 'dom-drift',
      logPath,
    })
    const byName = new Map(tools.map((tool) => [tool.name, tool]))
    assert.deepEqual([...byName.keys()], [
      'browser_goto',
      'browser_snapshot',
      'browser_click',
      'notes_save',
      'browser_close',
    ])

    const exec = (callId) => ({ callId })
    const opened = await byName.get('browser_goto').execute({ url: START_URL }, exec('c1'))
    assert.equal(opened.url, START_URL)

    const firstSnapshot = await byName.get('browser_snapshot').execute({}, exec('c2'))
    const staleLink = findLink(firstSnapshot, 'Part Contract')
    assert.equal(staleLink.selector, '#contract-link')
    await assert.rejects(
      byName.get('browser_click').execute({ selector: staleLink.selector }, exec('c3')),
      /Selector not found/,
    )

    const secondSnapshot = await byName.get('browser_snapshot').execute({}, exec('c4'))
    const freshLink = findLink(secondSnapshot, 'Part Contract')
    assert.equal(freshLink.selector, '#contract-link-v2')
    const navigated = await byName.get('browser_click').execute({
      selector: freshLink.selector,
    }, exec('c5'))
    assert.equal(navigated.title, TARGET_TITLE)

    const contractSnapshot = await byName.get('browser_snapshot').execute({}, exec('c6'))
    const sentence = extractTargetSentence(contractSnapshot.text)
    assert.equal(sentence, TARGET_SENTENCE)
    await byName.get('notes_save').execute({
      title: TARGET_TITLE,
      body: sentence,
    }, exec('c7'))
    await byName.get('browser_close').execute({}, exec('c8'))

    const log = parsePluginLog(await readFile(logPath, 'utf8'))
    assert.equal(log.calls.length, 8)
    const metrics = summarizePluginCalls(log.calls)
    assert.equal(metrics.toolCalls, 8)
    assert.equal(metrics.domainEvents, 0)
    assert.equal(metrics.versionedRefs, 0)
    assert.ok(metrics.observationBytes > 0)

    const workflow = evaluateWorkflow({
      mode: 'traditional',
      calls: log.calls,
      session: { turnCompleted: true },
    })
    assert.equal(workflow.success, true)
    assert.equal(workflow.workflowCompliant, true)
    assert.deepEqual(workflow.finalState, {
      noteCount: 1,
      openTabs: 0,
      noteBodyMatches: true,
      openedStart: true,
      loadedContract: true,
      workflowCompliant: true,
    })
    const trace = buildToolTrace(log.calls)
    assert.equal(trace.find((call) => call.name === 'browser_click' && call.ok === false).ok, false)
  })
})

test('Slime tools run the real runtime flow with approval and domain events', async () => {
  await withTempDir(async (dir) => {
    const logPath = join(dir, 'slime.jsonl')
    const approvalRequests = []
    const approval = {
      async request(request) {
        approvalRequests.push(request)
        return 'allowed-once'
      },
    }
    const { ctx, tools } = fakeToolContext(approval)
    applySlime(ctx, {
      mode: 'slime',
      scenario: 'happy-path',
      logPath,
    })
    const byName = new Map(tools.map((tool) => [tool.name, tool]))
    assert.deepEqual([...byName.keys()], [
      'slime_list_parts',
      'slime_read_context',
      'slime_search',
      'slime_invoke',
    ])

    const listed = await byName.get('slime_list_parts').execute({}, {})
    assert.equal(listed.parts.length, 2)
    assert.equal(listed.capabilities.length, 17)
    assert.equal(
      listed.capabilities.some((capability) => 'outputSchema' in capability),
      false,
    )
    assert.equal(listed.capabilities.some((capability) => 'partId' in capability), false)
    const renderedList = byName.get('slime_list_parts').output.render({}, listed)
    assert.equal(renderedList[0].text.includes('\n'), false)
    assert.ok(Buffer.byteLength(renderedList[0].text, 'utf8') < 5000)
    assert.deepEqual(JSON.parse(renderedList[0].text), listed)
    assert.ok(Buffer.byteLength(JSON.stringify(listed, null, 2), 'utf8') < 8000)

    let callNumber = 0
    const invoke = (capabilityId, input, justification) => {
      callNumber += 1
      const args = {
        capabilityId,
        input,
        ...(justification === undefined ? {} : { justification }),
      }
      return byName.get('slime_invoke').execute(args, {
        agent: { id: 'real-model-ab-test' },
        callId: `call-${callNumber}`,
        signal: new AbortController().signal,
      })
    }

    const opened = await invoke('browser.open_url', { url: START_URL })
    const tabId = opened.result.tabId
    assert.equal(tabId, 'tab_001')
    assert.equal(parseObjectRef(opened.result.tabRef).objectId, tabId)
    const firstPage = await invoke('browser.read_page', {})
    const link = firstPage.result.links.find((item) => item.text === 'Part Contract')
    assert.ok(link)
    await invoke('browser.navigate', { tabId, url: link.href })
    const secondPage = await invoke('browser.read_page', {})
    const sentence = extractTargetSentence(secondPage.result.text)
    assert.equal(sentence, TARGET_SENTENCE)
    await invoke('notes.create_note', { title: TARGET_TITLE, body: sentence })
    await invoke('browser.close_tab', { tabId }, 'The reading session is complete.')

    assert.equal(approvalRequests.length, 1)
    assert.match(approvalRequests[0].reason, /browser\.close_tab/)

    const log = parsePluginLog(await readFile(logPath, 'utf8'))
    const metrics = summarizePluginCalls(log.calls)
    assert.equal(metrics.domainEvents, 4)
    assert.equal(metrics.versionedRefs, 5)
    assert.ok(metrics.textPayloadBytes > 0)

    const workflow = evaluateWorkflow({
      mode: 'slime',
      calls: log.calls,
      session: { turnCompleted: true },
    })
    assert.equal(workflow.success, true)
    assert.equal(workflow.workflowCompliant, true)
    assert.equal(workflow.finalState.noteCount, 1)
    assert.equal(workflow.finalState.openTabs, 0)
  })
})

test('traditional tools run the long workflow with per-page DOM drift and catalog versioning', async () => {
  await withTempDir(async (dir) => {
    const logPath = join(dir, 'traditional-long.jsonl')
    const { ctx, tools } = fakeToolContext()
    applyTraditional(ctx, {
      mode: 'traditional',
      scenario: 'long-workflow',
      logPath,
    })
    const byName = new Map(tools.map((tool) => [tool.name, tool]))
    assert.deepEqual([...byName.keys()], [
      'browser_goto',
      'browser_snapshot',
      'browser_click',
      'notes_save',
      'catalog_create',
      'catalog_update',
      'browser_close',
    ])

    let callNumber = 0
    const exec = () => ({ callId: `long-c${++callNumber}` })
    const goto = (url) => byName.get('browser_goto').execute({ url }, exec())
    const snapshot = () => byName.get('browser_snapshot').execute({}, exec())
    const click = (selector) => byName.get('browser_click').execute({ selector }, exec())
    const clickWithDrift = async (pageSnapshot, name) => {
      const stale = findLink(pageSnapshot, name)
      await assert.rejects(click(stale.selector), /Selector not found/)
      const freshSnapshot = await snapshot()
      const fresh = findLink(freshSnapshot, name)
      assert.match(fresh.selector, /-v2$/)
      return click(fresh.selector)
    }

    await goto(START_URL)
    const startSnapshot = await snapshot()
    await clickWithDrift(startSnapshot, 'Part Contract')

    const contractSnapshot = await snapshot()
    assert.ok(contractSnapshot.text.includes(TARGET_SENTENCE))
    await byName.get('notes_save').execute({
      title: TARGET_TITLE,
      body: TARGET_SENTENCE,
    }, exec())
    await clickWithDrift(contractSnapshot, 'Part Lifecycle')

    const lifecycleSnapshot = await snapshot()
    assert.ok(lifecycleSnapshot.text.includes(LIFECYCLE_SENTENCE))
    await byName.get('notes_save').execute({
      title: 'Part Lifecycle',
      body: LIFECYCLE_SENTENCE,
    }, exec())
    const createdCatalog = await byName.get('catalog_create').execute({
      key: CATALOG_INITIAL.key,
      title: CATALOG_INITIAL.title,
      summary: CATALOG_INITIAL.summary,
      sources: [...CATALOG_INITIAL.sources],
    }, exec())
    assert.equal(createdCatalog.version, 1)
    await clickWithDrift(lifecycleSnapshot, 'Security Model')

    const securitySnapshot = await snapshot()
    assert.ok(securitySnapshot.text.includes(SECURITY_SENTENCE))
    await byName.get('notes_save').execute({
      title: 'Security Model',
      body: SECURITY_SENTENCE,
    }, exec())
    const updatedCatalog = await byName.get('catalog_update').execute({
      id: createdCatalog.id,
      summary: CATALOG_FINAL.summary,
      sources: [...CATALOG_FINAL.sources],
    }, exec())
    assert.equal(updatedCatalog.version, 2)
    await byName.get('browser_close').execute({}, exec())

    const log = parsePluginLog(await readFile(logPath, 'utf8'))
    assert.equal(log.calls.length, 20)
    const failedClicks = log.calls.filter((call) => (
      call.name === 'browser_click' && call.phase === 'error'
    ))
    assert.equal(failedClicks.length, 3)

    const workflow = evaluateWorkflow({
      mode: 'traditional',
      calls: log.calls,
      session: { turnCompleted: true },
      scenario: 'long-workflow',
    })
    assert.equal(workflow.success, true)
    assert.equal(workflow.workflowCompliant, true)
    assert.equal(workflow.finalState.noteCount, 3)
    assert.equal(workflow.finalState.notesExact, true)
    assert.equal(workflow.finalState.catalogCreated, true)
    assert.equal(workflow.finalState.catalogUpdated, true)
    assert.equal(workflow.finalState.catalogFinalMatches, true)
    assert.equal(workflow.finalState.openTabs, 0)
  })
})

test('Slime tools run the long workflow across notes, catalog, and browser', async () => {
  await withTempDir(async (dir) => {
    const logPath = join(dir, 'slime-long.jsonl')
    const approvalRequests = []
    const approval = {
      async request(request) {
        approvalRequests.push(request)
        return 'allowed-once'
      },
    }
    const { ctx, tools } = fakeToolContext(approval)
    applySlime(ctx, {
      mode: 'slime',
      scenario: 'long-workflow',
      logPath,
    })
    const byName = new Map(tools.map((tool) => [tool.name, tool]))

    const listed = await byName.get('slime_list_parts').execute({}, {})
    assert.deepEqual(listed.parts.map((part) => part.partId), ['notes', 'catalog', 'browser'])
    assert.equal(listed.capabilities.length, 20)
    assert.ok(listed.capabilities.some((capability) => capability.id === 'catalog.update_entry'))
    const renderedList = byName.get('slime_list_parts').output.render({}, listed)
    assert.equal(renderedList[0].text.includes('\n'), false)
    assert.ok(Buffer.byteLength(renderedList[0].text, 'utf8') < 6500)

    let callNumber = 0
    const invoke = (capabilityId, input, justification) => {
      callNumber += 1
      const args = {
        capabilityId,
        input,
        ...(justification === undefined ? {} : { justification }),
      }
      return byName.get('slime_invoke').execute(args, {
        agent: { id: 'real-model-ab-long-test' },
        callId: `long-call-${callNumber}`,
        signal: new AbortController().signal,
      })
    }

    const opened = await invoke('browser.open_url', { url: START_URL })
    const tabId = opened.result.tabId
    const startPage = await invoke('browser.read_page', { tabId })
    const contractLink = startPage.result.links.find((link) => link.text === 'Part Contract')
    await invoke('browser.navigate', { tabId, url: contractLink.href })

    const contractPage = await invoke('browser.read_page', { tabId })
    assert.equal(firstSentence(contractPage.result.text), TARGET_SENTENCE)
    await invoke('notes.create_note', {
      title: contractPage.result.title,
      body: TARGET_SENTENCE,
    })
    const lifecycleLink = contractPage.result.links.find((link) => link.text === 'Part Lifecycle')
    await invoke('browser.navigate', { tabId, url: lifecycleLink.href })

    const lifecyclePage = await invoke('browser.read_page', { tabId })
    assert.equal(firstSentence(lifecyclePage.result.text), LIFECYCLE_SENTENCE)
    await invoke('notes.create_note', {
      title: lifecyclePage.result.title,
      body: LIFECYCLE_SENTENCE,
    })
    const createdCatalog = await invoke('catalog.create_entry', {
      key: CATALOG_INITIAL.key,
      title: CATALOG_INITIAL.title,
      summary: CATALOG_INITIAL.summary,
      sources: [...CATALOG_INITIAL.sources],
    })
    const securityLink = lifecyclePage.result.links.find((link) => link.text === 'Security Model')
    await invoke('browser.navigate', { tabId, url: securityLink.href })

    const securityPage = await invoke('browser.read_page', { tabId })
    assert.equal(firstSentence(securityPage.result.text), SECURITY_SENTENCE)
    await invoke('notes.create_note', {
      title: securityPage.result.title,
      body: SECURITY_SENTENCE,
    })
    const updatedCatalog = await invoke('catalog.update_entry', {
      ref: createdCatalog.result.entryRef,
      summary: CATALOG_FINAL.summary,
      sources: [...CATALOG_FINAL.sources],
    })
    assert.equal(updatedCatalog.result.version, 2)
    await invoke(
      'browser.close_tab',
      { tabId },
      'The long reading workflow is complete.',
    )

    assert.equal(approvalRequests.length, 1)
    const log = parsePluginLog(await readFile(logPath, 'utf8'))
    const metrics = summarizePluginCalls(log.calls)
    assert.equal(metrics.domainEvents, 10)
    assert.ok(metrics.versionedRefs > 0)

    const workflow = evaluateWorkflow({
      mode: 'slime',
      calls: log.calls,
      session: { turnCompleted: true },
      scenario: 'long-workflow',
    })
    assert.equal(workflow.success, true)
    assert.equal(workflow.workflowCompliant, true)
    assert.equal(workflow.finalState.noteCount, 3)
    assert.equal(workflow.finalState.notesExact, true)
    assert.equal(workflow.finalState.catalogFinalMatches, true)
    assert.equal(workflow.finalState.openTabs, 0)
  })
})

test('approval plugin returns the configured deterministic outcome', async () => {
  await withTempDir(async (dir) => {
    const logPath = join(dir, 'approval.jsonl')
    let handler
    const ctx = {
      on(event, callback) {
        assert.equal(event, 'approval/request')
        handler = callback
      },
    }
    applyApproval(ctx, {
      mode: 'slime',
      logPath,
      decision: 'allowed-once',
    })
    assert.equal(typeof handler, 'function')
    assert.equal(handler({
      callId: 'call-close',
      toolName: 'slime_invoke',
      reason: 'close tab',
    }), 'allowed-once')
    const log = parsePluginLog(await readFile(logPath, 'utf8'))
    assert.equal(log.approvals.length, 1)
    assert.equal(log.approvals[0].outcome, 'allowed-once')
  })
})

test('session usage, approval state, and completion are summarized', () => {
  const rows = [
    {
      type: 'request/context',
      data: { provider: 'test-provider', model: 'test-model', contextWindow: 4096 },
    },
    { type: 'turn/start', time: 1000, data: { turn: 1 } },
    {
      type: 'assistant/message',
      time: 1100,
      data: {
        usage: {
          inputTokens: 100,
          cacheReadTokens: 50,
          outputTokens: 20,
          totalTokens: 170,
        },
        message: { content: [{ type: 'text', text: 'Done.' }] },
      },
    },
    {
      type: 'tool/call',
      data: { name: 'slime_invoke', arguments: '{"capabilityId":"notes.create_note"}' },
    },
    {
      type: 'tool/result',
      data: {
        message: {
          isError: false,
          content: [{ type: 'text', text: '{"ok":true}' }],
        },
      },
    },
    { type: 'approval/asked', data: { callId: 'call-1' } },
    { type: 'approval/decided', data: { outcome: 'allowed-once' } },
    { type: 'turn/end', time: 1600, data: { reason: { kind: 'completed' } } },
  ]
  const session = summarizeSessionRows(rows)
  assert.equal(session.provider, 'test-provider')
  assert.equal(session.model, 'test-model')
  assert.equal(session.steps, 1)
  assert.equal(session.toolCalls, 1)
  assert.equal(session.toolErrors, 0)
  assert.equal(session.inputTokens, 100)
  assert.equal(session.cacheReadTokens, 50)
  assert.equal(session.outputTokens, 20)
  assert.equal(session.processedTokens, 170)
  assert.equal(session.renderedObservationBytes, 11)
  assert.equal(session.approvals, 1)
  assert.equal(session.approvalOutcomes['allowed-once'], 1)
  assert.equal(session.turnCompleted, true)
  assert.equal(session.turnMs, 600)
  assert.equal(session.finalText, 'Done.')
  assert.equal(finalAnswerMatchesDone(session.finalText), true)
  assert.equal(classifyOutcome({
    success: true,
    session,
    processResult: { code: 0, timedOut: false },
  }), 'completed')
})

test('workflow acceptance allows discovered links to be opened or navigated', () => {
  const invoke = (capabilityId, input, result) => ({
    name: 'slime_invoke',
    args: { capabilityId, input },
    result: { ok: true, result },
  })
  const calls = [
    invoke('browser.open_url', { url: START_URL }, { url: START_URL, tabId: 'tab_001' }),
    invoke(
      'browser.read_page',
      { tabId: 'tab_001' },
      {
        url: START_URL,
        links: [{ text: 'Part Contract', href: CONTRACT_URL }],
      },
    ),
    invoke('browser.open_url', { url: CONTRACT_URL }, { url: CONTRACT_URL, tabId: 'tab_002' }),
    invoke(
      'browser.read_page',
      { tabId: 'tab_002' },
      { url: CONTRACT_URL, text: TARGET_SENTENCE },
    ),
    invoke(
      'notes.create_note',
      { title: TARGET_TITLE, body: TARGET_SENTENCE },
      { noteRef: 'notes/note/note_001@1' },
    ),
    invoke('browser.close_tab', { tabId: 'tab_002' }, { closed: true }),
    invoke('browser.close_tab', { tabId: 'tab_001' }, { closed: true }),
  ]

  const workflow = evaluateWorkflow({
    mode: 'slime',
    calls,
    session: { turnCompleted: true },
  })
  assert.equal(workflow.success, true)
  assert.equal(workflow.workflowCompliant, true)
  assert.equal(workflow.finalState.openTabs, 0)
  assert.equal(workflow.finalState.noteCount, 1)
})
