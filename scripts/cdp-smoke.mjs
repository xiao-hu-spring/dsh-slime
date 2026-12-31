#!/usr/bin/env node

import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import process from 'node:process'
import { createCdpBrowserLoader } from '../src/parts/browser-adapters.js'
import { createBrowserPart } from '../src/parts/browser.js'
import { SlimeRuntime } from '../src/runtime.js'
import { findChromiumBrowser } from './browser-locator.mjs'

const DEFAULT_TIMEOUT_MS = 15000

function printHelp() {
  console.log(`Usage: node scripts/cdp-smoke.mjs [options]

Options:
  --endpoint <url>     Use an existing CDP HTTP or WebSocket endpoint.
  --browser <path>     Browser executable to launch.
  --timeout-ms <ms>    CDP and load timeout, 1000-120000 (default ${DEFAULT_TIMEOUT_MS}).
  --no-sandbox         Add --no-sandbox when launching Chromium.
  --headed             Launch a visible browser instead of headless mode.
  --help               Show this help.
`)
}

function parseArgs(argv) {
  const options = {
    endpoint: undefined,
    browser: undefined,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    noSandbox: false,
    headed: false,
    help: false,
  }

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (arg === '--no-sandbox') {
      options.noSandbox = true
      continue
    }
    if (arg === '--headed') {
      options.headed = true
      continue
    }
    if (arg === '--endpoint' || arg === '--browser' || arg === '--timeout-ms') {
      const value = argv[index + 1]
      if (value === undefined) throw new Error(`Missing value for ${arg}`)
      index += 1
      if (arg === '--endpoint') options.endpoint = value
      if (arg === '--browser') options.browser = value
      if (arg === '--timeout-ms') options.timeoutMs = Number(value)
      continue
    }
    throw new Error(`Unknown option: ${arg}`)
  }

  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 1000 || options.timeoutMs > 120000) {
    throw new Error('--timeout-ms must be an integer between 1000 and 120000')
  }
  return options
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function isHttpEndpoint(endpoint) {
  return /^https?:\/\//i.test(endpoint)
}

function startTestServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((request, response) => {
      const pathname = new URL(request.url, 'http://127.0.0.1').pathname
      const isNext = pathname === '/next'
      const title = isNext ? 'Slime CDP Smoke Next' : 'Slime CDP Smoke'
      const body = isNext
        ? '<h1>Next Page</h1><p>Second semantic document.</p><a href="/">Home</a>'
        : '<h1>Hello CDP</h1><p>Semantic browser kernel.</p><a href="/next">Next</a>'
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(`<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`)
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

async function waitForDevToolsPort(profileDir, timeoutMs) {
  const portFile = join(profileDir, 'DevToolsActivePort')
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const content = await readFile(portFile, 'utf8')
      const port = Number(content.split(/\r?\n/)[0])
      if (Number.isInteger(port) && port > 0) return port
    } catch {}
    await delay(100)
  }
  throw new Error(`Browser did not expose a DevTools port within ${timeoutMs}ms`)
}

async function waitForCdpVersion(endpoint, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      const response = await fetch(endpoint, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(Math.min(1000, timeoutMs)),
      })
      if (response.ok) return await response.json()
      lastError = new Error(`HTTP ${response.status}`)
    } catch (error) {
      lastError = error
    }
    await delay(200)
  }
  throw new Error(`CDP endpoint did not become ready: ${lastError?.message ?? 'unknown error'}`)
}

async function closeBrowserViaCdp(endpoint, timeoutMs) {
  const version = await waitForCdpVersion(endpoint, Math.min(timeoutMs, 3000))
  if (typeof version?.webSocketDebuggerUrl !== 'string') return false

  return new Promise((resolve) => {
    let socket
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        socket?.close()
      } catch {}
      resolve(value)
    }
    const timer = setTimeout(() => finish(false), Math.min(timeoutMs, 3000))
    try {
      socket = new WebSocket(version.webSocketDebuggerUrl)
    } catch {
      finish(false)
      return
    }
    socket.addEventListener('open', () => {
      try {
        socket.send(JSON.stringify({ id: 1, method: 'Browser.close' }))
      } catch {
        finish(false)
        return
      }
      setTimeout(() => finish(true), 500)
    })
    socket.addEventListener('error', () => finish(false))
  })
}

