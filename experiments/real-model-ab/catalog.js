import { SlimeError } from '../../src/errors.js'
import { capabilityRequiresApproval, parseObjectRef } from '../../src/contract.js'

const PART_ID = 'catalog'
const READ_PERMISSION = 'catalog.read'
const WRITE_PERMISSION = 'catalog.write'

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function makeRef(entry) {
  return `${PART_ID}/entry/${entry.id}@${entry.version}`
}

function makeItem(entry, observedAt) {
  return {
    ref: makeRef(entry),
    value: {
      id: entry.id,
      key: entry.key,
      title: entry.title,
      summary: entry.summary,
      sources: [...entry.sources],
      version: entry.version,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    },
    observedAt,
    source: 'catalog',
    trust: 'trusted',
    redactions: [],
  }
}

function requireGrants(actionContext, permissions) {
  if (!isObject(actionContext) || !Array.isArray(actionContext.grants)) {
    throw new SlimeError('permission_denied', 'Catalog part received an invalid action context')
  }
  const missing = permissions.filter((permission) => !actionContext.grants.includes(permission))
  if (missing.length > 0) {
    throw new SlimeError('permission_denied', 'Catalog part denied access', {
      requiredPermissions: [...permissions],
      missingPermissions: missing,
    })
  }
}

function requireApproval(actionContext, capability) {
  if (capabilityRequiresApproval(capability)
    && (!Array.isArray(actionContext.approvalRefs) || actionContext.approvalRefs.length === 0)) {
    throw new SlimeError('approval_required', `Catalog command "${capability.id}" requires approval`)
  }
}

function validateSources(sources) {
  if (new Set(sources).size !== sources.length) {
    throw new SlimeError('validation_failed', 'Catalog sources must not contain duplicates')
  }
}

function buildManifest() {
  return {
    protocolVersion: '0.1',
    partId: PART_ID,
    name: 'Source Catalog',
    version: '0.1.0',
    description: 'A benchmark-only catalog of versioned source records used to exercise cross-part long workflows.',
    trustLevel: 'native',
    coverage: 'partial',
    permissions: [READ_PERMISSION, WRITE_PERMISSION],
    objectTypes: [
      {
        id: 'entry',
        title: 'Catalog entry',
        description: 'A versioned source index entry with a key, title, summary, and ordered source URLs.',
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'key', 'title', 'summary', 'sources', 'version', 'createdAt', 'updatedAt'],
          properties: {
            id: { type: 'string', minLength: 1 },
            key: { type: 'string', minLength: 1 },
            title: { type: 'string', minLength: 1 },
            summary: { type: 'string' },
            sources: { type: 'array', items: { type: 'string', minLength: 1 } },
            version: { type: 'integer', minimum: 1 },
            createdAt: { type: 'string' },
            updatedAt: { type: 'string' },
          },
        },
      },
    ],
    events: [
      {
        id: 'catalog.entry_created',
        title: 'Catalog entry created',
        objectTypes: ['entry'],
        payloadSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['entryId', 'key', 'version'],
          properties: {
            entryId: { type: 'string', minLength: 1 },
            key: { type: 'string', minLength: 1 },
            version: { type: 'integer', minimum: 1 },
          },
        },
      },
      {
        id: 'catalog.entry_updated',
        title: 'Catalog entry updated',
        objectTypes: ['entry'],
        payloadSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['entryId', 'version', 'fields'],
          properties: {
            entryId: { type: 'string', minLength: 1 },
            version: { type: 'integer', minimum: 1 },
            fields: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    ],
    capabilities: [
      {
        id: 'catalog.get_entry',
        kind: 'query',
        title: 'Get catalog entry',
        description: 'Read a catalog entry by its stable key.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['key'],
          properties: {
            key: { type: 'string', minLength: 1 },
          },
        },
        outputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['entryRef', 'key', 'title', 'summary', 'sources', 'version'],
          properties: {
            entryRef: { type: 'string', minLength: 1 },
            key: { type: 'string', minLength: 1 },
            title: { type: 'string', minLength: 1 },
            summary: { type: 'string' },
            sources: { type: 'array', items: { type: 'string', minLength: 1 } },
            version: { type: 'integer', minimum: 1 },
          },
        },
        permissions: [READ_PERMISSION],
        risk: 'read',
        approval: 'never',
        idempotency: 'not-applicable',
      },
      {
        id: 'catalog.create_entry',
        kind: 'command',
        title: 'Create catalog entry',
        description: 'Create a versioned catalog entry with a stable key and ordered source URLs.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['key', 'title', 'summary', 'sources'],
          properties: {
            key: { type: 'string', minLength: 1, pattern: '^[a-z0-9][a-z0-9-]*$' },
            title: { type: 'string', minLength: 1 },
            summary: { type: 'string', minLength: 1 },
            sources: {
              type: 'array',
              minItems: 1,
              items: { type: 'string', minLength: 1 },
            },
          },
        },
        outputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['entryRef', 'key', 'version'],
          properties: {
            entryRef: { type: 'string', minLength: 1 },
            key: { type: 'string', minLength: 1 },
            version: { type: 'integer', minimum: 1 },
          },
        },
        permissions: [WRITE_PERMISSION],
        risk: 'low',
        approval: 'never',
        idempotency: 'required',
        effects: ['entry'],
        emits: ['catalog.entry_created'],
        timeoutMs: 5000,
      },
      {
        id: 'catalog.update_entry',
        kind: 'command',
        title: 'Update catalog entry',
        description: 'Update a catalog entry using its current versioned ObjectRef.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['ref', 'summary', 'sources'],
          properties: {
            ref: { type: 'string', minLength: 1 },
            title: { type: 'string', minLength: 1 },
            summary: { type: 'string', minLength: 1 },
            sources: {
              type: 'array',
              minItems: 1,
              items: { type: 'string', minLength: 1 },
            },
          },
        },
        outputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['entryRef', 'key', 'version'],
          properties: {
            entryRef: { type: 'string', minLength: 1 },
            key: { type: 'string', minLength: 1 },
            version: { type: 'integer', minimum: 1 },
          },
        },
        permissions: [WRITE_PERMISSION],
        risk: 'low',
        approval: 'never',
        idempotency: 'required',
        preconditions: ['The ObjectRef version must match the current catalog entry version.'],
        effects: ['entry'],
        emits: ['catalog.entry_updated'],
        timeoutMs: 5000,
      },
    ],
  }
}

