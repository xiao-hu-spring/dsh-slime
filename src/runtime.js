import { randomUUID } from 'node:crypto'
import { SlimeError } from './errors.js'
import {
  capabilityRequiresApproval,
  parseObjectRef,
  stableStringify,
  validateManifest,
} from './contract.js'
import { assertSchema, schemaErrors } from './schema.js'
import { RunJournal } from './run-journal.js'

const MAX_EVENT_LOG = 5000
const TRUST_VALUES = new Set(['trusted', 'untrusted', 'mixed'])

function clone(value) {
  return value === undefined ? undefined : structuredClone(value)
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeActionContext(context = {}) {
  if (!isObject(context)) {
    throw new SlimeError('validation_failed', 'Action context must be an object')
  }
  const grants = Array.isArray(context.grants)
    ? [...new Set(context.grants.filter((item) => typeof item === 'string' && item.length > 0))]
    : []
  const approvalRefs = Array.isArray(context.approvalRefs)
    ? context.approvalRefs.filter((item) => typeof item === 'string' && item.length > 0)
    : []
  return {
    requestId: typeof context.requestId === 'string' && context.requestId
      ? context.requestId
      : randomUUID(),
    runId: typeof context.runId === 'string' && context.runId ? context.runId : null,
    sessionId: typeof context.sessionId === 'string' && context.sessionId ? context.sessionId : null,
    actor: typeof context.actor === 'string' && context.actor ? context.actor : 'local-owner',
    idempotencyKey: typeof context.idempotencyKey === 'string' && context.idempotencyKey
      ? context.idempotencyKey
      : undefined,
    grants,
    approvalRefs,
    deadlineAt: typeof context.deadlineAt === 'string' ? context.deadlineAt : null,
    locale: typeof context.locale === 'string' && context.locale ? context.locale : 'zh-CN',
  }
}

function normalizeLimit(value, fallback = 50, max = 200) {
  if (value === undefined || value === null) return fallback
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new SlimeError('validation_failed', `limit must be an integer between 1 and ${max}`)
  }
  return value
}

function requireString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new SlimeError('validation_failed', `${label} must be a non-empty string`)
  }
  return value
}

export class SlimeRuntime {
  constructor({
    eventLogLimit = MAX_EVENT_LOG,
    policy = null,
    eventStore = null,
    runJournal = null,
    now = undefined,
  } = {}) {
    if (!Number.isInteger(eventLogLimit) || eventLogLimit < 0) {
      throw new SlimeError('validation_failed', 'eventLogLimit must be a non-negative integer')
    }
    if (policy !== null && typeof policy !== 'function') {
      throw new SlimeError('validation_failed', 'policy must be a function or null')
    }
    if (
      eventStore !== null
      && (
        !isObject(eventStore)
        || typeof eventStore.append !== 'function'
      )
    ) {
      throw new SlimeError('validation_failed', 'eventStore must provide an append method')
    }
    const runJournalMethods = [
      'createRun',
      'getRun',
      'listRuns',
      'updatePlan',
      'startStep',
      'completeStep',
      'failStep',
      'recordCompensation',
      'completeRun',
      'failRun',
      'pauseRun',
      'resumeRun',
      'cancelRun',
      'snapshot',
      'onChange',
    ]
    if (
      runJournal !== null
      && (
        !isObject(runJournal)
        || runJournalMethods.some((method) => typeof runJournal[method] !== 'function')
      )
    ) {
      throw new SlimeError('validation_failed', 'runJournal must provide the RunJournal API')
    }
    if (now !== undefined && typeof now !== 'function') {
      throw new SlimeError('validation_failed', 'now must be a function when provided')
    }
    this.eventLogLimit = Math.min(eventLogLimit, MAX_EVENT_LOG)
    this.policy = policy
    this.eventStore = eventStore
    this.runJournal = runJournal ?? new RunJournal(now === undefined ? {} : { now })
    this.parts = new Map()
    this.capabilities = new Map()
    this.commandCache = new Map()
    this.eventLog = []
    this.listeners = new Set()
  }