function stopBrowserProcess(child, browserPid) {
  const processIds = [...new Set([browserPid, child?.pid].filter(Number.isInteger))]
  if (processIds.length === 0) return
  if (child && child.exitCode === null) {
    try {
      child.kill('SIGTERM')
    } catch {}
  }
  if (process.platform === 'win32') {
    for (const processId of processIds) {
      spawnSync('taskkill', ['/PID', String(processId), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
    }
    return
  }
  for (const processId of processIds) {
    if (processId === child?.pid) continue
    try {
      process.kill(processId, 'SIGTERM')
    } catch {}
  }
}

function assertSmokeResult({ opened, first, navigated, second, back, third }) {
  if (opened.events[0]?.type !== 'browser.tab_opened') {
    throw new Error('browser.open_url did not emit browser.tab_opened')
  }
  if (navigated.events[0]?.type !== 'browser.tab_navigated') {
    throw new Error('browser.navigate did not emit browser.tab_navigated')
  }
  if (back.events[0]?.type !== 'browser.tab_navigated') {
    throw new Error('browser.go_back did not emit browser.tab_navigated')
  }
  if (first.result.title !== 'Slime CDP Smoke') {
    throw new Error(`Unexpected first page title: ${first.result.title}`)
  }
  if (!first.result.text.includes('Semantic browser kernel.')) {
    throw new Error('First page text did not include the expected marker')
  }
  if (second.result.title !== 'Slime CDP Smoke Next') {
    throw new Error(`Unexpected second page title: ${second.result.title}`)
  }
  if (!second.result.text.includes('Second semantic document.')) {
    throw new Error('Second page text did not include the expected marker')
  }
  if (third.result.title !== 'Slime CDP Smoke') {
    throw new Error(`Unexpected back-navigation title: ${third.result.title}`)
  }
}

async function runBrowserFlow({ endpoint, timeoutMs, baseUrl }) {
  const loader = createCdpBrowserLoader({ endpoint, timeoutMs })
  const runtime = new SlimeRuntime()
  runtime.register(createBrowserPart({ loader }))

  const commandGrants = runtime.permissionGrants('browser')
  const readGrants = runtime.readGrants('browser')
  const opened = await runtime.invoke(
    'browser.open_url',
    { url: `${baseUrl}/` },
    { actor: 'cdp-smoke', idempotencyKey: 'cdp-smoke-open', grants: commandGrants },
  )
  const first = await runtime.invoke(
    'browser.read_page',
    {},
    { actor: 'cdp-smoke', grants: readGrants },
  )
  const tabs = await runtime.invoke(
    'browser.list_tabs',
    {},
    { actor: 'cdp-smoke', grants: readGrants },
  )
  if (typeof tabs.result.activeTabId !== 'string') {
    throw new Error('browser.list_tabs did not return an active tab')
  }
  const tabId = tabs.result.activeTabId
  const navigated = await runtime.invoke(
    'browser.navigate',
    { tabId, url: `${baseUrl}/next` },
    { actor: 'cdp-smoke', idempotencyKey: 'cdp-smoke-navigate', grants: commandGrants },
  )
  const second = await runtime.invoke(
    'browser.read_page',
    {},
    { actor: 'cdp-smoke', grants: readGrants },
  )
  const back = await runtime.invoke(
    'browser.go_back',
    { tabId },
    { actor: 'cdp-smoke', idempotencyKey: 'cdp-smoke-back', grants: commandGrants },
  )
  const third = await runtime.invoke(
    'browser.read_page',
    {},
    { actor: 'cdp-smoke', grants: readGrants },
  )

  assertSmokeResult({ opened, first, navigated, second, back, third })
  return {
    ok: true,
    pages: [first.result.title, second.result.title, third.result.title],
    events: [
      opened.events[0].type,
      navigated.events[0].type,
      back.events[0].type,
    ],
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    printHelp()
    return
  }

  const server = await startTestServer()
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  let browser
  let browserPid
  let browserStderr = ''
  let profileDir
  let endpoint = options.endpoint

  try {
    if (!endpoint) {
      const browserPath = findChromiumBrowser(options.browser)
      profileDir = await mkdtemp(join(tmpdir(), 'dsh-slime-cdp-'))
      const args = [
        ...(options.headed ? [] : ['--headless=new']),
        '--disable-gpu',
        '--disable-software-rasterizer',
        '--disable-dev-shm-usage',
        '--no-first-run',
        '--no-default-browser-check',
        '--remote-debugging-port=0',
        `--user-data-dir=${profileDir}`,
        ...(options.noSandbox ? ['--no-sandbox'] : []),
        'about:blank',
      ]
      browser = spawn(browserPath, args, {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      })
      browser.stderr?.setEncoding('utf8')
      browser.stderr?.on('data', (chunk) => {
        browserStderr = `${browserStderr}${chunk}`.slice(-4000)
        if (browserPid === undefined) {
          const match = browserStderr.match(/\[(\d+):/)
          if (match) browserPid = Number(match[1])
        }
      })
      const port = await waitForDevToolsPort(profileDir, options.timeoutMs)
      endpoint = `http://127.0.0.1:${port}`
    }

    if (isHttpEndpoint(endpoint)) {
      await waitForCdpVersion(endpoint, options.timeoutMs)
    }
    const summary = await runBrowserFlow({
      endpoint,
      timeoutMs: options.timeoutMs,
      baseUrl,
    })
    console.log(JSON.stringify(summary, null, 2))
  } finally {
    await new Promise((resolve) => server.close(resolve))
    if (profileDir) {
      if (endpoint) {
        try {
          await closeBrowserViaCdp(endpoint, options.timeoutMs)
        } catch {}
      }
      stopBrowserProcess(browser, browserPid)
      await delay(500)
      try {
        await rm(profileDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 })
      } catch {}
    }
  }
}

main().catch((error) => {
  console.error(error?.stack ?? error)
  process.exitCode = 1
})
