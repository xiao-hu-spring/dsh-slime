import { randomUUID } from 'node:crypto'
import { capabilityRequiresApproval } from './contract.js'
import { SlimeError } from './errors.js'

function renderCompactJson(_args, value) {
  return [{
    type: 'text',
    text: JSON.stringify(value),
  }]
}

function toolOutputSchema(properties, required = Object.keys(properties)) {
  return {
    type: 'object',
    additionalProperties: false,
    required,
    properties,
  }
}

function readToolContext(partId) {
  return {
    actor: 'dsh-tool',
    grants: [],
    partId,
  }
}

function approvalReason(capability, justification) {
  const subject = `Slime capability "${capability.id}" (part "${capability.partId}", risk ${capability.risk})`
  return justification ? `${subject} requires approval: ${justification}` : `${subject} requires approval.`
}

function approvalDisplayReason(capability, justification) {
  return {
    en: `Allow Slime capability "${capability.id}" (part "${capability.partId}", risk ${capability.risk})${justification ? `: ${justification}` : ''}?`,
    zh: `允许调用 Slime 部件「${capability.partId}」的能力「${capability.id}」（风险：${capability.risk}）${justification ? `：${justification}` : ''}？`,
  }
}

function truncateText(value, limit) {
  if (typeof value !== 'string' || value.length <= limit) return value
  return `${value.slice(0, Math.max(0, limit - 3))}...`
}

function compactSchemaForModel(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema
  const compact = {
    ...(schema.type === undefined ? {} : { type: schema.type }),
  }
  if (Array.isArray(schema.required) && schema.required.length > 0) compact.required = [...schema.required]
  if (Array.isArray(schema.enum)) compact.enum = [...schema.enum]
  if (schema.const !== undefined) compact.const = schema.const
  if (schema.items && typeof schema.items === 'object') compact.items = compactSchemaForModel(schema.items)
  if (schema.properties && typeof schema.properties === 'object') {
    compact.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([name, property]) => [
        name,
        compactSchemaForModel(property),
      ]),
    )
  }
  return compact
}

function projectPartForModel(part) {
  return {
    partId: part.partId,
    name: part.name,
    description: truncateText(part.description, 44),
    trustLevel: part.trustLevel,
  }
}

function projectCapabilityForModel(capability) {
  const namespaced = typeof capability.partId === 'string'
    && capability.id.startsWith(`${capability.partId}.`)
  const projected = {
    ...(namespaced ? {} : { partId: capability.partId }),
    id: capability.id,
    kind: capability.kind,
    description: truncateText(capability.description, 60),
    risk: capability.risk,
    requiresApproval: capabilityRequiresApproval(capability),
    inputSchema: compactSchemaForModel(capability.inputSchema),
  }
  return projected
}

function projectEventForModel(event) {
  return {
    eventId: event.eventId,
    type: event.type,
  }
}

function projectInvokeResultForModel(result) {
  const projected = {
    ok: result.ok,
    partId: result.partId,
    capabilityId: result.capabilityId,
    result: result.result,
  }
  if (Array.isArray(result.objectRefs) && result.objectRefs.length > 0) {
    projected.objectRefs = [...result.objectRefs]
  }
  if (Array.isArray(result.events) && result.events.length > 0) {
    projected.events = result.events.map(projectEventForModel)
  }
  if (Array.isArray(result.warnings) && result.warnings.length > 0) {
    projected.warnings = [...result.warnings]
  }
  if (result.compensation !== null && result.compensation !== undefined) {
    projected.compensation = result.compensation
  }
  return projected
}

async function requestApproval(getApproval, capability, args, exec) {
  const approver = getApproval()
  if (!approver || typeof approver.request !== 'function') {
    throw new SlimeError(
      'approval_required',
      `Capability "${capability.id}" requires approval, but no DSH approval service is available`,
      { capabilityId: capability.id, partId: capability.partId, risk: capability.risk },
    )
  }
  if (!exec || exec.agent === undefined || exec.agent === null) {
    throw new SlimeError(
      'approval_required',
      `Capability "${capability.id}" requires approval, but the call has no agent to route the approval through`,
      { capabilityId: capability.id, partId: capability.partId, risk: capability.risk },
    )
  }

  const justification = typeof args.justification === 'string' && args.justification.trim().length > 0
    ? args.justification.trim()
    : undefined
  let outcome
  try {
    outcome = await approver.request({
      agent: exec.agent,
      toolName: 'slime_invoke',
      reason: approvalReason(capability, justification),
      displayReason: approvalDisplayReason(capability, justification),
      ...(exec.callId === undefined ? {} : { callId: exec.callId }),
      ...(exec.signal === undefined ? {} : { signal: exec.signal }),
    })
  } catch (error) {
    if (exec.signal?.aborted) throw error
    throw new SlimeError(
      'approval_required',
      `Approval for capability "${capability.id}" could not be requested: ${error instanceof Error ? error.message : String(error)}`,
      { capabilityId: capability.id, partId: capability.partId, risk: capability.risk },
    )
  }

  if (outcome === 'allowed-once') {
    return `dsh-approval:${exec.callId ?? randomUUID()}`
  }
  if (outcome === 'rejected') {
    throw new SlimeError(
      'permission_denied',
      `The user rejected approval for capability "${capability.id}"; the command was not executed. Stop and explain instead of retrying or working around the decision.`,
      { capabilityId: capability.id, partId: capability.partId, risk: capability.risk },
    )
  }
  if (outcome === 'cancelled') {
    if (exec.signal?.aborted) exec.signal.throwIfAborted()
    throw new SlimeError(
      'approval_required',
      `Approval for capability "${capability.id}" was cancelled; the command was not executed`,
      { capabilityId: capability.id, partId: capability.partId, risk: capability.risk },
    )
  }
  throw new SlimeError(
    'approval_required',
    `Approval for capability "${capability.id}" is unavailable; the command was not executed`,
    { capabilityId: capability.id, partId: capability.partId, risk: capability.risk },
  )
}

