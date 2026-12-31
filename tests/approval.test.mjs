import assert from 'node:assert/strict'
import test from 'node:test'
import { SlimeError } from '../src/errors.js'
import { createNotesPart } from '../src/parts/notes.js'
import { SlimeRuntime } from '../src/runtime.js'
import { createSlimeTools } from '../src/tools.js'

function setup({ approval = { request: async () => 'allowed-once' } } = {}) {
  const part = createNotesPart({
    initialNotes: [{ title: 'Kickoff', body: 'Initial project context' }],
  })
  const runtime = new SlimeRuntime()
  runtime.register(part)
  const tools = createSlimeTools(runtime, { getApproval: () => approval })
  const list = tools.find((tool) => tool.name === 'slime_list_parts')
  const invoke = tools.find((tool) => tool.name === 'slime_invoke')
  return { runtime, part, list, invoke }
}

function agentExec(overrides = {}) {
  return {
    agent: { id: 'session-1' },
    callId: 'call-1',
    signal: new AbortController().signal,
    ...overrides,
  }
}

function expectSlimeError(code, pattern) {
  return (error) => (
    error instanceof SlimeError
    && error.code === code
    && (!pattern || pattern.test(error.message))
  )
}

test('invokes low-risk commands and queries through slime_invoke without approval', async () => {
  let asked = 0
  const { invoke } = setup({
    approval: {
      async request() {
        asked += 1
        return 'allowed-once'
      },
    },
  })

  const created = await invoke.execute(
    { capabilityId: 'notes.create_note', input: { title: 'From tool' } },
    agentExec({ callId: 'call-create-1' }),
  )
  assert.equal(created.ok, true)
  assert.equal(created.result.title, 'From tool')
  assert.equal(created.events[0].type, 'note.created')

  const stats = await invoke.execute(
    { capabilityId: 'notes.get_stats', input: {} },
    agentExec({ callId: 'call-stats-1' }),
  )
  assert.equal(stats.result.total, 2)
  assert.equal(asked, 0)
})

test('projects compact capability cards and invoke results for the model', async () => {
  const { runtime, list, invoke } = setup()

  const listed = await list.execute({}, {})
  assert.deepEqual(Object.keys(listed.parts[0]).sort(), [
    'description',
    'name',
    'partId',
    'trustLevel',
  ])
  const createCard = listed.capabilities.find((capability) => capability.id === 'notes.create_note')
  const deleteCard = listed.capabilities.find((capability) => capability.id === 'notes.delete_note')
  assert.equal('partId' in createCard, false)
  assert.equal(createCard.requiresApproval, false)
  assert.equal(deleteCard.requiresApproval, true)
  assert.ok(createCard.inputSchema)
  assert.equal('outputSchema' in createCard, false)
  assert.equal('permissions' in createCard, false)
  assert.equal('effects' in createCard, false)
  assert.equal('emits' in createCard, false)
  const rendered = list.output.render({}, listed)
  assert.equal(rendered.length, 1)
  assert.equal(rendered[0].text.includes('\n'), false)
  assert.deepEqual(JSON.parse(rendered[0].text), listed)
  assert.ok(Buffer.byteLength(rendered[0].text, 'utf8') < 3000)

  const created = await invoke.execute(
    { capabilityId: 'notes.create_note', input: { title: 'Projected' } },
    agentExec({ callId: 'call-projected-create' }),
  )
  assert.equal(created.version, undefined)
  assert.deepEqual(Object.keys(created.events[0]).sort(), ['eventId', 'type'])
  assert.equal(created.events[0].type, 'note.created')
  const renderedInvoke = invoke.output.render({}, created)
  assert.equal(renderedInvoke.length, 1)
  assert.equal(renderedInvoke[0].text.includes('\n'), false)
  assert.deepEqual(JSON.parse(renderedInvoke[0].text), created)

  const stored = runtime.events({ partId: 'notes' }).events.find(
    (event) => event.type === 'note.created',
  )
  assert.equal(stored.payload.title, 'Projected')
  assert.ok(stored.committedAt)
})