  register(part) {
    if (!isObject(part)) throw new SlimeError('validation_failed', 'Part must be an object')
    validateManifest(part.manifest)
    if (!isObject(part.context)) throw new SlimeError('validation_failed', 'Part context API must be provided')
    for (const method of ['focus', 'query', 'snapshot', 'search']) {
      if (typeof part.context[method] !== 'function') {
        throw new SlimeError('validation_failed', `Part context.${method} must be a function`)
      }
    }
    if (typeof part.invoke !== 'function') {
      throw new SlimeError('validation_failed', 'Part invoke API must be provided')
    }

    const { manifest } = part
    if (this.parts.has(manifest.partId)) {
      throw new SlimeError('conflict', `Part "${manifest.partId}" is already registered`)
    }

    const readPermissions = [
      ...new Set(
        manifest.capabilities
          .filter((capability) => capability.kind === 'query')
          .flatMap((capability) => capability.permissions),
      ),
    ]
    const record = {
      partId: manifest.partId,
      manifest,
      part,
      readPermissions,
      lastSeq: 0,
      disposed: false,
    }
    this.parts.set(manifest.partId, record)
    for (const capability of manifest.capabilities) {
      const entries = this.capabilities.get(capability.id) ?? []
      entries.push({ record, capability })
      this.capabilities.set(capability.id, entries)
    }

    return () => {
      if (record.disposed) return
      record.disposed = true
      this.parts.delete(manifest.partId)
      for (const capability of manifest.capabilities) {
        const entries = this.capabilities.get(capability.id)
        if (!entries) continue
        const remaining = entries.filter((entry) => entry.record !== record)
        if (remaining.length === 0) this.capabilities.delete(capability.id)
        else this.capabilities.set(capability.id, remaining)
      }
      for (const key of this.commandCache.keys()) {
        if (key.startsWith(`${manifest.partId}:`)) this.commandCache.delete(key)
      }
    }
  }

  listParts() {
    return [...this.parts.values()].map((record) => ({
      partId: record.manifest.partId,
      name: record.manifest.name,
      version: record.manifest.version,
      description: record.manifest.description ?? '',
      trustLevel: record.manifest.trustLevel,
      coverage: record.manifest.coverage,
      objectTypes: [...record.manifest.objectTypes],
      permissions: [...record.manifest.permissions],
    }))
  }

  listCapabilities(partId = undefined) {
    if (partId !== undefined) this._resolvePart(partId)
    const entries = []
    for (const record of this.parts.values()) {
      if (partId !== undefined && record.partId !== partId) continue
      for (const capability of record.manifest.capabilities) {
        entries.push({
          partId: record.partId,
          ...clone(capability),
        })
      }
    }
    return entries
  }

  readGrants(partId = undefined) {
    const records = partId === undefined
      ? [...this.parts.values()]
      : [this._resolvePart(partId)]
    return [...new Set(records.flatMap((record) => record.readPermissions))]
  }

  permissionGrants(partId) {
    return [...this._resolvePart(requireString(partId, 'partId')).manifest.permissions]
  }

  getCapability(capabilityId, { partId = undefined } = {}) {
    requireString(capabilityId, 'capabilityId')
    if (partId !== undefined) requireString(partId, 'partId')
    const { record, capability } = this._resolveCapability(capabilityId, partId)
    return {
      ...clone(capability),
      partId: record.partId,
    }
  }

  async focus(sessionId, options = {}) {
    const partId = requireString(options.partId, 'partId')
    const record = this._resolvePart(partId)
    const actionContext = normalizeActionContext(options)
    this._requireRead(record, actionContext)
    const result = await this._call(() => record.part.context.focus(sessionId, actionContext), record)
    const items = this._contextItemsFrom(record, result, 'focus')
    return { items }
  }

