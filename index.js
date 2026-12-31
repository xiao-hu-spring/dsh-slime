import { SlimeRuntime } from './src/runtime.js'
import { createSlimeTools } from './src/tools.js'
import { JsonlEventStore } from './src/event-store.js'
import { JsonlRunStore, RunJournal } from './src/run-journal.js'
import { SlimeError } from './src/errors.js'

export const name = 'dsh-slime'
export const inject = ['tools']

const RPC_CHANNEL = '/slime'
const MAX_PROMPT_PARTS = 12
const MAX_PROMPT_OBJECT_TYPES = 4

function rpcError(error, fallbackCode, fallbackMessage) {
  if (error instanceof SlimeError) return error.toJSON()
  return {
    code: fallbackCode,
    message: error instanceof Error && error.message ? error.message : fallbackMessage,
  }
}

function buildSlimeRoutingSection(runtime) {
  const parts = runtime.listParts()
  if (parts.length === 0) return ''
  const domains = parts.slice(0, MAX_PROMPT_PARTS).map((part) => {
    const objectTypes = part.objectTypes
      .slice(0, MAX_PROMPT_OBJECT_TYPES)
      .map((objectType) => objectType.id)
    const suffix = objectTypes.length === 0
      ? ''
      : `:${objectTypes.join('/')}${part.objectTypes.length > MAX_PROMPT_OBJECT_TYPES ? '/…' : ''}`
    return `${part.partId}${suffix}`
  }).join('; ')
  const truncated = parts.length > MAX_PROMPT_PARTS ? '; …' : ''
  return [
    `Slime routing: registered part domains are ${domains}${truncated}.`,
    'Use Slime tools only when the user task directly involves one of these registered domains or their objects; for unrelated coding, file, shell, web-search, or chat tasks, do not call Slime tools.',
    'When a task matches, call slime_list_parts once, then use slime_read_context/slime_search for reads or slime_invoke for actions. Never call Slime speculatively just to inspect parts.',
  ].join('\n')
}

export function apply(ctx, config = {}) {
  const eventStore = config.eventStore
    ?? (config.eventLogPath === undefined || config.eventLogPath === null
      ? null
      : new JsonlEventStore({ filePath: config.eventLogPath }))
  const runJournal = config.runJournal ?? new RunJournal({
    store: config.runLogPath === undefined || config.runLogPath === null
      ? null
      : new JsonlRunStore({ filePath: config.runLogPath }),
    ...(config.now === undefined ? {} : { now: config.now }),
  })
  const runtime = new SlimeRuntime({
    eventLogLimit: config.eventLogLimit,
    eventStore,
    runJournal,
  })
  ctx.provide('slime', runtime)
  const getApproval = () => (typeof ctx.get === 'function' ? ctx.get('approval') : ctx.approval)
  for (const tool of createSlimeTools(runtime, { getApproval })) {
    ctx.tools.register(tool)
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], (scope) => {
      if (
        typeof scope.effect !== 'function'
        || !scope.systemPrompt
        || typeof scope.systemPrompt.section !== 'function'
      ) {
        return
      }
      scope.effect(() => scope.systemPrompt.section({
        name: 'slime:routing',
        order: 4100,
        interpolate: false,
        text: () => buildSlimeRoutingSection(runtime),
      }), 'dsh-slime: system prompt routing')
    })
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['connection', 'webServer'], (scope) => {
      if (
        typeof scope.effect !== 'function'
        || !scope.connection
        || !scope.connection.rpc
        || typeof scope.connection.rpc.handle !== 'function'
      ) {
        return
      }
      scope.effect(() => {
        const disposePromise = scope.connection.rpc.handle(
          RPC_CHANNEL,
          async (method, payload = {}) => {
            try {
              const params = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
                ? payload
                : {}
              let value
              switch (method) {
                case 'snapshot':
                  value = runtime.uiSnapshot({
                    limit: params.limit,
                    status: params.status,
                  })
                  break
                case 'run':
                  value = runtime.getRun(params.runId)
                  break
                case 'runs':
                  value = runtime.listRuns({
                    limit: params.limit,
                    status: params.status,
                  })
                  break
                case 'events':
                  value = runtime.events({
                    partId: params.partId,
                    afterSeq: params.afterSeq,
                    limit: params.limit,
                  })
                  break
                default:
                  return {
                    ok: false,
                    error: {
                      code: 'slime/unknown-method',
                      message: `Unknown Slime RPC method "${method}"`,
                    },
                  }
              }
              return { ok: true, value: value === undefined ? null : value }
            } catch (error) {
              return { ok: false, error: rpcError(error, 'slime/rpc-error', 'Slime RPC failed') }
            }
          },
        )
        return async () => {
          try {
            const dispose = await disposePromise
            if (typeof dispose === 'function') dispose()
          } catch {
            // The connection may already be gone while the plugin is unloading.
          }
        }
      }, 'dsh-slime: connection rpc channel')
    })
  }
}
