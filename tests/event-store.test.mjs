import assert from 'node:assert/strict'
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply as applySlime } from '../index.js'
import { JsonlEventStore } from '../src/event-store.js'
import { createNotesPart } from '../src/parts/notes.js'
import { SlimeRuntime } from '../src/runtime.js'

function makeEvent(seq, overrides = {}) {
  return {
    eventId: `notes:event_${seq}`,
    partId: 'notes',
    seq,
    type: 'note.created',
    objectRefs: ['notes/note/note_001@1'],
    occurredAt: '2026-12-31T00:00:00.000Z',
    committedAt: '2026-12-31T00:00:00.000Z',
    payload: {},
    ...overrides,
  }
}

async function withTempDir(callback) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-slime-event-store-'))
  try {
    return await callback(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

test('JsonlEventStore persists events and reloads them', async () => {
  await withTempDir((directory) => {
    const filePath = join(directory, 'events.jsonl')
    const store = new JsonlEventStore({ filePath })
    store.append(makeEvent(1))
    store.append(makeEvent(2, { type: 'note.updated' }))

    const lines = readFileSync(filePath, 'utf8').trim().split(/\r?\n/)
    assert.equal(lines.length, 2)

    const reloaded = new JsonlEventStore({ filePath })
    assert.deepEqual(reloaded.list({ limit: 10 }).map((event) => event.seq), [1, 2])
    assert.deepEqual(reloaded.list({ afterSeq: 1, limit: 10 }).map((event) => event.seq), [2])
    assert.deepEqual(reloaded.list({ partId: 'browser', limit: 10 }), [])
    assert.deepEqual(reloaded.list({ limit: 0 }), [])
  })
})

test('JsonlEventStore skips corrupt lines and enforces its in-memory bound', async () => {
  await withTempDir((directory) => {
    const filePath = join(directory, 'events.jsonl')
    writeFileSync(
      filePath,
      [
        'not json',
        JSON.stringify(makeEvent(1)),
        JSON.stringify({ eventId: 'missing-fields' }),
        JSON.stringify(makeEvent(2)),
      ].join('\n'),
      'utf8',
    )

    const store = new JsonlEventStore({ filePath, maxEvents: 1 })
    assert.equal(store.corruptLines, 2)
    assert.deepEqual(store.list({ limit: 10 }).map((event) => event.seq), [2])
  })
})

test('SlimeRuntime appends committed events to an event store', async () => {
  await withTempDir(async (directory) => {
    const filePath = join(directory, 'events.jsonl')
    const runtime = new SlimeRuntime({
      eventStore: new JsonlEventStore({ filePath }),
    })
    runtime.register(createNotesPart())

    const created = await runtime.invoke(
      'notes.create_note',
      { title: 'Persisted event', body: 'The command event should be written to disk.' },
      {
        grants: ['notes.write'],
        idempotencyKey: 'persist-event-1',
      },
    )
    assert.equal(created.warnings.length, 0)

    const persisted = new JsonlEventStore({ filePath }).list({ limit: 10 })
    assert.equal(persisted.length, 1)
    assert.equal(persisted[0].eventId, created.events[0].eventId)
    assert.equal(persisted[0].type, 'note.created')
  })
})

test('SlimeRuntime reports event persistence failures without losing live events', async () => {
  const runtime = new SlimeRuntime({
    eventStore: {
      append() {
        throw new Error('disk full')
      },
    },
  })
  runtime.register(createNotesPart())

  const created = await runtime.invoke(
    'notes.create_note',
    { title: 'Still committed', body: 'Persistence failure should be visible.' },
    {
      grants: ['notes.write'],
      idempotencyKey: 'persist-event-fail-1',
    },
  )
  assert.equal(created.warnings.length, 1)
  assert.equal(created.warnings[0].code, 'event_log_persist_failed')
  assert.match(created.warnings[0].message, /disk full/)
  assert.equal(runtime.events().events.length, 1)
  assert.equal(runtime.events().events[0].type, 'note.created')
})

test('host plugin configures a JSONL event store from eventLogPath', async () => {
  await withTempDir(async (directory) => {
    const filePath = join(directory, 'nested', 'events.jsonl')
    const provided = new Map()
    const ctx = {
      provide(name, value) {
        provided.set(name, value)
        return () => provided.delete(name)
      },
      get() {
        return undefined
      },
      tools: {
        register() {
          return () => {}
        },
      },
    }

    applySlime(ctx, { eventLogPath: filePath })
    const runtime = provided.get('slime')
    assert.ok(runtime)
    runtime.register(createNotesPart())
    await runtime.invoke(
      'notes.create_note',
      { title: 'Host configured log', body: 'The host plugin should create the JSONL store.' },
      {
        grants: ['notes.write'],
        idempotencyKey: 'persist-event-host-1',
      },
    )

    const persisted = new JsonlEventStore({ filePath }).list({ limit: 10 })
    assert.equal(persisted.length, 1)
    assert.equal(persisted[0].type, 'note.created')
  })
})
