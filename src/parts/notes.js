import { SlimeError } from '../errors.js'
import { capabilityRequiresApproval, parseObjectRef } from '../contract.js'

const PART_ID = 'notes'
const READ_PERMISSION = 'notes.read'
const WRITE_PERMISSION = 'notes.write'

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function makeRef(note) {
  return `${PART_ID}/note/${note.id}@${note.version}`
}

function makeItem(note, observedAt) {
  return {
    ref: makeRef(note),
    value: {
      id: note.id,
      title: note.title,
      body: note.body,
      version: note.version,
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
    },
    observedAt,
    source: 'notes',
    trust: 'trusted',
    redactions: [],
  }
}

function requireGrants(actionContext, permissions) {
  if (!isObject(actionContext) || !Array.isArray(actionContext.grants)) {
    throw new SlimeError('permission_denied', 'Notes part received an invalid action context')
  }
  const missing = permissions.filter((permission) => !actionContext.grants.includes(permission))
  if (missing.length > 0) {
    throw new SlimeError('permission_denied', 'Notes part denied access', {
      requiredPermissions: [...permissions],
      missingPermissions: missing,
    })
  }
}

function requireApproval(actionContext, capability) {
  if (capabilityRequiresApproval(capability)
    && (!Array.isArray(actionContext.approvalRefs) || actionContext.approvalRefs.length === 0)) {
    throw new SlimeError('approval_required', `Notes command "${capability.id}" requires approval`)
  }
}

function buildManifest() {
  return {
    protocolVersion: '0.1',
    partId: PART_ID,
    name: 'Notes',
    version: '0.1.0',
    description: 'A small deterministic notes domain used to exercise the Part Contract.',
    trustLevel: 'native',
    coverage: 'complete',
    permissions: [READ_PERMISSION, WRITE_PERMISSION],
    objectTypes: [
      {
        id: 'note',
        title: 'Note',
        description: 'A versioned text note.',
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'title', 'body', 'version', 'createdAt', 'updatedAt'],
          properties: {
            id: { type: 'string', minLength: 1 },
            title: { type: 'string', minLength: 1, maxLength: 200 },
            body: { type: 'string', maxLength: 100000 },
            version: { type: 'integer', minimum: 1 },
            createdAt: { type: 'string' },
            updatedAt: { type: 'string' },
          },
        },
      },
    ],
    events: [
      {
        id: 'note.created',
        title: 'Note created',
        objectTypes: ['note'],
        payloadSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['noteId', 'title', 'version'],
          properties: {
            noteId: { type: 'string', minLength: 1 },
            title: { type: 'string', minLength: 1 },
            version: { type: 'integer', minimum: 1 },
          },
        },
      },
      {
        id: 'note.updated',
        title: 'Note updated',
        objectTypes: ['note'],
        payloadSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['noteId', 'version', 'fields'],
          properties: {
            noteId: { type: 'string', minLength: 1 },
            version: { type: 'integer', minimum: 1 },
            fields: { type: 'array', items: { type: 'string' } },
          },
        },
      },
      {
        id: 'note.deleted',
        title: 'Note deleted',
        objectTypes: ['note'],
        payloadSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['noteId', 'previousVersion'],
          properties: {
            noteId: { type: 'string', minLength: 1 },
            previousVersion: { type: 'integer', minimum: 1 },
          },
        },
      },
    ],
    capabilities: [
      {
        id: 'notes.get_stats',
        kind: 'query',
        title: 'Get notes statistics',
        description: 'Return the current note count and the most recently changed note reference.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {},
        },
        outputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['total', 'recentRef'],
          properties: {
            total: { type: 'integer', minimum: 0 },
            recentRef: { type: ['string', 'null'] },
          },
        },
        permissions: [READ_PERMISSION],
        risk: 'read',
        approval: 'never',
        idempotency: 'not-applicable',
      },
      {
        id: 'notes.create_note',
        kind: 'command',
        title: 'Create note',
        description: 'Create a versioned note in the notes domain.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['title'],
          properties: {
            title: { type: 'string', minLength: 1, maxLength: 200 },
            body: { type: 'string', maxLength: 100000 },
          },
        },
        outputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['noteRef', 'title', 'version'],
          properties: {
            noteRef: { type: 'string', minLength: 1 },
            title: { type: 'string', minLength: 1 },
            version: { type: 'integer', minimum: 1 },
          },
        },
        permissions: [WRITE_PERMISSION],
        risk: 'low',
        approval: 'never',
        idempotency: 'required',
        effects: ['note'],
        emits: ['note.created'],
        timeoutMs: 5000,
      },
      {
        id: 'notes.update_note',
        kind: 'command',
        title: 'Update note',
        description: 'Update the title or body of an existing note using its current ObjectRef.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['ref'],
          anyOf: [{ required: ['title'] }, { required: ['body'] }],
          properties: {
            ref: { type: 'string', minLength: 1 },
            title: { type: 'string', minLength: 1, maxLength: 200 },
            body: { type: 'string', maxLength: 100000 },
          },
        },
        outputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['noteRef', 'title', 'version'],
          properties: {
            noteRef: { type: 'string', minLength: 1 },
            title: { type: 'string', minLength: 1 },
            version: { type: 'integer', minimum: 1 },
          },
        },
        permissions: [WRITE_PERMISSION],
        risk: 'low',
        approval: 'never',
        idempotency: 'required',
        preconditions: ['The ObjectRef version must match the current note version.'],
        effects: ['note'],
        emits: ['note.updated'],
        timeoutMs: 5000,
        compensation: 'notes.update_note',
      },
      {
        id: 'notes.delete_note',
        kind: 'command',
        title: 'Delete note',
        description: 'Delete a note after checking its current ObjectRef version.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['ref'],
          properties: {
            ref: { type: 'string', minLength: 1 },
          },
        },
        outputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['deleted', 'previousRef'],
          properties: {
            deleted: { const: true },
            previousRef: { type: 'string', minLength: 1 },
          },
        },
        permissions: [WRITE_PERMISSION],
        risk: 'high',
        approval: 'always',
        idempotency: 'required',
        preconditions: ['The ObjectRef version must match the current note version.'],
        effects: ['note'],
        emits: ['note.deleted'],
        timeoutMs: 5000,
      },
    ],
  }
}

