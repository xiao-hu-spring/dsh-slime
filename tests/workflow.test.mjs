import assert from 'node:assert/strict'
import test from 'node:test'
import { parseObjectRef } from '../src/contract.js'
import { createBrowserPart } from '../src/parts/browser.js'
import { createNotesPart } from '../src/parts/notes.js'
import { SlimeRuntime } from '../src/runtime.js'
import { createSlimeTools } from '../src/tools.js'

const PAGES = {
  'https://example.test/slime': {
    url: 'https://example.test/slime',
    title: 'Slime Architecture',
    text: 'Slime coordinates parts through semantic context, commands, and events.',
    links: [{ text: 'Part Contract', href: 'https://example.test/contract' }],
  },
  'https://example.test/contract': {
    url: 'https://example.test/contract',
    title: 'Part Contract',
    text: 'Every part exposes versioned objects, queries, commands, and events.',
    links: [],
  },
}

function setupWorkflow() {
  const approvalRequests = []
  const approval = {
    async request(request) {
      approvalRequests.push(request)
      return 'allowed-once'
    },
  }
  let clock = Date.parse('2026-12-31T09:00:00.000Z')
  const now = () => {
    clock += 1000
    return clock
  }
  const notes = createNotesPart({
    initialNotes: [{ title: 'Workbench', body: 'Cross-part workflow seed.' }],
    now,
  })
  const browser = createBrowserPart({
    now,
    loader: async (url) => {
      const page = PAGES[url]
      if (!page) throw new Error(`unknown page: ${url}`)
      return structuredClone(page)
    },
  })
  const runtime = new SlimeRuntime()
  runtime.register(notes)
  runtime.register(browser)
  const tools = createSlimeTools(runtime, { getApproval: () => approval })
  const invoke = tools.find((tool) => tool.name === 'slime_invoke')
  return { runtime, invoke, approvalRequests }
}

function agentExec(callId, agent = { id: 'session-workflow' }) {
  return {
    agent,
    callId,
    signal: new AbortController().signal,
  }
}

async function runSaga(steps) {
  const completed = []
  try {
    for (const step of steps) {
      const result = await step.run()
      completed.push({ step, result })
    }
    return { ok: true, completed, compensations: [] }
  } catch (error) {
    const compensations = []
    for (const { step } of [...completed].reverse()) {
      if (typeof step.compensate !== 'function') continue
      try {
        compensations.push({ id: step.id, ok: true, result: await step.compensate() })
      } catch (compensationError) {
        compensations.push({ id: step.id, ok: false, error: compensationError })
      }
    }
    return { ok: false, error, completed, compensations }
  }
}

test('aggregates cross-part context from notes and browser', async () => {
  const { runtime, invoke } = setupWorkflow()
  await invoke.execute(
    { capabilityId: 'browser.open_url', input: { url: 'https://example.test/slime' } },
    agentExec('call-open-context'),
  )

  const context = await runtime.context({
    partIds: ['notes', 'browser'],
    scope: {},
    grants: [
      ...runtime.readGrants('notes'),
      ...runtime.readGrants('browser'),
    ],
    actor: 'test-owner',
    sessionId: 'session-workflow',
  })

  const refs = context.items.map((item) => item.ref)
  assert.ok(refs.includes('notes/note/note_001@1'))
  assert.ok(refs.includes('browser/tab/tab_001@1'))
  const noteItem = context.items.find((item) => item.ref.startsWith('notes/'))
  const tabItem = context.items.find((item) => item.ref.startsWith('browser/'))
  assert.equal(noteItem.trust, 'trusted')
  assert.equal(tabItem.trust, 'untrusted')
  assert.equal(context.truncated, false)
})

