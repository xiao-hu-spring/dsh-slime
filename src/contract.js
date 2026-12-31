import { SlimeError } from './errors.js'

export const PROTOCOL_VERSION = '0.1'

const PART_ID = /^[a-z][a-z0-9-]{1,63}$/
const CAPABILITY_ID = /^[a-z][a-z0-9_.-]*$/
const OBJECT_TYPE_ID = /^[a-z][a-z0-9_-]*$/
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/
const OBJECT_REF = /^([a-z][a-z0-9-]{1,63})\/([a-z][a-z0-9_-]*)\/([^@/]+)@([^@/]+)$/

const TRUST_LEVELS = new Set(['native', 'local', 'official-api', 'mcp-adapter', 'legacy-wrapper'])
const COVERAGE_LEVELS = new Set(['complete', 'partial', 'read-only'])
const CAPABILITY_KINDS = new Set(['query', 'command'])
const RISKS = new Set(['none', 'read', 'low', 'medium', 'high'])
const APPROVALS = new Set(['never', 'conditional', 'always'])
const IDEMPOTENCIES = new Set(['not-applicable', 'supported', 'required'])

function fail(message, details = undefined) {
  throw new SlimeError('validation_failed', message, details)
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertString(value, label, pattern = undefined) {
  if (typeof value !== 'string' || value.length === 0) fail(`${label} must be a non-empty string`)
  if (pattern && !pattern.test(value)) fail(`${label} has an invalid format`)
}

function assertUniqueIds(items, label) {
  const seen = new Set()
  for (const item of items) {
    if (seen.has(item.id)) fail(`${label} contains duplicate id "${item.id}"`)
    seen.add(item.id)
  }
}

export function capabilityRequiresApproval(capability) {
  if (!isObject(capability) || capability.kind !== 'command') return false
  return capability.approval === 'always'
    || (capability.approval === 'conditional' && (capability.risk === 'medium' || capability.risk === 'high'))
}

export function validateManifest(manifest) {
  if (!isObject(manifest)) fail('Part manifest must be an object')
  if (manifest.protocolVersion !== PROTOCOL_VERSION) {
    fail(`Unsupported Part Contract protocol version: ${manifest.protocolVersion}`)
  }
  assertString(manifest.partId, 'partId', PART_ID)
  assertString(manifest.name, 'name')
  assertString(manifest.version, 'version', VERSION)
  if (manifest.description !== undefined && typeof manifest.description !== 'string') {
    fail('description must be a string')
  }
  if (!TRUST_LEVELS.has(manifest.trustLevel)) fail('trustLevel is invalid')
  if (!COVERAGE_LEVELS.has(manifest.coverage)) fail('coverage is invalid')

  if (!Array.isArray(manifest.permissions) || manifest.permissions.length === 0) {
    fail('permissions must be a non-empty array')
  }
  for (const permission of manifest.permissions) {
    if (typeof permission !== 'string' || !/^[a-z][a-z0-9_.:-]*$/.test(permission)) {
      fail(`Invalid permission: ${permission}`)
    }
  }
  if (new Set(manifest.permissions).size !== manifest.permissions.length) {
    fail('permissions contains duplicate values')
  }

  if (!Array.isArray(manifest.objectTypes) || manifest.objectTypes.length === 0) {
    fail('objectTypes must be a non-empty array')
  }
  for (const objectType of manifest.objectTypes) {
    if (!isObject(objectType)) fail('objectType must be an object')
    assertString(objectType.id, 'objectType.id', OBJECT_TYPE_ID)
    assertString(objectType.title, 'objectType.title')
    if (objectType.schema !== undefined && !isObject(objectType.schema)) {
      fail('objectType.schema must be an object')
    }
  }
  assertUniqueIds(manifest.objectTypes, 'objectTypes')
  const objectTypeIds = new Set(manifest.objectTypes.map((objectType) => objectType.id))

  const events = manifest.events ?? []
  if (!Array.isArray(events)) fail('events must be an array')
  const eventIds = new Set()
  for (const event of events) {
    if (!isObject(event)) fail('event definition must be an object')
    assertString(event.id, 'event.id', CAPABILITY_ID)
    assertString(event.title, 'event.title')
    if (!Array.isArray(event.objectTypes) || event.objectTypes.length === 0) {
      fail(`event "${event.id}" must declare objectTypes`)
    }
    for (const objectType of event.objectTypes) {
      assertString(objectType, `event "${event.id}" objectTypes entry`, OBJECT_TYPE_ID)
      if (!objectTypeIds.has(objectType)) {
        fail(`event "${event.id}" references undeclared object type "${objectType}"`)
      }
    }
    if (!isObject(event.payloadSchema)) fail(`event "${event.id}" payloadSchema must be an object`)
    if (eventIds.has(event.id)) fail(`Duplicate event id "${event.id}"`)
    eventIds.add(event.id)
  }

  if (!Array.isArray(manifest.capabilities) || manifest.capabilities.length === 0) {
    fail('capabilities must be a non-empty array')
  }
  const capabilityIds = new Set()
  for (const capability of manifest.capabilities) {
    if (!isObject(capability)) fail('capability must be an object')
    assertString(capability.id, 'capability.id', CAPABILITY_ID)
    assertString(capability.title, 'capability.title')
    if (capabilityIds.has(capability.id)) fail(`Duplicate capability id "${capability.id}"`)
    capabilityIds.add(capability.id)
    if (!CAPABILITY_KINDS.has(capability.kind)) fail(`capability "${capability.id}" kind is invalid`)
    if (!RISKS.has(capability.risk)) fail(`capability "${capability.id}" risk is invalid`)
    if (!APPROVALS.has(capability.approval)) fail(`capability "${capability.id}" approval is invalid`)
    if (!IDEMPOTENCIES.has(capability.idempotency)) fail(`capability "${capability.id}" idempotency is invalid`)
    if (!isObject(capability.inputSchema)) fail(`capability "${capability.id}" inputSchema must be an object`)
    if (!isObject(capability.outputSchema)) fail(`capability "${capability.id}" outputSchema must be an object`)
    if (!Array.isArray(capability.permissions) || capability.permissions.length === 0) {
      fail(`capability "${capability.id}" must declare permissions`)
    }
    if (new Set(capability.permissions).size !== capability.permissions.length) {
      fail(`capability "${capability.id}" permissions contains duplicate values`)
    }
    for (const permission of capability.permissions) {
      if (!manifest.permissions.includes(permission)) {
        fail(`capability "${capability.id}" uses undeclared permission "${permission}"`)
      }
    }

    if (capability.kind === 'query') {
      if (capability.risk !== 'none' && capability.risk !== 'read') {
        fail(`query capability "${capability.id}" must use risk none or read`)
      }
      if (capability.approval !== 'never') fail(`query capability "${capability.id}" cannot require approval`)
      if (capability.idempotency !== 'not-applicable') {
        fail(`query capability "${capability.id}" must use idempotency not-applicable`)
      }
      if (capability.emits !== undefined) {
        if (!Array.isArray(capability.emits) || capability.emits.length > 0) {
          fail(`query capability "${capability.id}" cannot emit events`)
        }
      }
    } else {
      if (manifest.coverage === 'read-only') {
        fail(`command capability "${capability.id}" is not allowed for read-only coverage`)
      }
      if (capability.risk === 'read' || capability.risk === 'none') {
        fail(`command capability "${capability.id}" must declare a write risk`)
      }
      if (capability.risk === 'high' && !capabilityRequiresApproval(capability)) {
        fail(`High-risk command capability "${capability.id}" must require approval`)
      }
      if (!Array.isArray(capability.emits) || capability.emits.length === 0) {
        fail(`command capability "${capability.id}" must declare emitted events`)
      }
      for (const eventId of capability.emits) {
        if (!eventIds.has(eventId)) {
          fail(`command capability "${capability.id}" emits undeclared event "${eventId}"`)
        }
      }
    }
  }

  if (manifest.ui !== undefined) {
    if (!isObject(manifest.ui)) fail('ui must be an object')
    assertString(manifest.ui.slot, 'ui.slot')
    assertString(manifest.ui.entry, 'ui.entry')
  }
  if (manifest.extensions !== undefined && !isObject(manifest.extensions)) {
    fail('extensions must be an object')
  }
  return manifest
}

export function formatObjectRef(partId, objectType, objectId, version) {
  return `${partId}/${objectType}/${objectId}@${version}`
}

export function parseObjectRef(ref) {
  if (typeof ref !== 'string') fail('ObjectRef must be a string')
  const match = OBJECT_REF.exec(ref)
  if (!match) fail(`Invalid ObjectRef: ${ref}`)
  return {
    partId: match[1],
    objectType: match[2],
    objectId: match[3],
    version: match[4],
    raw: ref,
  }
}

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
}
