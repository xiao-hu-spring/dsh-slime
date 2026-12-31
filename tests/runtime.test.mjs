import assert from 'node:assert/strict'
import test from 'node:test'
import { SlimeError } from '../src/errors.js'
import { createNotesPart } from '../src/parts/notes.js'
import { SlimeRuntime } from '../src/runtime.js'

function setupRuntime() {
  let clock = Date.parse('2026-12-31T08:00:00.000Z')
  const part = createNotesPart({
    initialNotes: [{ title: 'Kickoff', body: 'Initial project context' }],
    now: () => {
      clock += 1000
      return clock
    },
  })
  const runtime = new SlimeRuntime()
  const dispose = runtime.register(part)
  return { runtime, part, dispose }
}

function readContext(partId = 'notes') {
  return {
    grants: ['notes.read'],
    actor: 'test-owner',
    sessionId: 'session-1',
  }
}

test('registers a part and exposes discovery metadata', () => {
  const { runtime, dispose } = setupRuntime()
  assert.equal(runtime.listParts().length, 1)
  assert.equal(runtime.listParts()[0].partId, 'notes')
  assert.equal(runtime.listCapabilities('notes').length, 4)
  assert.deepEqual(runtime.readGrants('notes'), ['notes.read'])
  assert.deepEqual(runtime.permissionGrants('notes'), ['notes.read', 'notes.write'])
  assert.deepEqual(
    runtime.getCapability('notes.delete_note'),
    runtime.listCapabilities('notes').find((capability) => capability.id === 'notes.delete_note'),
  )
  dispose()
  assert.equal(runtime.listParts().length, 0)
})

test('reads focus, query, search, and versioned snapshots', async () => {
  const { runtime } = setupRuntime()
  const actionContext = readContext()
  const focused = await runtime.focus('session-1', { ...actionContext, partId: 'notes' })
  assert.equal(focused.items.length, 1)
  assert.equal(focused.items[0].ref, 'notes/note/note_001@1')
  assert.equal(focused.items[0].trust, 'trusted')

  const page = await runtime.query('notes', { text: 'project' }, actionContext)
  assert.equal(page.items.length, 1)
  assert.equal(page.items[0].value.title, 'Kickoff')
  assert.equal(page.truncated, false)

  const hits = await runtime.search('notes', 'project', actionContext)
  assert.equal(hits.hits.length, 1)
  assert.match(hits.hits[0].snippet, /project/i)

  const snapshot = await runtime.snapshot('notes', ['notes/note/note_001@1'], actionContext)
  assert.equal(snapshot.items[0].value.title, 'Kickoff')
})

test('queries require declared read permission and snapshots reject stale versions', async () => {
  const { runtime } = setupRuntime()
  await assert.rejects(
    runtime.query('notes', {}, { grants: [] }),
    (error) => error instanceof SlimeError && error.code === 'permission_denied',
  )
  await assert.rejects(
    runtime.snapshot('notes', ['notes/note/note_001@99'], readContext()),
    (error) => error instanceof SlimeError && error.code === 'conflict',
  )
})

test('executes an idempotent command, validates output, and emits a committed event', async () => {
  const { runtime } = setupRuntime()
  const seen = []
  const off = runtime.onEvent((event) => seen.push(event))
  const first = await runtime.invoke(
    'notes.create_note',
    { title: 'Decision log', body: 'Ship the first vertical slice.' },
    {
      grants: ['notes.write'],
      actor: 'test-owner',
      idempotencyKey: 'create-1',
    },
  )
  assert.equal(first.ok, true)
  assert.equal(first.result.title, 'Decision log')
  assert.equal(first.result.noteRef, 'notes/note/note_002@1')
  assert.equal(first.events[0].type, 'note.created')
  assert.equal(seen[0].eventId, first.events[0].eventId)

  const replay = await runtime.invoke(
    'notes.create_note',
    { title: 'Decision log', body: 'Ship the first vertical slice.' },
    {
      grants: ['notes.write'],
      actor: 'test-owner',
      idempotencyKey: 'create-1',
    },
  )
  assert.deepEqual(replay, first)
  assert.equal(seen.length, 1)
  off()
})