test('runs a cross-part flow with approval and committed events', async () => {
  const { runtime, invoke, approvalRequests } = setupWorkflow()

  const opened = await invoke.execute(
    { capabilityId: 'browser.open_url', input: { url: 'https://example.test/slime' } },
    agentExec('flow-open-1'),
  )
  const tabId = parseObjectRef(opened.result.tabRef).objectId

  const created = await invoke.execute(
    {
      capabilityId: 'notes.create_note',
      input: {
        title: 'Read: Slime Architecture',
        body: `Source: ${opened.result.url}\nTab: ${opened.result.tabRef}`,
      },
    },
    agentExec('flow-note-1'),
  )
  assert.equal(created.result.title, 'Read: Slime Architecture')

  const closed = await invoke.execute(
    {
      capabilityId: 'browser.close_tab',
      input: { tabId },
      justification: 'The reading session is complete.',
    },
    agentExec('flow-close-1'),
  )
  assert.equal(closed.result.closed, true)
  assert.equal(approvalRequests.length, 1)
  assert.equal(approvalRequests[0].toolName, 'slime_invoke')
  assert.match(approvalRequests[0].reason, /browser\.close_tab/)

  const events = runtime.events({ limit: 50 }).events
  assert.deepEqual(events.map((event) => event.type), [
    'browser.tab_opened',
    'note.created',
    'browser.tab_closed',
  ])

  const tabs = await runtime.invoke('browser.list_tabs', {}, { grants: ['browser.read'] })
  assert.equal(tabs.result.tabs.length, 0)
  const stats = await runtime.invoke('notes.get_stats', {}, { grants: ['notes.read'] })
  assert.equal(stats.result.total, 2)
})

test('compensates completed cross-part steps when a later step fails', async () => {
  const { runtime, invoke, approvalRequests } = setupWorkflow()
  let openedTabId = null
  let createdNoteRef = null

  const result = await runSaga([
    {
      id: 'open-page',
      async run() {
        const opened = await invoke.execute(
          { capabilityId: 'browser.open_url', input: { url: 'https://example.test/slime' } },
          agentExec('saga-open-1'),
        )
        openedTabId = parseObjectRef(opened.result.tabRef).objectId
        return opened
      },
      async compensate() {
        return invoke.execute(
          {
            capabilityId: 'browser.close_tab',
            input: { tabId: openedTabId },
            justification: 'Compensating the failed workflow by closing the opened tab.',
          },
          agentExec('saga-open-compensate'),
        )
      },
    },
    {
      id: 'capture-note',
      async run() {
        const created = await invoke.execute(
          {
            capabilityId: 'notes.create_note',
            input: { title: 'Captured page', body: 'Compensation test note.' },
          },
          agentExec('saga-note-1'),
        )
        createdNoteRef = created.result.noteRef
        return created
      },
      async compensate() {
        return invoke.execute(
          {
            capabilityId: 'notes.delete_note',
            input: { ref: createdNoteRef },
            justification: 'Compensating the failed workflow by deleting the captured note.',
          },
          agentExec('saga-note-compensate'),
        )
      },
    },
    {
      id: 'navigate-broken',
      async run() {
        return invoke.execute(
          { capabilityId: 'browser.navigate', input: { tabId: openedTabId, url: 'https://example.test/broken' } },
          agentExec('saga-navigate-broken'),
        )
      },
    },
  ])

  assert.equal(result.ok, false)
  assert.equal(result.completed.length, 2)
  assert.equal(result.compensations.length, 2)
  assert.ok(result.compensations.every((compensation) => compensation.ok))
  assert.equal(approvalRequests.length, 2)

  const tabs = await runtime.invoke('browser.list_tabs', {}, { grants: ['browser.read'] })
  assert.equal(tabs.result.tabs.length, 0)
  const stats = await runtime.invoke('notes.get_stats', {}, { grants: ['notes.read'] })
  assert.equal(stats.result.total, 1)
  assert.deepEqual(
    runtime.events({ limit: 50 }).events.map((event) => event.type),
    [
      'browser.tab_opened',
      'note.created',
      'note.deleted',
      'browser.tab_closed',
    ],
  )
})
