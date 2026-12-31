import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { apply as applySlime, inject as slimeInject, name as slimeName } from '../index.js'
import { apply as applyBrowser, inject as browserInject, name as browserName } from '../src/plugins/browser-part.js'
import { apply as applyNotes, inject as notesInject, name as notesName } from '../src/plugins/notes-part.js'
import { createBrowserPart } from '../src/parts/browser.js'
import { createNotesPart } from '../src/parts/notes.js'
import { SlimeRuntime } from '../src/runtime.js'

async function readJson(path) {
  return JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'))
}

test('package manifest declares a DSH bundle and valid local entrypoints', async () => {
  const pkg = await readJson('../package.json')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.exports['.'], './index.js')
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.exports['./notes-part'], './src/plugins/notes-part.js')
  assert.equal(pkg.exports['./browser-part'], './src/plugins/browser-part.js')
  assert.equal(pkg.exports['./browser-adapters'], './src/parts/browser-adapters.js')
  assert.equal(pkg.exports['./event-store'], './src/event-store.js')
  assert.equal(pkg.exports['./run-journal'], './src/run-journal.js')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-slots'))
  assert.ok(pkg.files.includes('client.js'))
  assert.equal(pkg.engines.dsh, '^0.4.0-rc.1')
  const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patch, /name: dsh-slime\b/)
  assert.match(patch, /name: dsh-slime\/notes-part\b/)
  assert.match(patch, /name: dsh-slime\/browser-part\b/)
})

test('host plugin and notes part connect through Cordis-style services and effects', async () => {
  const provided = new Map()
  const registeredTools = []
  const approvalRequests = []
  let disposed = false
  const approval = {
    async request(request) {
      approvalRequests.push(request)
      return 'allowed-once'
    },
  }
  const slimeCtx = {
    provide(serviceName, value) {
      assert.equal(provided.has(serviceName), false)
      provided.set(serviceName, value)
      return () => provided.delete(serviceName)
    },
    get(serviceName) {
      return serviceName === 'approval' ? approval : undefined
    },
    tools: {
      register(tool) {
        registeredTools.push(tool)
        return () => {}
      },
    },
  }

  assert.equal(slimeName, 'dsh-slime')
  assert.deepEqual(slimeInject, ['tools'])
  applySlime(slimeCtx, { eventLogLimit: 50 })

  const runtime = provided.get('slime')
  assert.ok(runtime)
  assert.equal(registeredTools.length, 4)
  assert.deepEqual(registeredTools.map((tool) => tool.name), [
    'slime_list_parts',
    'slime_read_context',
    'slime_search',
    'slime_invoke',
  ])

  const notesCtx = {
    slime: runtime,
    effect(callback) {
      const disposer = callback()
      assert.equal(typeof disposer, 'function')
      return disposer
    },
  }
  assert.equal(notesName, 'slime-part-notes')
  assert.deepEqual(notesInject, ['slime'])
  applyNotes(notesCtx, {})

  assert.equal(browserName, 'slime-part-browser')
  assert.deepEqual(browserInject, ['slime'])
  const browserCtx = {
    slime: runtime,
    effect(callback) {
      const disposer = callback()
      assert.equal(typeof disposer, 'function')
      return disposer
    },
  }
  applyBrowser(browserCtx, {
    initialTabs: [{
      url: 'https://example.test/slime',
      title: 'Slime browser kernel',
      text: 'A semantic browser kernel part.',
    }],
  })
  assert.deepEqual(runtime.listParts().map((part) => part.partId), ['notes', 'browser'])

  const listed = await registeredTools[0].execute({}, {})
  assert.equal(listed.parts.length, 2)
  assert.equal(listed.capabilities.length, 17)

  const created = await runtime.invoke(
    'notes.create_note',
    { title: 'Tool-visible context', body: 'Read through the Slime tool surface.' },
    {
      grants: ['notes.write'],
      idempotencyKey: 'bundle-create-1',
    },
  )
  assert.equal(created.result.title, 'Tool-visible context')

  const read = await registeredTools[1].execute({ partId: 'notes', scope: {} }, {})
  assert.ok(read.items.some((item) => item.value.title === 'Tool-visible context'))
  assert.equal(registeredTools[1].output.schema.properties.items.type, 'array')
  const rendered = registeredTools[1].output.render({}, read)
  assert.equal(rendered[0].type, 'text')
  assert.match(rendered[0].text, /Tool-visible context/)

  const browserContext = await registeredTools[1].execute({ partId: 'browser', scope: {} }, {})
  assert.equal(browserContext.items.length, 1)
  assert.equal(browserContext.items[0].trust, 'untrusted')
  assert.equal(browserContext.items[0].value.url, 'https://example.test/slime')

  const searched = await registeredTools[2].execute(
    { partId: 'notes', text: 'Slime' },
    {},
  )
  assert.equal(searched.hits.length, 1)

  const agent = { id: 'session-1' }
  const deleted = await registeredTools[3].execute(
    {
      capabilityId: 'notes.delete_note',
      input: { ref: created.result.noteRef },
      justification: 'Remove the temporary smoke-test note.',
    },
    { agent, callId: 'call-delete-1', signal: new AbortController().signal },
  )
  assert.equal(deleted.result.deleted, true)
  assert.equal(deleted.events[0].type, 'note.deleted')
  assert.equal(approvalRequests.length, 1)
  assert.equal(approvalRequests[0].agent, agent)
  assert.equal(approvalRequests[0].toolName, 'slime_invoke')
  assert.equal(approvalRequests[0].callId, 'call-delete-1')
  assert.match(approvalRequests[0].reason, /notes\.delete_note/)
  assert.match(approvalRequests[0].displayReason.en, /notes\.delete_note/)

  disposed = provided.delete('slime')
  assert.equal(disposed, true)
})