export function createNotesPart({ initialNotes = [], now = () => Date.now() } = {}) {
  const manifest = buildManifest()
  const capabilityById = new Map(manifest.capabilities.map((capability) => [capability.id, capability]))
  const notes = new Map()
  let nextId = 1
  let storeVersion = 0
  let eventSeq = 0

  function nowIso() {
    return new Date(now()).toISOString()
  }

  function noteItem(note, observedAt) {
    return makeItem(note, observedAt)
  }

  function recentNote() {
    return [...notes.values()].sort((left, right) => (
      right.updatedMs - left.updatedMs || right.id.localeCompare(left.id)
    ))[0]
  }

  function createdNote({ title, body = '' }, at) {
    const timestamp = new Date(at).toISOString()
    const id = `note_${String(nextId).padStart(3, '0')}`
    nextId += 1
    storeVersion += 1
    return {
      id,
      title,
      body,
      version: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
      updatedMs: at,
    }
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
    if (parsed.partId !== PART_ID || parsed.objectType !== 'note') {
      throw new SlimeError('not_found', `ObjectRef "${ref}" is not a notes note`)
    }
    const note = notes.get(parsed.objectId)
    if (!note) throw new SlimeError('not_found', `Note "${parsed.objectId}" does not exist`, { ref })
    if (String(note.version) !== parsed.version) {
      throw new SlimeError('conflict', `Note "${parsed.objectId}" has a newer version`, {
        ref,
        currentRef: makeRef(note),
      })
    }
    return note
  }

  for (const initial of initialNotes) {
    if (!isObject(initial) || typeof initial.title !== 'string' || initial.title.length === 0) {
      throw new SlimeError('validation_failed', 'initialNotes entries require a non-empty title')
    }
    const at = now()
    const note = createdNote({ title: initial.title, body: initial.body ?? '' }, at)
    notes.set(note.id, note)
  }

  const context = {
    async focus(sessionId, actionContext) {
      requireGrants(actionContext, [READ_PERMISSION])
      const note = recentNote()
      if (!note) return { items: [] }
      return { items: [noteItem(note, nowIso())] }
    },

    async query(scope = {}, options = {}, actionContext) {
      requireGrants(actionContext, [READ_PERMISSION])
      if (!isObject(scope)) throw new SlimeError('validation_failed', 'Notes scope must be an object')
      const limit = options.limit
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new SlimeError('validation_failed', 'Notes query limit is invalid')
      }
      const hasCursor = options.cursor !== null && options.cursor !== undefined
      const offset = hasCursor ? Number.parseInt(options.cursor, 10) : 0
      if (
        !Number.isSafeInteger(offset)
        || offset < 0
        || (hasCursor && String(offset) !== String(options.cursor))
      ) {
        throw new SlimeError('validation_failed', 'Notes query cursor is invalid')
      }
      const needle = scope.text === undefined ? null : String(scope.text).toLowerCase()
      if (scope.text !== undefined && typeof scope.text !== 'string') {
        throw new SlimeError('validation_failed', 'Notes scope.text must be a string')
      }
      const ordered = [...notes.values()]
        .filter((note) => needle === null || note.title.toLowerCase().includes(needle) || note.body.toLowerCase().includes(needle))
        .sort((left, right) => right.updatedMs - left.updatedMs || right.id.localeCompare(left.id))
      const slice = ordered.slice(offset, offset + limit)
      const observedAt = nowIso()
      const nextCursor = offset + slice.length < ordered.length ? String(offset + slice.length) : null
      return {
        items: slice.map((note) => noteItem(note, observedAt)),
        nextCursor,
        asOf: observedAt,
        truncated: nextCursor !== null,
      }
    },

    async snapshot(refs, actionContext) {
      requireGrants(actionContext, [READ_PERMISSION])
      if (!Array.isArray(refs)) throw new SlimeError('validation_failed', 'Notes snapshot refs must be an array')
      const observedAt = nowIso()
      const items = refs.map((ref) => {
        const note = resolveCurrentRef(ref)
        return noteItem(note, observedAt)
      })
      return { items }
    },

    async search(text, options = {}, actionContext) {
      requireGrants(actionContext, [READ_PERMISSION])
      if (typeof text !== 'string' || text.length === 0) {
        throw new SlimeError('validation_failed', 'Notes search text must be a non-empty string')
      }
      if (Array.isArray(options.objectTypes) && !options.objectTypes.includes('note')) {
        return { hits: [] }
      }
      const limit = options.limit
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new SlimeError('validation_failed', 'Notes search limit is invalid')
      }
      const needle = text.toLowerCase()
      const hits = [...notes.values()]
        .map((note) => {
          const inTitle = note.title.toLowerCase().includes(needle)
          const inBody = note.body.toLowerCase().includes(needle)
          if (!inTitle && !inBody) return null
          const source = inTitle ? note.title : note.body
          const at = source.toLowerCase().indexOf(needle)
          const snippet = source.slice(Math.max(0, at - 24), Math.min(source.length, at + needle.length + 48))
          return {
            ref: makeRef(note),
            objectType: 'note',
            score: (inTitle ? 2 : 0) + (inBody ? 1 : 0),
            snippet,
            updatedMs: note.updatedMs,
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
    if (!capability) throw new SlimeError('not_found', `Notes capability "${capabilityId}" does not exist`)
    requireGrants(actionContext, capability.permissions)
    requireApproval(actionContext, capability)

    if (capabilityId === 'notes.get_stats') {
      const recent = recentNote()
      return {
        result: {
          total: notes.size,
          recentRef: recent ? makeRef(recent) : null,
        },
        objectRefs: [],
        events: [],
        version: storeVersion,
        warnings: [],
      }
    }

    if (capabilityId === 'notes.create_note') {
      const at = now()
      const note = createdNote({ title: input.title, body: input.body ?? '' }, at)
      notes.set(note.id, note)
      const ref = makeRef(note)
      return {
        result: {
          noteRef: ref,
          title: note.title,
          version: note.version,
        },
        objectRefs: [ref],
        events: [emit('note.created', [ref], {
          noteId: note.id,
          title: note.title,
          version: note.version,
        }, at)],
        version: storeVersion,
        warnings: [],
      }
    }

    if (capabilityId === 'notes.update_note') {
      if (input.title === undefined && input.body === undefined) {
        throw new SlimeError('validation_failed', 'notes.update_note requires a title or body')
      }
      const note = resolveCurrentRef(input.ref)
      const at = now()
      const fields = []
      if (input.title !== undefined) {
        note.title = input.title
        fields.push('title')
      }
      if (input.body !== undefined) {
        note.body = input.body
        fields.push('body')
      }
      note.version += 1
      note.updatedAt = new Date(at).toISOString()
      note.updatedMs = at
      storeVersion += 1
      const ref = makeRef(note)
      return {
        result: {
          noteRef: ref,
          title: note.title,
          version: note.version,
        },
        objectRefs: [ref],
        events: [emit('note.updated', [ref], {
          noteId: note.id,
          version: note.version,
          fields,
        }, at)],
        version: storeVersion,
        warnings: [],
      }
    }

    if (capabilityId === 'notes.delete_note') {
      const note = resolveCurrentRef(input.ref)
      const at = now()
      const previousRef = makeRef(note)
      notes.delete(note.id)
      storeVersion += 1
      return {
        result: {
          deleted: true,
          previousRef,
        },
        objectRefs: [previousRef],
        events: [emit('note.deleted', [previousRef], {
          noteId: note.id,
          previousVersion: note.version,
        }, at)],
        version: storeVersion,
        warnings: [],
      }
    }

    throw new SlimeError('not_found', `Notes capability "${capabilityId}" is not implemented`)
  }

  return {
    manifest,
    context,
    invoke,
  }
}