  async query(partId, scope = {}, options = {}) {
    requireString(partId, 'partId')
    if (!isObject(scope)) throw new SlimeError('validation_failed', 'scope must be an object')
    const record = this._resolvePart(partId)
    const actionContext = normalizeActionContext(options)
    this._requireRead(record, actionContext)
    const limit = normalizeLimit(options.limit)
    const page = await this._call(
      () => record.part.context.query(scope, { cursor: options.cursor ?? null, limit }, actionContext),
      record,
    )
    if (!isObject(page)) {
      throw new SlimeError('internal_error', `Part "${partId}" returned an invalid query page`)
    }
    this._validateContextItems(record, page.items, 'query')
    if (page.nextCursor !== undefined && page.nextCursor !== null && typeof page.nextCursor !== 'string') {
      throw new SlimeError('internal_error', `Part "${partId}" returned an invalid cursor`)
    }
    if (page.truncated !== undefined && typeof page.truncated !== 'boolean') {
      throw new SlimeError('internal_error', `Part "${partId}" returned an invalid truncated flag`)
    }
    return clone(page)
  }

  async snapshot(partId, refs, options = {}) {
    requireString(partId, 'partId')
    if (!Array.isArray(refs)) throw new SlimeError('validation_failed', 'refs must be an array')
    for (const ref of refs) {
      const parsed = parseObjectRef(ref)
      if (parsed.partId !== partId) {
        throw new SlimeError('validation_failed', `ObjectRef "${ref}" does not belong to part "${partId}"`)
      }
    }
    const record = this._resolvePart(partId)
    const actionContext = normalizeActionContext(options)
    this._requireRead(record, actionContext)
    const result = await this._call(
      () => record.part.context.snapshot([...refs], actionContext),
      record,
    )
    const items = this._contextItemsFrom(record, result, 'snapshot')
    return { items }
  }

  async search(partId, text, options = {}) {
    requireString(partId, 'partId')
    requireString(text, 'text')
    const record = this._resolvePart(partId)
    const actionContext = normalizeActionContext(options)
    this._requireRead(record, actionContext)
    const limit = normalizeLimit(options.limit)
    const result = await this._call(
      () => record.part.context.search(text, {
        objectTypes: options.objectTypes,
        limit,
      }, actionContext),
      record,
    )
    if (!isObject(result) || !Array.isArray(result.hits)) {
      throw new SlimeError('internal_error', `Part "${partId}" returned an invalid search result`)
    }
    for (const hit of result.hits) {
      if (!isObject(hit)) throw new SlimeError('internal_error', `Part "${partId}" returned an invalid hit`)
      const parsed = parseObjectRef(hit.ref)
      if (parsed.partId !== partId) {
        throw new SlimeError('internal_error', `Part "${partId}" returned a foreign hit ref`)
      }
      if (typeof hit.snippet !== 'string') {
        throw new SlimeError('internal_error', `Part "${partId}" returned a hit without a snippet`)
      }
    }
    return clone(result)
  }

  async context(options = {}) {
    if (!isObject(options)) throw new SlimeError('validation_failed', 'context options must be an object')
    const limit = normalizeLimit(options.limit)
    const requestedPartIds = options.partIds === undefined
      ? [...this.parts.keys()]
      : [...new Set(options.partIds)]
    const records = requestedPartIds.map((partId) => this._resolvePart(partId))
    const actionContext = normalizeActionContext({
      grants: options.grants,
      actor: options.actor,
      sessionId: options.sessionId,
    })
    const scope = options.scope ?? {}
    if (!isObject(scope)) throw new SlimeError('validation_failed', 'scope must be an object')

    const collected = []
    const seenRefs = new Set()
    for (const record of records) {
      this._requireRead(record, actionContext)
      const focusResult = await this._call(
        () => record.part.context.focus(actionContext.sessionId, actionContext),
        record,
      )
      const focusItems = this._contextItemsFrom(record, focusResult, 'focus')
      for (const item of focusItems) {
        if (!seenRefs.has(item.ref)) {
          seenRefs.add(item.ref)
          collected.push(item)
        }
      }

      const page = await this._call(
        () => record.part.context.query(scope, { cursor: options.cursor ?? null, limit }, actionContext),
        record,
      )
      if (!isObject(page) || !Array.isArray(page.items)) {
        throw new SlimeError('internal_error', `Part "${record.partId}" returned an invalid query page`)
      }
      this._validateContextItems(record, page.items, 'query')
      for (const item of page.items) {
        if (!seenRefs.has(item.ref)) {
          seenRefs.add(item.ref)
          collected.push(item)
        }
      }
    }

    const truncated = collected.length > limit
    return {
      items: clone(collected.slice(0, limit)),
      asOf: new Date().toISOString(),
      truncated,
    }
  }

