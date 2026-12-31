import { createBrowserPart } from '../../src/parts/browser.js'
import { createNotesPart } from '../../src/parts/notes.js'
import { SlimeRuntime } from '../../src/runtime.js'
import { createSlimeTools } from '../../src/tools.js'
import { createCatalogPart } from './catalog.js'
import { createFixture, createLongFixture, createSemanticLoader } from './fixture.js'
import { appendEvent, errorSummary } from './log.js'

export const name = 'dsh-slime-ab-slime'
export const inject = ['tools']

function resolveOptions(config) {
  const mode = config.mode ?? process.env.DSH_SLIME_AB_MODE ?? 'slime'
  if (mode !== 'slime') return null
  const scenario = config.scenario ?? process.env.DSH_SLIME_AB_SCENARIO ?? 'happy-path'
  const logPath = config.logPath ?? process.env.DSH_SLIME_AB_LOG
  if (!logPath) {
    throw new Error('DSH_SLIME_AB_LOG is required for the Slime A/B profile')
  }
  return { logPath, scenario }
}

function registerLoggedTool(ctx, logPath, tool) {
  const originalExecute = tool.execute
  ctx.tools.register({
    ...tool,
    async execute(args, exec = {}) {
      const callId = exec?.callId ?? null
      appendEvent(logPath, {
        type: 'tool',
        phase: 'start',
        callId,
        name: tool.name,
        args,
      })
      try {
        const result = await originalExecute(args, exec)
        appendEvent(logPath, {
          type: 'tool',
          phase: 'end',
          callId,
          name: tool.name,
          result,
        })
        return result
      } catch (error) {
        appendEvent(logPath, {
          type: 'tool',
          phase: 'error',
          callId,
          name: tool.name,
          error: errorSummary(error),
        })
        throw error
      }
    },
  })
}

export function apply(ctx, config = {}) {
  const options = resolveOptions(config)
  if (options === null) return

  const runtime = new SlimeRuntime()
  const longWorkflow = options.scenario === 'long-workflow'
  const fixture = longWorkflow ? createLongFixture() : createFixture()
  runtime.register(createNotesPart())
  if (longWorkflow) runtime.register(createCatalogPart())
  runtime.register(createBrowserPart({
    loader: createSemanticLoader(fixture),
  }))
  const getApproval = () => (typeof ctx.get === 'function' ? ctx.get('approval') : ctx.approval)
  const tools = createSlimeTools(runtime, { getApproval })

  for (const tool of tools) {
    registerLoggedTool(ctx, options.logPath, tool)
  }
  appendEvent(options.logPath, {
    type: 'plugin',
    phase: 'ready',
    mode: 'slime',
    scenario: options.scenario,
    projection: 'compact-model',
    tools: tools.map((tool) => tool.name),
  })
}
