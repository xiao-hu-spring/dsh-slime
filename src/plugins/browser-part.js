import { createBrowserPart } from '../parts/browser.js'
import {
  createCdpBrowserSession,
  createCdpBrowserLoader,
  createWebContentsBrowserLoader,
} from '../parts/browser-adapters.js'
import { SlimeError } from '../errors.js'

export const name = 'slime-part-browser'
export const inject = ['slime']

function resolveBackend(config) {
  if (config.loader !== undefined) {
    if (typeof config.loader !== 'function') {
      throw new SlimeError('validation_failed', 'Browser loader must be a function')
    }
    return { loader: config.loader }
  }
  if (config.adapter === undefined || config.adapter === 'http') return {}
  if (config.adapter === 'cdp') {
    if (!config.cdp || typeof config.cdp !== 'object' || Array.isArray(config.cdp)) {
      throw new SlimeError('validation_failed', 'Browser adapter "cdp" requires a cdp config object')
    }
    if (config.cdp.interactive === false) {
      return { loader: createCdpBrowserLoader(config.cdp) }
    }
    return { session: createCdpBrowserSession(config.cdp) }
  }
  if (config.adapter === 'webcontents') {
    if (
      !config.webContents
      || typeof config.webContents !== 'object'
      || Array.isArray(config.webContents)
    ) {
      throw new SlimeError(
        'validation_failed',
        'Browser adapter "webcontents" requires a webContents config object',
      )
    }
    return { loader: createWebContentsBrowserLoader(config.webContents) }
  }
  throw new SlimeError('validation_failed', `Unsupported browser adapter: ${config.adapter}`)
}

export function apply(ctx, config = {}) {
  const backend = resolveBackend(config)
  const part = createBrowserPart({
    initialTabs: config.initialTabs,
    now: config.now,
    maxTabs: config.maxTabs,
    fetchImpl: config.fetchImpl,
    timeoutMs: config.timeoutMs,
    ...(config.session === undefined ? {} : { session: config.session }),
    ...(backend.loader === undefined ? {} : { loader: backend.loader }),
    ...(backend.session === undefined ? {} : { session: backend.session }),
  })
  ctx.effect(() => {
    const unregister = ctx.slime.register(part)
    return () => {
      unregister?.()
      Promise.resolve(part.close?.()).catch(() => {})
    }
  })
}