export function createSlimeTools(runtime, { getApproval = () => undefined } = {}) {
  if (typeof getApproval !== 'function') {
    throw new SlimeError('validation_failed', 'getApproval must be a function')
  }
  return [
    {
      name: 'slime_list_parts',
      description: 'List compact model-facing cards for registered DSH Slime parts and their capabilities. Call only when the user task directly involves a registered Slime part domain, not for unrelated coding, file, shell, or chat work. Cards include the input schema and approval requirement; full contracts and output schemas stay in the runtime.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      output: {
        schema: toolOutputSchema({
          parts: { type: 'array', items: { type: 'object' } },
          capabilities: { type: 'array', items: { type: 'object' } },
        }),
        render: renderCompactJson,
      },
      host: 'independent',
      timeoutMs: 5000,
      async execute() {
        return {
          parts: runtime.listParts().map(projectPartForModel),
          capabilities: runtime.listCapabilities().map(projectCapabilityForModel),
        }
      },
    },
    {
      name: 'slime_read_context',
      description: 'Read current semantic context from one registered DSH Slime part. Returned items reference versioned domain objects and are treated as external data.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['partId'],
        properties: {
          partId: { type: 'string', minLength: 1 },
          scope: { type: 'object', additionalProperties: true },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
      },
      output: {
        schema: toolOutputSchema({
          items: { type: 'array', items: { type: 'object' } },
          asOf: { type: 'string' },
          truncated: { type: 'boolean' },
        }),
        render: renderCompactJson,
      },
      host: 'independent',
      timeoutMs: 10000,
      async execute(args) {
        const context = await runtime.context({
          partIds: [args.partId],
          scope: args.scope ?? {},
          limit: args.limit,
          grants: runtime.readGrants(args.partId),
          actor: 'dsh-tool',
        })
        return {
          items: context.items,
          asOf: context.asOf,
          truncated: context.truncated,
        }
      },
    },
    {
      name: 'slime_search',
      description: 'Search semantic objects inside one registered DSH Slime part. Results contain versioned references and snippets of external data.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['partId', 'text'],
        properties: {
          partId: { type: 'string', minLength: 1 },
          text: { type: 'string', minLength: 1 },
          objectTypes: { type: 'array', items: { type: 'string', minLength: 1 } },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
      },
      output: {
        schema: toolOutputSchema({
          hits: { type: 'array', items: { type: 'object' } },
        }),
        render: renderCompactJson,
      },
      host: 'independent',
      timeoutMs: 10000,
      async execute(args) {
        return runtime.search(args.partId, args.text, {
          objectTypes: args.objectTypes,
          limit: args.limit,
          grants: runtime.readGrants(args.partId),
          actor: 'dsh-tool',
        })
      },
    },
    {
      name: 'slime_invoke',
      description: 'Invoke one registered DSH Slime capability (query or command) with validated input. Use the input schema from slime_list_parts. Provide justification only when the capability card has requiresApproval=true. Omit idempotencyKey unless retrying a command with an uncertain outcome; Slime derives one from the tool call id. Commands that require approval prompt the user through DSH approval before execution; rejected, cancelled, or unavailable approvals leave the command unexecuted. Returns the semantic result, object references, and compact event summaries; full event records stay in the runtime audit log.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['capabilityId'],
        properties: {
          capabilityId: { type: 'string', minLength: 1 },
          partId: { type: 'string', minLength: 1 },
          input: { type: 'object', additionalProperties: true },
          idempotencyKey: { type: 'string', minLength: 1 },
          justification: { type: 'string', minLength: 1 },
        },
      },
      output: {
        schema: toolOutputSchema({
          ok: { type: 'boolean' },
          partId: { type: 'string' },
          capabilityId: { type: 'string' },
          result: {},
          objectRefs: { type: 'array', items: { type: 'string' } },
          events: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['eventId', 'type'],
              properties: {
                eventId: { type: 'string' },
                type: { type: 'string' },
              },
            },
          },
          warnings: { type: 'array', items: { type: 'string' } },
          compensation: {},
        }, ['ok', 'partId', 'capabilityId', 'result']),
        render: renderCompactJson,
      },
      host: 'independent',
      timeoutMs: 30000,
      async execute(args, exec = {}) {
        const capability = runtime.getCapability(args.capabilityId, { partId: args.partId })
        const approvalRefs = capabilityRequiresApproval(capability)
          ? [await requestApproval(getApproval, capability, args, exec)]
          : []
        const idempotencyKey = capability.kind === 'command'
          ? (args.idempotencyKey ?? (exec.callId === undefined ? randomUUID() : `dsh-tool-call:${exec.callId}`))
          : undefined
        const grants = capability.kind === 'query'
          ? runtime.readGrants(capability.partId)
          : runtime.permissionGrants(capability.partId)
        const result = await runtime.invoke(
          capability.id,
          args.input ?? {},
          {
            actor: 'dsh-tool',
            sessionId: exec.agent?.id,
            idempotencyKey,
            approvalRefs,
            grants,
          },
          { partId: capability.partId },
        )
        return projectInvokeResultForModel(result)
      },
    },
  ]
}
