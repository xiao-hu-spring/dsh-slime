import assert from 'node:assert/strict'
import {
  appendFileSync,
  mkdtempSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply as applySlime } from '../index.js'
import { SlimeError } from '../src/errors.js'
import { createNotesPart } from '../src/parts/notes.js'
import { JsonlRunStore, RunJournal } from '../src/run-journal.js'
import { SlimeRuntime } from '../src/runtime.js'

function clock(start = Date.parse('2026-12-31T08:00:00.000Z')) {
  let current = start
  return () => {
    current += 1000
    return current
  }
}

async function withTempDir(callback) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-slime-run-journal-'))
  try {
    return await callback(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

test('tracks plan steps, retries, references, and compensations in a run journal', () => {
  const runtime = new SlimeRuntime({ now: clock() })
  runtime.register(createNotesPart())

  const run = runtime.createRun({
    runId: 'run-publish-1',
    intent: 'Publish the weekly report',
    sessionId: 'session-1',
    steps: [
      { stepId: 'create-note', capabilityId: 'notes.create_note', partId: 'notes', title: 'Write report' },
      { stepId: 'close-tab', capabilityId: 'browser.close_tab', partId: 'browser', title: 'Close source tab' },
    ],
  })
  assert.equal(run.status, 'running')
  assert.equal(run.steps.length, 2)
  assert.equal(run.steps[0].status, 'pending')

  const started = runtime.startRunStep('run-publish-1', 'create-note', {
    idempotencyKey: 'call-create-1',
    inputSummary: { title: 'Weekly report' },
  })
  assert.equal(started.status, 'running')
  assert.equal(started.attemptCount, 1)

  const completed = runtime.completeRunStep('run-publish-1', 'create-note', {
    objectRefs: ['notes/note/note_002@1'],
    events: [{ eventId: 'notes:event_2', type: 'note.created' }],
    approvalRefs: ['dsh-approval:call-1'],
    resultSummary: { title: 'Weekly report' },
  })
  assert.equal(completed.status, 'completed')
  assert.deepEqual(completed.objectRefs, ['notes/note/note_002@1'])
  assert.deepEqual(completed.eventRefs, ['notes:event_2'])
  assert.deepEqual(completed.approvalRefs, ['dsh-approval:call-1'])
  assert.deepEqual(completed.resultSummary, { title: 'Weekly report' })

  runtime.startRunStep('run-publish-1', 'close-tab')
  const failed = runtime.failRunStep(
    'run-publish-1',
    'close-tab',
    new SlimeError('permission_denied', 'approval rejected'),
    { retryable: true },
  )
  assert.equal(failed.status, 'retrying')
  assert.equal(failed.error.code, 'permission_denied')
  assert.equal(failed.error.retryable, true)

  const retried = runtime.startRunStep('run-publish-1', 'close-tab')
  assert.equal(retried.attemptCount, 2)
  const compensated = runtime.recordRunCompensation('run-publish-1', 'close-tab', {
    status: 'succeeded',
    capabilityId: 'browser.open_url',
    message: 'reopened source page',
  })
  assert.equal(compensated.status, 'compensated')
  assert.equal(compensated.compensation.status, 'succeeded')

  const finished = runtime.completeRun('run-publish-1')
  assert.equal(finished.status, 'completed')
  assert.equal(finished.compensations.length, 1)

  const full = runtime.getRun('run-publish-1')
  assert.equal(full.steps[0].idempotencyKey, 'call-create-1')
  assert.deepEqual(full.steps[0].inputSummary, { title: 'Weekly report' })

  const snapshot = runtime.uiSnapshot({ limit: 5 })
  assert.equal(snapshot.runs.length, 1)
  assert.equal(snapshot.runTotal, 1)
  assert.equal(snapshot.runCounts.completed, 1)
  assert.equal(snapshot.runs[0].progress.completed, 1)
  assert.equal(snapshot.runs[0].progress.compensated, 1)
  assert.equal(snapshot.runs[0].steps[1].attemptCount, 2)
  assert.equal(snapshot.runs[0].steps[1].compensation.capabilityId, 'browser.open_url')
  assert.equal(snapshot.parts[0].partId, 'notes')
  assert.equal(snapshot.capabilities.total, 4)
  assert.equal(snapshot.events.latestSeq, 0)
})

test('supports pause, resume, cancel, and plan updates with preserved step state', () => {
  const runtime = new SlimeRuntime({ now: clock() })
  const run = runtime.createRun({
    runId: 'run-cancel-1',
    intent: 'Cancelable workflow',
    steps: [
      { stepId: 'one', capabilityId: 'notes.create_note' },
      { stepId: 'two', capabilityId: 'notes.delete_note' },
    ],
  })

  runtime.startRunStep(run.runId, 'one')
  runtime.completeRunStep(run.runId, 'one', {})
  runtime.pauseRun(run.runId)
  assert.equal(runtime.getRun(run.runId).status, 'paused')

  const replanned = runtime.updateRunPlan(run.runId, {
    steps: [
      { stepId: 'one', capabilityId: 'notes.create_note' },
      { stepId: 'two', capabilityId: 'notes.delete_note', title: 'Delete report' },
      { stepId: 'three', capabilityId: 'notes.get_stats' },
    ],
  })
  assert.equal(replanned.planVersion, 2)
  assert.equal(replanned.steps[0].status, 'completed')
  assert.equal(replanned.steps[1].status, 'pending')
  assert.equal(replanned.steps[1].title, 'Delete report')
  assert.equal(replanned.steps[2].status, 'pending')

  runtime.resumeRun(run.runId)
  runtime.startRunStep(run.runId, 'two')
  const cancelled = runtime.cancelRun(run.runId, 'user stopped the run')
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.cancelReason, 'user stopped the run')
  assert.equal(cancelled.steps[0].status, 'completed')
  assert.equal(cancelled.steps[1].status, 'cancelled')
  assert.equal(cancelled.steps[2].status, 'cancelled')
})

test('JsonlRunStore persists run snapshots and restores the latest state per run', async () => {
  await withTempDir((directory) => {
    const filePath = join(directory, 'nested', 'runs.jsonl')
    const store = new JsonlRunStore({ filePath })
    const journal = new RunJournal({ store, now: clock() })
    journal.createRun({
      runId: 'run-persisted-1',
      intent: 'Persist run journal',
      steps: [{ stepId: 'step-1', capabilityId: 'notes.create_note' }],
    })
    journal.startStep('run-persisted-1', 'step-1')
    journal.completeStep('run-persisted-1', 'step-1', {
      objectRefs: ['notes/note/note_002@1'],
      events: ['notes:event_2'],
    })
    journal.completeRun('run-persisted-1')

    appendFileSync(filePath, '{not json}\n', 'utf8')
    const reloadedStore = new JsonlRunStore({ filePath })
    assert.equal(reloadedStore.corruptLines, 1)
    const reloaded = new RunJournal({ store: reloadedStore, now: clock() })
    const run = reloaded.getRun('run-persisted-1')
    assert.equal(run.status, 'completed')
    assert.equal(run.steps[0].status, 'completed')
    assert.deepEqual(run.steps[0].objectRefs, ['notes/note/note_002@1'])

    reloaded.createRun({
      runId: 'run-persisted-2',
      intent: 'Second run',
      steps: [],
    })
    assert.equal(reloadedStore.list().at(-1).runId, 'run-persisted-2')
  })
})

test('host plugin exposes a read-only Slime RPC channel for the client projection', async () => {
  const provided = new Map()
  const handlers = new Map()
  const disposers = []
  let rpcDisposed = false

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
    inject(_dependencies, callback) {
      callback({
        effect(fn) {
          const dispose = fn()
          if (typeof dispose === 'function') disposers.push(dispose)
          return dispose
        },
        connection: {
          rpc: {
            handle(channel, handler) {
              handlers.set(channel, handler)
              return Promise.resolve(() => {
                rpcDisposed = true
              })
            },
          },
        },
      })
    },
  }

  applySlime(ctx, {})
  const runtime = provided.get('slime')
  runtime.register(createNotesPart())
  runtime.createRun({
    runId: 'run-rpc-1',
    intent: 'Inspect through UI RPC',
    steps: [{ stepId: 'step-1', capabilityId: 'notes.get_stats' }],
  })
  runtime.startRunStep('run-rpc-1', 'step-1')
  runtime.completeRunStep('run-rpc-1', 'step-1', {})

  const handler = handlers.get('/slime')
  assert.equal(typeof handler, 'function')

  const snapshot = await handler('snapshot', { limit: 10 })
  assert.equal(snapshot.ok, true)
  assert.equal(snapshot.value.runs[0].runId, 'run-rpc-1')
  assert.equal(snapshot.value.runs[0].progress.completed, 1)
  assert.equal(snapshot.value.parts[0].capabilityCount, 4)

  const run = await handler('run', { runId: 'run-rpc-1' })
  assert.equal(run.ok, true)
  assert.equal(run.value.steps[0].status, 'completed')

  const missing = await handler('run', { runId: 'missing-run' })
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'not_found')

  const unknown = await handler('unknown', {})
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'slime/unknown-method')

  for (const dispose of disposers) await dispose()
  assert.equal(rpcDisposed, true)
})