  async invoke(capabilityId, input = {}, context = {}, options = {}) {
    requireString(capabilityId, 'capabilityId')
    if (!isObject(context)) throw new SlimeError('validation_failed', 'Action context must be an object')
    const entry = this._resolveCapability(capabilityId, options.partId)
    const { record, capability } = entry
    const value = input === undefined ? {} : input
    assertSchema(capability.inputSchema, value, {
      path: `$.${capability.id}`,
      message: `Invalid input for capability "${capability.id}"`,
    })
    const actionContext = normalizeActionContext(context)
    await this._authorizeAction(entry, actionContext, value)

    let cacheKey = null
    let inputFingerprint = null
    if (capability.kind === 'command' && capability.idempotency !== 'not-applicable') {
      if (capability.idempotency === 'required' && !actionContext.idempotencyKey) {
        throw new SlimeError('validation_failed', `Capability "${capability.id}" requires an idempotencyKey`)
      }
      if (actionContext.idempotencyKey) {
        cacheKey = `${record.partId}:${capability.id}:${actionContext.idempotencyKey}`
        inputFingerprint = stableStringify(value)
        const cached = this.commandCache.get(cacheKey)
        if (cached) {
          if (cached.inputFingerprint !== inputFingerprint) {
            throw new SlimeError('conflict', 'Idempotency key was already used with different input')
          }
          return clone(cached.response)
        }
      }
    }

    const raw = await this._call(
      () => record.part.invoke(capability.id, value, actionContext),
      record,
    )
    if (!isObject(raw) || !Object.prototype.hasOwnProperty.call(raw, 'result')) {
      throw new SlimeError('internal_error', `Part "${record.partId}" returned an invalid action result`)
    }
    assertSchema(capability.outputSchema, raw.result, {
      path: `$.${capability.id}.result`,
      message: `Invalid output for capability "${capability.id}"`,
    })

    const objectRefs = raw.objectRefs ?? []
    if (!Array.isArray(objectRefs)) {
      throw new SlimeError('internal_error', `Part "${record.partId}" returned invalid objectRefs`)
    }
    for (const ref of objectRefs) {
      const parsed = parseObjectRef(ref)
      if (parsed.partId !== record.partId) {
        throw new SlimeError('internal_error', `Part "${record.partId}" returned a foreign objectRef`)
      }
    }

    let events = []
    if (capability.kind === 'query') {
      if (Array.isArray(raw.events) && raw.events.length > 0) {
        throw new SlimeError('internal_error', `Query "${capability.id}" unexpectedly emitted events`)
      }
    } else {
      events = raw.events
      if (!Array.isArray(events) || events.length === 0) {
        throw new SlimeError('internal_error', `Command "${capability.id}" did not emit a committed event`)
      }
      let previousSeq = record.lastSeq
      const seenEventIds = new Set()
      for (const event of events) {
        this._validateEvent(record, capability, event)
        if (seenEventIds.has(event.eventId)) {
          throw new SlimeError('internal_error', `Command "${capability.id}" emitted a duplicate eventId`)
        }
        if (event.seq <= previousSeq) {
          throw new SlimeError('internal_error', `Command "${capability.id}" emitted a non-increasing seq`)
        }
        seenEventIds.add(event.eventId)
        previousSeq = event.seq
      }
    }

    if (capability.kind === 'command' && (raw.version === undefined || raw.version === null)) {
      throw new SlimeError('internal_error', `Command "${capability.id}" did not return a state version`)
    }
    if (raw.warnings !== undefined && !Array.isArray(raw.warnings)) {
      throw new SlimeError('internal_error', `Part "${record.partId}" returned invalid warnings`)
    }

    const response = {
      ok: true,
      partId: record.partId,
      capabilityId: capability.id,
      result: clone(raw.result),
      objectRefs: [...objectRefs],
      events: clone(events),
      version: raw.version ?? null,
      warnings: [...(raw.warnings ?? [])],
      compensation: raw.compensation ?? capability.compensation ?? null,
    }

    if (capability.kind === 'command') {
      record.lastSeq = events[events.length - 1].seq
      if (cacheKey) {
        this.commandCache.set(cacheKey, {
          inputFingerprint,
          response: clone(response),
        })
      }
      const persistenceWarnings = this._publishEvents(events)
      if (persistenceWarnings.length > 0) {
        response.warnings.push(...persistenceWarnings)
        if (cacheKey) {
          const cached = this.commandCache.get(cacheKey)
          if (cached) cached.response.warnings.push(...clone(persistenceWarnings))
        }
      }
    }
    return clone(response)
  }

