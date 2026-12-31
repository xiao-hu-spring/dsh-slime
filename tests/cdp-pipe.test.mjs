import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { CdpPipeConnection } from '../src/parts/cdp-pipe.js'

function createPipePair() {
  const toBrowser = new PassThrough()
  const fromBrowser = new PassThrough()
  const connection = new CdpPipeConnection({
    writable: toBrowser,
    readable: fromBrowser,
    timeoutMs: 500,
  })
  return { connection, toBrowser, fromBrowser }
}

function readMessages(stream, onMessage) {
  let buffer = ''
  stream.setEncoding('utf8')
  stream.on('data', (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\0')) !== -1) {
      const raw = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      onMessage(JSON.parse(raw))
    }
  })
}

test('CdpPipeConnection sends null-delimited requests and resolves responses', async () => {
  const { connection, toBrowser, fromBrowser } = createPipePair()
  readMessages(toBrowser, (message) => {
    fromBrowser.write(`${JSON.stringify({
      id: message.id,
      result: { echo: message.params },
    })}\0`)
  })

  const result = await connection.send('Test.echo', { value: 42 })
  assert.deepEqual(result, { echo: { value: 42 } })
  connection.close()
})

test('CdpPipeConnection routes events by session and supports event listeners', async () => {
  const { connection, fromBrowser } = createPipePair()
  const seen = []
  const unsubscribe = connection.onEvent((message) => seen.push(message))
  const waiter = connection.waitForEvent('Page.loadEventFired', {
    sessionId: 'session-1',
    timeoutMs: 500,
  })

  fromBrowser.write(`${JSON.stringify({
    method: 'Page.loadEventFired',
    sessionId: 'session-2',
    params: { timestamp: 1 },
  })}\0`)
  fromBrowser.write(`${JSON.stringify({
    method: 'Page.loadEventFired',
    sessionId: 'session-1',
    params: { timestamp: 2 },
  })}\0`)

  assert.deepEqual(await waiter.promise, { timestamp: 2 })
  assert.equal(seen.length, 2)
  assert.equal(seen[0].sessionId, 'session-2')
  unsubscribe()
  connection.close()
})

test('CdpPipeConnection times out pending commands and fails closed after close', async () => {
  const { connection } = createPipePair()
  await assert.rejects(
    connection.send('Test.never', {}, { timeoutMs: 20 }),
    /timed out/,
  )
  connection.close()
  await assert.rejects(
    connection.send('Test.afterClose'),
    /closed/,
  )
})