test('client bundle registers the Slime sidebar entry and main panel', async () => {
  let loaded
  const previousWindow = globalThis.window
  globalThis.window = {
    __ModuleLoader__: {
      load(definition) {
        loaded = definition
      },
    },
  }
  try {
    await import(new URL('../client.js', import.meta.url).href)
  } finally {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }

  assert.equal(loaded.id, 'dsh-slime')
  const react = {
    createElement: () => null,
    Component: class {},
    useCallback: (fn) => fn,
    useEffect: () => {},
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  }
  const plugin = loaded.factory((name) => {
    assert.equal(name, 'react')
    return react
  })
  assert.deepEqual(plugin.inject, ['slots'])

  const registrations = []
  const ctx = {
    get() {
      return undefined
    },
    slots: {
      inject(name, callback) {
        callback()
        return () => {}
      },
      register(meta, component) {
        registrations.push({ meta, component })
        return () => {}
      },
    },
  }
  plugin.apply(ctx)
  const sidebar = registrations.find((entry) => entry.meta.name === 'sidebar.panellist')
  const main = registrations.find((entry) => entry.meta.name === 'main')
  assert.equal(sidebar.meta.id, 'slime')
  assert.equal(main.meta.key, 'slime')
  assert.equal(typeof main.component, 'function')
})
