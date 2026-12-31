import {
  createFixture,
  createLongFixture,
  createTraditionalBrowser,
  createTraditionalCatalog,
  createTraditionalNotes,
} from './fixture.js'
import { appendEvent, errorSummary } from './log.js'

export const name = 'dsh-slime-ab-traditional'
export const inject = ['tools']

function renderJson(_args, value) {
  return [{
    type: 'text',
    text: JSON.stringify(value, null, 2),
  }]
}

function outputSchema(properties, required = Object.keys(properties)) {
  return {
    type: 'object',
    additionalProperties: false,
    required,
    properties,
  }
}

function resolveOptions(config) {
  const mode = config.mode ?? process.env.DSH_SLIME_AB_MODE ?? 'traditional'
  if (mode !== 'traditional') return null
  const scenario = config.scenario ?? process.env.DSH_SLIME_AB_SCENARIO ?? 'happy-path'
  const logPath = config.logPath ?? process.env.DSH_SLIME_AB_LOG
  if (!logPath) {
    throw new Error('DSH_SLIME_AB_LOG is required for the traditional A/B profile')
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

function createTraditionalTools({ domDrift, longWorkflow }) {
  const fixture = longWorkflow ? createLongFixture() : createFixture()
  const browser = createTraditionalBrowser(fixture, { domDrift })
  const notes = createTraditionalNotes()
  const catalog = createTraditionalCatalog()

  const tools = [
    {
      name: 'browser_goto',
      description: 'Open an http(s) URL in the managed browser. This baseline returns the page title and URL.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['url'],
        properties: {
          url: { type: 'string', minLength: 1 },
        },
      },
      output: {
        schema: outputSchema({
          url: { type: 'string' },
          title: { type: 'string' },
        }),
        render: renderJson,
      },
      host: 'independent',
      timeoutMs: 10000,
      async execute(args) {
        return browser.goto(args.url)
      },
    },
    {
      name: 'browser_snapshot',
      description: 'Read a full DOM-like snapshot of the current page: visible text plus every link with a selector, role, name, href, and text. Use the returned selector with browser_click.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      output: {
        schema: outputSchema({
          url: { type: 'string' },
          title: { type: 'string' },
          text: { type: 'string' },
          elements: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['selector', 'role', 'name', 'href', 'text'],
              properties: {
                selector: { type: 'string' },
                role: { type: 'string' },
                name: { type: 'string' },
                href: { type: 'string' },
                text: { type: 'string' },
              },
            },
          },
        }),
        render: renderJson,
      },
      host: 'independent',
      timeoutMs: 10000,
      async execute() {
        return browser.snapshot()
      },
    },
    {
      name: 'browser_click',
      description: 'Click one link in the current DOM snapshot by selector. If the selector is stale, take a fresh snapshot and retry.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['selector'],
        properties: {
          selector: { type: 'string', minLength: 1 },
        },
      },
      output: {
        schema: outputSchema({
          url: { type: 'string' },
          title: { type: 'string' },
        }),
        render: renderJson,
      },
      host: 'independent',
      timeoutMs: 10000,
      async execute(args) {
        return browser.click(args.selector)
      },
    },
    {
      name: 'notes_save',
      description: 'Save a note with a title and body in the baseline notes store.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['title'],
        properties: {
          title: { type: 'string', minLength: 1 },
          body: { type: 'string' },
        },
      },
      output: {
        schema: outputSchema({
          id: { type: 'string' },
        }),
        render: renderJson,
      },
      host: 'independent',
      timeoutMs: 5000,
      async execute(args) {
        return notes.save({ title: args.title, body: args.body ?? '' })
      },
    },
    {
      name: 'browser_close',
      description: 'Close the managed browser tab.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      output: {
        schema: outputSchema({
          closed: { type: 'boolean' },
        }),
        render: renderJson,
      },
      host: 'independent',
      timeoutMs: 5000,
      async execute() {
        return browser.close()
      },
    },
  ]

  if (longWorkflow) {
    tools.splice(tools.length - 1, 0, {
      name: 'catalog_create',
      description: 'Create a catalog entry with a stable key, title, summary, and ordered source URLs. Return the entry id needed by catalog_update.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['key', 'title', 'summary', 'sources'],
        properties: {
          key: { type: 'string', minLength: 1 },
          title: { type: 'string', minLength: 1 },
          summary: { type: 'string', minLength: 1 },
          sources: {
            type: 'array',
            minItems: 1,
            items: { type: 'string', minLength: 1 },
          },
        },
      },
      output: {
        schema: outputSchema({
          id: { type: 'string' },
          key: { type: 'string' },
          version: { type: 'integer' },
        }),
        render: renderJson,
      },
      host: 'independent',
      timeoutMs: 5000,
      async execute(args) {
        return catalog.create({
          key: args.key,
          title: args.title,
          summary: args.summary,
          sources: args.sources,
        })
      },
    }, {
      name: 'catalog_update',
      description: 'Update an existing catalog entry by id. Provide the new summary and ordered source URLs.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'summary', 'sources'],
        properties: {
          id: { type: 'string', minLength: 1 },
          summary: { type: 'string', minLength: 1 },
          sources: {
            type: 'array',
            minItems: 1,
            items: { type: 'string', minLength: 1 },
          },
        },
      },
      output: {
        schema: outputSchema({
          id: { type: 'string' },
          key: { type: 'string' },
          version: { type: 'integer' },
        }),
        render: renderJson,
      },
      host: 'independent',
      timeoutMs: 5000,
      async execute(args) {
        return catalog.update({
          id: args.id,
          summary: args.summary,
          sources: args.sources,
        })
      },
    })
  }

  return tools
}

export function apply(ctx, config = {}) {
  const options = resolveOptions(config)
  if (options === null) return
  const longWorkflow = options.scenario === 'long-workflow'
  const tools = createTraditionalTools({
    domDrift: options.scenario === 'dom-drift' || longWorkflow,
    longWorkflow,
  })
  for (const tool of tools) {
    registerLoggedTool(ctx, options.logPath, tool)
  }
  appendEvent(options.logPath, {
    type: 'plugin',
    phase: 'ready',
    mode: 'traditional',
    scenario: options.scenario,
    tools: tools.map((tool) => tool.name),
  })
}