  onEvent(listener) {
    if (typeof listener !== 'function') {
      throw new SlimeError('validation_failed', 'Event listener must be a function')
    }
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  events({ partId = undefined, afterSeq = 0, limit = 200 } = {}) {
    if (partId !== undefined) requireString(partId, 'partId')
    if (!Number.isInteger(afterSeq) || afterSeq < 0) {
      throw new SlimeError('validation_failed', 'afterSeq must be a non-negative integer')
    }
    const boundedLimit = normalizeLimit(limit, 200, 1000)
    const records = this.eventLog.filter((event) => (
      (partId === undefined || event.partId === partId) && event.seq > afterSeq
    ))
    return {
      events: clone(records.slice(-boundedLimit)),
      latestSeq: this.eventLog.length === 0 ? 0 : Math.max(...this.eventLog.map((event) => event.seq)),
    }
  }

  createRun(options) {
    return this.runJournal.createRun(options)
  }

  getRun(runId) {
    return this.runJournal.getRun(runId)
  }

  listRuns(options) {
    return this.runJournal.listRuns(options)
  }

  updateRunPlan(runId, plan) {
    return this.runJournal.updatePlan(runId, plan)
  }

  startRunStep(runId, stepId, options) {
    return this.runJournal.startStep(runId, stepId, options)
  }

  completeRunStep(runId, stepId, result) {
    return this.runJournal.completeStep(runId, stepId, result)
  }

  failRunStep(runId, stepId, error, options) {
    return this.runJournal.failStep(runId, stepId, error, options)
  }

  recordRunCompensation(runId, stepId, compensation) {
    return this.runJournal.recordCompensation(runId, stepId, compensation)
  }

  completeRun(runId) {
    return this.runJournal.completeRun(runId)
  }

  failRun(runId, error) {
    return this.runJournal.failRun(runId, error)
  }

  pauseRun(runId) {
    return this.runJournal.pauseRun(runId)
  }

  resumeRun(runId) {
    return this.runJournal.resumeRun(runId)
  }

  cancelRun(runId, reason) {
    return this.runJournal.cancelRun(runId, reason)
  }

  runSnapshot(options) {
    return this.runJournal.snapshot(options)
  }

  onRunChange(listener) {
    return this.runJournal.onChange(listener)
  }

  uiSnapshot({ limit = 20, status = undefined } = {}) {
    const runSnapshot = this.runJournal.snapshot({ limit, status })
    const capabilities = this.listCapabilities()
    const capabilityCounts = new Map()
    for (const capability of capabilities) {
      capabilityCounts.set(
        capability.partId,
        (capabilityCounts.get(capability.partId) ?? 0) + 1,
      )
    }
    const parts = [...this.parts.values()].map((record) => ({
      partId: record.partId,
      name: record.manifest.name,
      version: record.manifest.version,
      trustLevel: record.manifest.trustLevel,
      coverage: record.manifest.coverage,
      capabilityCount: capabilityCounts.get(record.partId) ?? 0,
    }))
    const latestSeq = this.eventLog.length === 0
      ? 0
      : Math.max(...this.eventLog.map((event) => event.seq))
    return {
      generatedAt: runSnapshot.generatedAt,
      runs: runSnapshot.runs,
      runTotal: runSnapshot.total,
      runCounts: runSnapshot.counts,
      parts,
      capabilities: {
        total: capabilities.length,
        query: capabilities.filter((capability) => capability.kind === 'query').length,
        command: capabilities.filter((capability) => capability.kind === 'command').length,
      },
      events: {
        latestSeq,
        count: this.eventLog.length,
      },
    }
  }

  _resolvePart(partId) {
    const record = this.parts.get(partId)
    if (!record) throw new SlimeError('not_found', `Part "${partId}" is not registered`)
    return record
  }

  _resolveCapability(capabilityId, partId = undefined) {
    const entries = (this.capabilities.get(capabilityId) ?? []).filter((entry) => (
      partId === undefined || entry.record.partId === partId
    ))
    if (entries.length === 0) {
      throw new SlimeError('not_found', `Capability "${capabilityId}" is not registered`)
    }
    if (entries.length > 1) {
      throw new SlimeError('conflict', `Capability "${capabilityId}" is ambiguous; specify partId`, {
        partIds: entries.map((entry) => entry.record.partId),
      })
    }
    return entries[0]
  }

  _requirePermissions(required, actionContext, subject) {
    const missing = required.filter((permission) => !actionContext.grants.includes(permission))
    if (missing.length > 0) {
      throw new SlimeError('permission_denied', `${subject} is missing required permissions`, {
        requiredPermissions: [...required],
        missingPermissions: missing,
      })
    }
  }

  _requireRead(record, actionContext) {
    if (record.readPermissions.length === 0) {
      throw new SlimeError('permission_denied', `Part "${record.partId}" exposes no readable query permission`)
    }
    this._requirePermissions(record.readPermissions, actionContext, `Reading part "${record.partId}"`)
  }

  async _authorizeAction(entry, actionContext, input) {
    const { record, capability } = entry
    this._requirePermissions(
      capability.permissions,
      actionContext,
      `Capability "${capability.id}"`,
    )

    if (capabilityRequiresApproval(capability) && actionContext.approvalRefs.length === 0) {
      throw new SlimeError('approval_required', `Capability "${capability.id}" requires explicit approval`, {
        capabilityId: capability.id,
        partId: record.partId,
        risk: capability.risk,
      })
    }

    if (this.policy) {
      let decision
      try {
        decision = await this.policy({
          partId: record.partId,
          capability: clone(capability),
          input: clone(input),
          actionContext: clone(actionContext),
        })
      } catch (error) {
        if (error instanceof SlimeError) throw error
        throw new SlimeError('internal_error', error instanceof Error ? error.message : String(error))
      }
      if (decision === false || (isObject(decision) && (decision.allowed === false || decision.allow === false))) {
        const reason = isObject(decision) && typeof decision.reason === 'string'
          ? decision.reason
          : 'Denied by Slime policy'
        throw new SlimeError('permission_denied', reason)
      }
    }
  }

  _contextItemsFrom(record, result, method) {
    if (!isObject(result) || !Array.isArray(result.items)) {
      throw new SlimeError('internal_error', `Part "${record.partId}" returned an invalid ${method} snapshot`)
    }
    this._validateContextItems(record, result.items, method)
    return clone(result.items)
  }

  _validateContextItems(record, items, method) {
    if (!Array.isArray(items)) {
      throw new SlimeError('internal_error', `Part "${record.partId}" returned invalid ${method} items`)
    }
    for (const item of items) {
      if (!isObject(item)) {
        throw new SlimeError('internal_error', `Part "${record.partId}" returned a non-object context item`)
      }
      const parsed = parseObjectRef(item.ref)
      if (parsed.partId !== record.partId) {
        throw new SlimeError('internal_error', `Part "${record.partId}" returned a foreign context item`)
      }
      if (!Object.prototype.hasOwnProperty.call(item, 'value')) {
        throw new SlimeError('internal_error', `Part "${record.partId}" returned a context item without value`)
      }
      if (typeof item.observedAt !== 'string' || typeof item.source !== 'string') {
        throw new SlimeError('internal_error', `Part "${record.partId}" returned an incomplete context item`)
      }
      if (!TRUST_VALUES.has(item.trust)) {
        throw new SlimeError('internal_error', `Part "${record.partId}" returned an invalid trust value`)
      }
      if (!Array.isArray(item.redactions)) {
        throw new SlimeError('internal_error', `Part "${record.partId}" returned missing redactions metadata`)
      }
    }
  }

  _validateEvent(record, capability, event) {
    if (!isObject(event)) {
      throw new SlimeError('internal_error', `Command "${capability.id}" emitted a non-object event`)
    }
    for (const field of ['eventId', 'partId', 'type', 'occurredAt', 'committedAt']) {
      if (typeof event[field] !== 'string' || event[field].length === 0) {
        throw new SlimeError('internal_error', `Command "${capability.id}" emitted an invalid ${field}`)
      }
    }
    if (event.partId !== record.partId) {
      throw new SlimeError('internal_error', `Command "${capability.id}" emitted a foreign partId`)
    }
    if (!Number.isInteger(event.seq) || event.seq <= 0) {
      throw new SlimeError('internal_error', `Command "${capability.id}" emitted an invalid seq`)
    }
    if (!capability.emits.includes(event.type)) {
      throw new SlimeError('internal_error', `Command "${capability.id}" emitted undeclared event "${event.type}"`)
    }
    const eventDefinition = record.manifest.events.find((item) => item.id === event.type)
    if (!eventDefinition) {
      throw new SlimeError('internal_error', `Event "${event.type}" is missing from the Part manifest`)
    }
    if (!Array.isArray(event.objectRefs) || event.objectRefs.length === 0) {
      throw new SlimeError('internal_error', `Event "${event.type}" must reference at least one object`)
    }
    for (const ref of event.objectRefs) {
      const parsed = parseObjectRef(ref)
      if (parsed.partId !== record.partId) {
        throw new SlimeError('internal_error', `Event "${event.type}" referenced a foreign object`)
      }
    }
    const errors = schemaErrors(eventDefinition.payloadSchema, event.payload, '$.event.payload')
    if (errors.length > 0) {
      throw new SlimeError('internal_error', `Event "${event.type}" payload does not match schema`, errors)
    }
  }

  async _call(fn, record) {
    try {
      return await fn()
    } catch (error) {
      if (error instanceof SlimeError) throw error
      throw new SlimeError(
        'internal_error',
        error instanceof Error ? error.message : String(error),
        { partId: record.partId },
      )
    }
  }

  _publishEvents(events) {
    const warnings = []
    for (const event of events) {
      const stored = clone(event)
      if (this.eventStore !== null) {
        try {
          this.eventStore.append(clone(stored))
        } catch (error) {
          warnings.push({
            code: 'event_log_persist_failed',
            message: `Failed to persist event ${stored.eventId}: ${error instanceof Error ? error.message : String(error)}`,
            partId: stored.partId,
            eventId: stored.eventId,
          })
        }
      }
      this.eventLog.push(stored)
      if (this.eventLog.length > this.eventLogLimit) {
        this.eventLog.splice(0, this.eventLog.length - this.eventLogLimit)
      }
      for (const listener of [...this.listeners]) {
        try {
          listener(clone(stored))
        } catch {
          continue
        }
      }
    }
    return warnings
  }
}