export function createCatalogPart({ now = () => Date.now() } = {}) {
  const manifest = buildManifest()
  const capabilityById = new Map(manifest.capabilities.map((capability) => [capability.id, capability]))
  const entries = new Map()
  const keyToId = new Map()
  let nextId = 1
  let storeVersion = 0
  let eventSeq = 0

  function nowIso() {
    return new Date(now()).toISOString()
  }

  function recentEntry() {
    return [...entries.values()].sort((left, right) => (
      right.updatedMs - left.updatedMs || right.id.localeCompare(left.id)
    ))[0]
  }

  function emit(type, objectRefs, payload, at) {
    eventSeq += 1
    const timestamp = new Date(at).toISOString()
    return {
      eventId: `${PART_ID}:event_${eventSeq}`,
      partId: PART_ID,
      seq: eventSeq,
      type,
      objectRefs,
      occurredAt: timestamp,
      committedAt: timestamp,
      payload,
    }
  }

  function resolveCurrentRef(ref) {
    const parsed = parseObjectRef(ref)
    if (parsed.partId !== PART_ID || parsed.objectType !== 'entry') {
      throw new SlimeError('not_found', `ObjectRef "${ref}" is not a catalog entry`)
    }
    const entry = entries.get(parsed.objectId)
    if (!entry) throw new SlimeError('not_found', `Catalog entry "${parsed.objectId}" does not exist`, { ref })
    if (String(entry.version) !== parsed.version) {
      throw new SlimeError('conflict', `Catalog entry "${parsed.objectId}" has a newer version`, {
        ref,
        currentRef: makeRef(entry),
      })
    }
    return entry
  }

  const context = {
    async focus(sessionId, actionContext) {
      requireGrants(actionContext, [READ_PERMISSION])
      const entry = recentEntry()
      if (!entry) return { items: [] }
      return { items: [makeItem(entry, nowIso())] }
    },

    async query(scope = {}, options = {}, actionContext) {
      requireGrants(actionContext, [READ_PERMISSION])
      if (!isObject(scope)) throw new SlimeError('validation_failed', 'Catalog scope must be an object')
      const limit = options.limit
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new SlimeError('validation_failed', 'Catalog query limit is invalid')
      }
      const hasCursor = options.cursor !== null && options.cursor !== undefined
      const offset = hasCursor ? Number.parseInt(options.cursor, 10) : 0
      if (
        !Number.isSafeInteger(offset)
        || offset < 0
        || (hasCursor && String(offset) !== String(options.cursor))
      ) {
        throw new SlimeError('validation_failed', 'Catalog query cursor is invalid')
      }
      const needle = scope.text === undefined ? null : String(scope.text).toLowerCase()
      if (scope.text !== undefined && typeof scope.text !== 'string') {
        throw new SlimeError('validation_failed', 'Catalog scope.text must be a string')
      }
      const ordered = [...entries.values()]
        .filter((entry) => needle === null
          || entry.key.toLowerCase().includes(needle)
          || entry.title.toLowerCase().includes(needle)
          || entry.summary.toLowerCase().includes(needle)
          || entry.sources.some((source) => source.toLowerCase().includes(needle)))
        .sort((left, right) => right.updatedMs - left.updatedMs || right.id.localeCompare(left.id))
      const slice = ordered.slice(offset, offset + limit)
      const observedAt = nowIso()
      const nextCursor = offset + slice.length < ordered.length ? String(offset + slice.length) : null
      return {
        items: slice.map((entry) => makeItem(entry, observedAt)),
        nextCursor,
        asOf: observedAt,
        truncated: nextCursor !== null,
      }
    },

    async snapshot(refs, actionContext) {
      requireGrants(actionContext, [READ_PERMISSION])
      if (!Array.isArray(refs)) throw new SlimeError('validation_failed', 'Catalog snapshot refs must be an array')
      const observedAt = nowIso()
      const items = refs.map((ref) => makeItem(resolveCurrentRef(ref), observedAt))
      return { items }
    },

    async search(text, options = {}, actionContext) {
      requireGrants(actionContext, [READ_PERMISSION])
      if (typeof text !== 'string' || text.length === 0) {
        throw new SlimeError('validation_failed', 'Catalog search text must be a non-empty string')
      }
      if (Array.isArray(options.objectTypes) && !options.objectTypes.includes('entry')) {
        return { hits: [] }
      }
      const limit = options.limit
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new SlimeError('validation_failed', 'Catalog search limit is invalid')
      }
      const needle = text.toLowerCase()
      const hits = [...entries.values()]
        .map((entry) => {
          const fields = [entry.key, entry.title, entry.summary, ...entry.sources]
          const source = fields.find((field) => field.toLowerCase().includes(needle))
          if (source === undefined) return null
          const at = source.toLowerCase().indexOf(needle)
          const snippet = source.slice(
            Math.max(0, at - 24),
            Math.min(source.length, at + needle.length + 48),
          )
          return {
            ref: makeRef(entry),
            objectType: 'entry',
            score: entry.key.toLowerCase().includes(needle) ? 2 : 1,
            snippet,
            updatedMs: entry.updatedMs,
          }
        })
        .filter((hit) => hit !== null)
        .sort((left, right) => right.score - left.score || right.updatedMs - left.updatedMs)
        .slice(0, limit)
        .map(({ updatedMs, ...hit }) => hit)
      return { hits }
    },
  }

  async function invoke(capabilityId, input, actionContext) {
    const capability = capabilityById.get(capabilityId)
    if (!capability) throw new SlimeError('not_found', `Catalog capability "${capabilityId}" does not exist`)
    requireGrants(actionContext, capability.permissions)
    requireApproval(actionContext, capability)

    if (capabilityId === 'catalog.get_entry') {
      const id = keyToId.get(input.key)
      const entry = id === undefined ? undefined : entries.get(id)
      if (!entry) throw new SlimeError('not_found', `Catalog entry "${input.key}" does not exist`)
      const ref = makeRef(entry)
      return {
        result: {
          entryRef: ref,
          key: entry.key,
          title: entry.title,
          summary: entry.summary,
          sources: [...entry.sources],
          version: entry.version,
        },
        objectRefs: [ref],
        events: [],
        version: storeVersion,
        warnings: [],
      }
    }

    if (capabilityId === 'catalog.create_entry') {
      if (keyToId.has(input.key)) {
        throw new SlimeError('conflict', `Catalog entry "${input.key}" already exists`)
      }
      validateSources(input.sources)
      const at = now()
      const id = `entry_${String(nextId).padStart(3, '0')}`
      nextId += 1
      const timestamp = new Date(at).toISOString()
      const entry = {
        id,
        key: input.key,
        title: input.title,
        summary: input.summary,
        sources: [...input.sources],
        version: 1,
        createdAt: timestamp,
        updatedAt: timestamp,
        updatedMs: at,
      }
      entries.set(entry.id, entry)
      keyToId.set(entry.key, entry.id)
      storeVersion += 1
      const ref = makeRef(entry)
      return {
        result: {
          entryRef: ref,
          key: entry.key,
          version: entry.version,
        },
        objectRefs: [ref],
        events: [emit('catalog.entry_created', [ref], {
          entryId: entry.id,
          key: entry.key,
          version: entry.version,
        }, at)],
        version: storeVersion,
        warnings: [],
      }
    }

    if (capabilityId === 'catalog.update_entry') {
      const entry = resolveCurrentRef(input.ref)
      validateSources(input.sources)
      const at = now()
      const fields = []
      if (input.title !== undefined) {
        entry.title = input.title
        fields.push('title')
      }
      entry.summary = input.summary
      fields.push('summary')
      entry.sources = [...input.sources]
      fields.push('sources')
      entry.version += 1
      entry.updatedAt = new Date(at).toISOString()
      entry.updatedMs = at
      storeVersion += 1
      const ref = makeRef(entry)
      return {
        result: {
          entryRef: ref,
          key: entry.key,
          version: entry.version,
        },
        objectRefs: [ref],
        events: [emit('catalog.entry_updated', [ref], {
          entryId: entry.id,
          version: entry.version,
          fields,
        }, at)],
        version: storeVersion,
        warnings: [],
      }
    }

    throw new SlimeError('not_found', `Catalog capability "${capabilityId}" is not implemented`)
  }

  return {
    manifest,
    context,
    invoke,
  }
}