test('keeps partId on capability cards when the capability id is not namespaced', async () => {
  const runtime = new SlimeRuntime()
  runtime.register({
    manifest: {
      protocolVersion: '0.1',
      partId: 'alpha',
      name: 'Alpha',
      version: '0.1.0',
      trustLevel: 'native',
      coverage: 'read-only',
      permissions: ['alpha.read'],
      objectTypes: [{ id: 'item', title: 'Item' }],
      events: [],
      capabilities: [{
        id: 'custom_query',
        kind: 'query',
        title: 'Custom query',
        description: 'Read alpha state.',
        inputSchema: { type: 'object', additionalProperties: false, properties: {} },
        outputSchema: { type: 'object', additionalProperties: false, properties: {} },
        permissions: ['alpha.read'],
        risk: 'read',
        approval: 'never',
        idempotency: 'not-applicable',
      }],
    },
    context: {
      async focus() {
        return { items: [] }
      },
      async query() {
        return { items: [], nextCursor: null, asOf: new Date().toISOString(), truncated: false }
      },
      async snapshot() {
        return { items: [] }
      },
      async search() {
        return { hits: [] }
      },
    },
    async invoke() {
      return { result: {}, objectRefs: [], events: [], version: 0, warnings: [] }
    },
  })
  const list = createSlimeTools(runtime).find((tool) => tool.name === 'slime_list_parts')
  const listed = await list.execute({}, {})
  assert.equal(listed.capabilities[0].id, 'custom_query')
  assert.equal(listed.capabilities[0].partId, 'alpha')
})

test('renders context and search results as compact JSON', async () => {
  const { runtime } = setup()
  const tools = createSlimeTools(runtime)
  const read = tools.find((tool) => tool.name === 'slime_read_context')
  const search = tools.find((tool) => tool.name === 'slime_search')

  const context = await read.execute({ partId: 'notes' }, {})
  const renderedContext = read.output.render({}, context)
  assert.equal(renderedContext[0].text.includes('\n'), false)
  assert.deepEqual(JSON.parse(renderedContext[0].text), context)

  const hits = await search.execute({ partId: 'notes', text: 'project' }, {})
  const renderedHits = search.output.render({}, hits)
  assert.equal(renderedHits[0].text.includes('\n'), false)
  assert.deepEqual(JSON.parse(renderedHits[0].text), hits)
})

test('routes approval-required commands through DSH approval before executing', async () => {
  const requests = []
  const { invoke } = setup({
    approval: {
      async request(request) {
        requests.push(request)
        return 'allowed-once'
      },
    },
  })
  const agent = { id: 'session-42' }
  const signal = new AbortController().signal

  const deleted = await invoke.execute(
    {
      capabilityId: 'notes.delete_note',
      input: { ref: 'notes/note/note_001@1' },
      justification: 'The user asked to remove the kickoff note.',
    },
    { agent, callId: 'call-delete-1', signal },
  )

  assert.equal(deleted.result.deleted, true)
  assert.equal(deleted.events[0].type, 'note.deleted')
  assert.equal(requests.length, 1)
  const request = requests[0]
  assert.equal(request.agent, agent)
  assert.equal(request.toolName, 'slime_invoke')
  assert.equal(request.callId, 'call-delete-1')
  assert.equal(request.signal, signal)
  assert.match(request.reason, /notes\.delete_note/)
  assert.match(request.reason, /remove the kickoff note/i)
  assert.match(request.displayReason.en, /notes\.delete_note/)
  assert.match(request.displayReason.zh, /notes\.delete_note/)
})

test('fails closed when the user rejects approval', async () => {
  const { invoke, runtime } = setup({
    approval: { request: async () => 'rejected' },
  })

  await assert.rejects(
    invoke.execute(
      { capabilityId: 'notes.delete_note', input: { ref: 'notes/note/note_001@1' } },
      agentExec(),
    ),
    expectSlimeError('permission_denied', /rejected/i),
  )

  const snapshot = await runtime.snapshot('notes', ['notes/note/note_001@1'], {
    grants: ['notes.read'],
  })
  assert.equal(snapshot.items.length, 1)
})

