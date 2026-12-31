import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SlimeError } from '../errors.js'

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function normalizeTimeout(timeoutMs) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) {
    throw new SlimeError('validation_failed', 'CDP pipe timeoutMs must be an integer between 1 and 120000')
  }
  return timeoutMs
}

export class CdpPipeConnection {
  constructor({ writable, readable, timeoutMs = 15000 } = {}) {
    if (!writable || typeof writable.write !== 'function') {
      throw new SlimeError('validation_failed', 'CDP pipe requires a writable stream')
    }
    if (!readable || typeof readable.on !== 'function') {
      throw new SlimeError('validation_failed', 'CDP pipe requires a readable stream')
    }
    this.writable = writable
    this.readable = readable
    this.timeoutMs = normalizeTimeout(timeoutMs)
    this.nextId = 1
    this.pending = new Map()
    this.waiters = new Set()
    this.listeners = new Set()
    this.buffer = ''
    this.closed = false

    this._dataHandler = (chunk) => this._onData(chunk)
    readable.setEncoding?.('utf8')
    readable.on('data', this._dataHandler)
    readable.on('close', () => this._fail(new SlimeError('unavailable', 'CDP pipe closed')))
    readable.on('error', (error) => this._fail(
      new SlimeError('unavailable', `CDP pipe failed: ${errorMessage(error)}`),
    ))
  }

  onEvent(listener) {
    if (typeof listener !== 'function') {
      throw new SlimeError('validation_failed', 'CDP pipe event listener must be a function')
    }
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  send(method, params = {}, { sessionId, timeoutMs = this.timeoutMs } = {}) {
    if (this.closed) {
      return Promise.reject(new SlimeError('unavailable', 'CDP pipe is closed'))
    }
    normalizeTimeout(timeoutMs)
    const id = this.nextId
    this.nextId += 1
    const message = {
      id,
      method,
      params,
      ...(sessionId === undefined ? {} : { sessionId }),
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new SlimeError('unavailable', `CDP ${method} timed out`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, method })
      try {
        this.writable.write(`${JSON.stringify(message)}\0`)
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new SlimeError(
          'unavailable',
          `CDP failed to send ${method}: ${errorMessage(error)}`,
        ))
      }
    })
  }

  waitForEvent(method, { sessionId, timeoutMs = this.timeoutMs, predicate } = {}) {
    normalizeTimeout(timeoutMs)
    let waiter
    let timer
    const promise = new Promise((resolve, reject) => {
      waiter = {
        method,
        sessionId,
        predicate,
        finish: (params) => {
          if (!this.waiters.delete(waiter)) return
          clearTimeout(timer)
          resolve(params)
        },
        cancel: () => {
          if (!this.waiters.delete(waiter)) return
          clearTimeout(timer)
          resolve(null)
        },
        reject: (error) => {
          if (!this.waiters.delete(waiter)) return
          clearTimeout(timer)
          reject(error)
        },
      }
      this.waiters.add(waiter)
      timer = setTimeout(() => {
        waiter.reject(new SlimeError('unavailable', `CDP event ${method} timed out`))
      }, timeoutMs)
    })
    return {
      promise,
      cancel: () => waiter?.cancel(),
    }
  }

  close() {
    this._fail(new SlimeError('unavailable', 'CDP pipe closed'))
  }

  _onData(chunk) {
    if (this.closed) return
    this.buffer += chunk
    let index
    while ((index = this.buffer.indexOf('\0')) !== -1) {
      const raw = this.buffer.slice(0, index)
      this.buffer = this.buffer.slice(index + 1)
      if (raw.length === 0) continue
      let message
      try {
        message = JSON.parse(raw)
      } catch (error) {
        this._fail(new SlimeError(
          'unavailable',
          `CDP pipe returned invalid JSON: ${errorMessage(error)}`,
        ))
        return
      }
      this._onMessage(message)
    }
  }

  _onMessage(message) {
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.error) {
        pending.reject(new SlimeError(
          'unavailable',
          `CDP ${pending.method} failed: ${message.error.message ?? 'unknown error'}`,
          { code: message.error.code, data: message.error.data },
        ))
      } else {
        pending.resolve(message.result ?? {})
      }
      return
    }
    if (typeof message.method !== 'string') return
    for (const listener of [...this.listeners]) {
      try {
        listener(message)
      } catch {}
    }
    for (const waiter of [...this.waiters]) {
      if (waiter.method !== message.method) continue
      if (waiter.sessionId !== undefined && waiter.sessionId !== message.sessionId) continue
      if (waiter.predicate && !waiter.predicate(message.params ?? {})) continue
      waiter.finish(message.params ?? {})
    }
  }

  _fail(error) {
    if (this.closed) return
    this.closed = true
    this.readable.removeListener?.('data', this._dataHandler)
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    for (const waiter of [...this.waiters]) waiter.reject(error)
    this.listeners.clear()
  }
}

export async function launchCdpPipeBrowser({
  browserPath,
  args = [],
  timeoutMs = 15000,
  profileDir,
  keepProfile = false,
} = {}) {
  if (typeof browserPath !== 'string' || browserPath.length === 0) {
    throw new SlimeError('validation_failed', 'CDP pipe browser requires a browserPath')
  }
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    throw new SlimeError('validation_failed', 'CDP pipe browser args must be an array of strings')
  }
  normalizeTimeout(timeoutMs)

  const ownedProfile = profileDir === undefined
  const actualProfileDir = profileDir ?? await mkdtemp(join(tmpdir(), 'dsh-slime-cdp-pipe-'))
  const browserArgs = [
    '--headless=new',
    '--disable-gpu',
    '--disable-software-rasterizer',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-pipe',
    `--user-data-dir=${actualProfileDir}`,
    ...args,
    'about:blank',
  ]
  const child = spawn(browserPath, browserArgs, {
    stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const connection = new CdpPipeConnection({
    writable: child.stdio[3],
    readable: child.stdio[4],
    timeoutMs,
  })
  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    connection.close()
    if (child.exitCode === null) {
      try {
        child.kill('SIGTERM')
      } catch {}
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
    if (child.exitCode === null) {
      try {
        child.kill('SIGKILL')
      } catch {}
    }
    if (ownedProfile && !keepProfile) {
      await rm(actualProfileDir, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 200,
      }).catch(() => {})
    }
  }

  try {
    const version = await connection.send('Browser.getVersion', {}, { timeoutMs })
    return {
      child,
      connection,
      profileDir: actualProfileDir,
      version,
      dispose,
    }
  } catch (error) {
    await dispose()
    throw error
  }
}