test('host plugin routes to Slime only for registered part domains', () => {
  const provided = new Map()
  const sections = []
  const ctx = {
    provide(serviceName, value) {
      provided.set(serviceName, value)
      return () => provided.delete(serviceName)
    },
    get() {
      return undefined
    },
    tools: {
      register() {
        return () => {}
      },
    },
    inject(dependencies, callback) {
      if (!dependencies.includes('systemPrompt')) return
      callback({
        effect(fn) {
          return fn()
        },
        systemPrompt: {
          section(options) {
            sections.push(options)
            return () => {}
          },
        },
      })
    },
  }

  applySlime(ctx, {})
  const runtime = provided.get('slime')
  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, 'slime:routing')
  assert.equal(sections[0].interpolate, false)
  assert.equal(sections[0].text({}), '')

  runtime.register(createNotesPart())
  const text = sections[0].text({})
  assert.match(text, /registered part domains are notes:note\./)
  assert.match(text, /only when the user task directly involves/i)
  assert.match(text, /do not call Slime tools/i)
  assert.match(text, /Never call Slime speculatively/i)

  runtime.register({
    manifest: {
      protocolVersion: '0.1',
      partId: 'catalog',
      name: 'Catalog',
      version: '0.1.0',
      trustLevel: 'native',
      coverage: 'partial',
      permissions: ['catalog.read'],
      objectTypes: [{ id: 'entry', title: 'Entry' }],
      events: [],
      capabilities: [{
        id: 'catalog.query',
        kind: 'query',
        title: 'Query catalog',
        description: 'Read catalog entries.',
        inputSchema: { type: 'object', additionalProperties: false, properties: {} },
        outputSchema: { type: 'object', additionalProperties: false, properties: {} },
        permissions: ['catalog.read'],
        risk: 'read',
        approval: 'never',
        idempotency: 'not-applicable',
      }],
    },
    context: {
      async focus() { return { items: [] } },
      async query() { return { items: [], nextCursor: null, asOf: new Date().toISOString(), truncated: false } },
      async snapshot() { return { items: [] } },
      async search() { return { hits: [] } },
    },
    async invoke() { return { result: {}, objectRefs: [], events: [], version: 0, warnings: [] } },
  })
  assert.match(sections[0].text({}), /notes:note; catalog:entry\./)
})