test('rejects missing idempotency keys and conflicting key reuse', async () => {
  const { runtime } = setupRuntime()
  await assert.rejects(
    runtime.invoke('notes.create_note', { title: 'No key' }, { grants: ['notes.write'] }),
    (error) => error instanceof SlimeError && error.code === 'validation_failed',
  )
  await runtime.invoke(
    'notes.create_note',
    { title: 'First' },
    { grants: ['notes.write'], idempotencyKey: 'same-key' },
  )
  await assert.rejects(
    runtime.invoke(
      'notes.create_note',
      { title: 'Different' },
      { grants: ['notes.write'], idempotencyKey: 'same-key' },
    ),
    (error) => error instanceof SlimeError && error.code === 'conflict',
  )
})

test('requires approval for a high-risk command and executes it when approved', async () => {
  const { runtime } = setupRuntime()
  const ref = 'notes/note/note_001@1'
  await assert.rejects(
    runtime.invoke(
      'notes.delete_note',
      { ref },
      {
        grants: ['notes.write'],
        idempotencyKey: 'delete-1',
      },
    ),
    (error) => error instanceof SlimeError && error.code === 'approval_required',
  )
  const deleted = await runtime.invoke(
    'notes.delete_note',
    { ref },
    {
      grants: ['notes.write'],
      approvalRefs: ['approval-1'],
      idempotencyKey: 'delete-1',
    },
  )
  assert.equal(deleted.result.deleted, true)
  assert.equal(deleted.events[0].type, 'note.deleted')
  await assert.rejects(
    runtime.snapshot('notes', [ref], readContext()),
    (error) => error instanceof SlimeError && error.code === 'not_found',
  )
})

test('updates require current versions and return new object references', async () => {
  const { runtime } = setupRuntime()
  const updated = await runtime.invoke(
    'notes.update_note',
    { ref: 'notes/note/note_001@1', title: 'Kickoff updated' },
    {
      grants: ['notes.write'],
      idempotencyKey: 'update-1',
    },
  )
  assert.equal(updated.result.noteRef, 'notes/note/note_001@2')
  await assert.rejects(
    runtime.invoke(
      'notes.update_note',
      { ref: 'notes/note/note_001@1', title: 'Stale write' },
      {
        grants: ['notes.write'],
        idempotencyKey: 'update-2',
      },
    ),
    (error) => error instanceof SlimeError && error.code === 'conflict',
  )
})

test('runs query capabilities and returns read-only context through the aggregate API', async () => {
  const { runtime } = setupRuntime()
  const stats = await runtime.invoke(
    'notes.get_stats',
    {},
    { grants: ['notes.read'] },
  )
  assert.deepEqual(stats.result, {
    total: 1,
    recentRef: 'notes/note/note_001@1',
  })
  const context = await runtime.context({
    partIds: ['notes'],
    scope: {},
    grants: runtime.readGrants('notes'),
    actor: 'test-owner',
  })
  assert.equal(context.items.length, 1)
  assert.equal(context.truncated, false)
})

test('validates blocking policy decisions and local part checks', async () => {
  const { runtime, part } = setupRuntime()
  const guarded = new SlimeRuntime({
    policy: ({ capability }) => ({
      allowed: capability.id !== 'notes.create_note',
      reason: 'Creation disabled by policy.',
    }),
  })
  guarded.register(part)
  await assert.rejects(
    guarded.invoke(
      'notes.create_note',
      { title: 'Blocked' },
      {
        grants: ['notes.write'],
        idempotencyKey: 'blocked-1',
      },
    ),
    (error) => error instanceof SlimeError && error.code === 'permission_denied',
  )
  await assert.rejects(
    part.invoke('notes.create_note', { title: 'Direct' }, { grants: [] }),
    (error) => error instanceof SlimeError && error.code === 'permission_denied',
  )
})