test('fails closed when approval is unavailable, cancelled, or cannot be routed', async () => {
  const unavailable = setup({
    approval: { request: async () => 'unavailable' },
  })
  await assert.rejects(
    unavailable.invoke.execute(
      { capabilityId: 'notes.delete_note', input: { ref: 'notes/note/note_001@1' } },
      agentExec(),
    ),
    expectSlimeError('approval_required', /unavailable/i),
  )

  const cancelled = setup({
    approval: { request: async () => 'cancelled' },
  })
  await assert.rejects(
    cancelled.invoke.execute(
      { capabilityId: 'notes.delete_note', input: { ref: 'notes/note/note_001@1' } },
      agentExec(),
    ),
    expectSlimeError('approval_required', /cancelled/i),
  )

  const noService = setup({ approval: null })
  await assert.rejects(
    noService.invoke.execute(
      { capabilityId: 'notes.delete_note', input: { ref: 'notes/note/note_001@1' } },
      agentExec(),
    ),
    expectSlimeError('approval_required', /no DSH approval service/i),
  )

  let asked = 0
  const noAgent = setup({
    approval: {
      async request() {
        asked += 1
        return 'allowed-once'
      },
    },
  })
  await assert.rejects(
    noAgent.invoke.execute(
      { capabilityId: 'notes.delete_note', input: { ref: 'notes/note/note_001@1' } },
      { callId: 'call-no-agent', signal: new AbortController().signal },
    ),
    expectSlimeError('approval_required', /no agent/i),
  )
  assert.equal(asked, 0)

  const throwing = setup({
    approval: {
      async request() {
        throw new Error('approval.request() outside an open turn')
      },
    },
  })
  await assert.rejects(
    throwing.invoke.execute(
      { capabilityId: 'notes.delete_note', input: { ref: 'notes/note/note_001@1' } },
      agentExec(),
    ),
    expectSlimeError('approval_required', /could not be requested/i),
  )
})

test('propagates call cancellation while waiting for approval', async () => {
  const controller = new AbortController()
  const { invoke } = setup({
    approval: {
      async request() {
        return 'cancelled'
      },
    },
  })
  controller.abort(new Error('call cancelled by caller'))

  await assert.rejects(
    invoke.execute(
      { capabilityId: 'notes.delete_note', input: { ref: 'notes/note/note_001@1' } },
      agentExec({ signal: controller.signal }),
    ),
    (error) => error instanceof Error && /call cancelled by caller/.test(error.message),
  )
})

test('derives idempotency keys from the tool call id for commands', async () => {
  const { invoke, runtime } = setup()
  const args = { capabilityId: 'notes.create_note', input: { title: 'Same call' } }
  const exec = agentExec({ callId: 'call-create-dup' })

  const first = await invoke.execute(args, exec)
  const second = await invoke.execute(args, exec)
  assert.deepEqual(second, first)
  assert.equal(runtime.events({ partId: 'notes' }).events.length, 1)

  const third = await invoke.execute(args, agentExec({ callId: 'call-create-other' }))
  assert.notEqual(third.result.noteRef, first.result.noteRef)
  assert.equal(runtime.events({ partId: 'notes' }).events.length, 2)

  const explicitArgs = {
    capabilityId: 'notes.create_note',
    input: { title: 'Explicit key' },
    idempotencyKey: 'fixed-key',
  }
  const explicit = await invoke.execute(explicitArgs, agentExec({ callId: 'call-explicit-1' }))
  const replay = await invoke.execute(explicitArgs, agentExec({ callId: 'call-explicit-2' }))
  assert.deepEqual(replay, explicit)
  assert.equal(runtime.events({ partId: 'notes' }).events.length, 3)
})
