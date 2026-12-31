import { randomUUID } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import { SlimeError } from './errors.js'

const RUN_STATUSES = new Set(['running', 'paused', 'completed', 'failed', 'cancelled'])
const STEP_STATUSES = new Set([
  'pending',
  'running',
  'completed',
  'failed',
  'retrying',
  'compensated',
  'compensation_failed',
  'cancelled',
])
const DEFAULT_MAX_RUNS = 200
const DEFAULT_MAX_STORE_ENTRIES = 5000

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value)
}

function requireString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new SlimeError('validation_failed', `${label} must be a non-empty string`)
  }
  return value
}

function optionalString(value, label) {
  if (value === undefined || value === null) return null
  return requireString(value, label)
}

function requirePositiveInteger(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new SlimeError('validation_failed', `${label} must be a positive integer`)
  }
  return value
}

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) {
    throw new SlimeError('validation_failed', 'Run journal clock returned an invalid timestamp')
  }
  return date.toISOString()
}

function normalizeRefs(value, label) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new SlimeError('validation_failed', `${label} must be an array`)
  }
  return [...new Set(value.filter((item) => typeof item === 'string' && item.length > 0))]
}

function normalizeError(error) {
  if (error === undefined || error === null) return null
  if (error instanceof SlimeError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.details === undefined ? {} : { details: clone(error.details) }),
    }
  }
  if (error instanceof Error) {
    return {
      code: typeof error.code === 'string' && error.code.length > 0 ? error.code : 'error',
      message: error.message || 'Unknown error',
    }
  }
  if (typeof error === 'string') {
    return { code: 'error', message: error }
  }
  if (isObject(error)) {
    return {
      code: typeof error.code === 'string' && error.code.length > 0 ? error.code : 'error',
      message: typeof error.message === 'string'
        ? error.message
        : String(error.message ?? 'Unknown error'),
      ...(error.details === undefined ? {} : { details: clone(error.details) }),
    }
  }
  return { code: 'error', message: String(error) }
}

function normalizeStep(step, index) {
  if (!isObject(step)) {
    throw new SlimeError('validation_failed', `steps[${index}] must be an object`)
  }
  return {
    stepId: requireString(step.stepId, `steps[${index}].stepId`),
    capabilityId: requireString(step.capabilityId, `steps[${index}].capabilityId`),
    partId: optionalString(step.partId, `steps[${index}].partId`),
    title: optionalString(step.title, `steps[${index}].title`),
    status: 'pending',
    inputSummary: step.inputSummary === undefined || step.inputSummary === null
      ? null
      : clone(step.inputSummary),
    idempotencyKey: optionalString(step.idempotencyKey, `steps[${index}].idempotencyKey`),
    approvalRefs: normalizeRefs(step.approvalRefs, `steps[${index}].approvalRefs`),
    objectRefs: normalizeRefs(step.objectRefs, `steps[${index}].objectRefs`),
    eventRefs: normalizeRefs(step.eventRefs, `steps[${index}].eventRefs`),
    attemptCount: Number.isInteger(step.attemptCount) && step.attemptCount >= 0
      ? step.attemptCount
      : 0,
    error: null,
    compensation: null,
  }
}

function normalizePlanSteps(steps) {
  if (!Array.isArray(steps)) {
    throw new SlimeError('validation_failed', 'steps must be an array')
  }
  const seen = new Set()
  const normalized = steps.map((step, index) => {
    const record = normalizeStep(step, index)
    if (seen.has(record.stepId)) {
      throw new SlimeError('validation_failed', `Duplicate stepId "${record.stepId}"`)
    }
    seen.add(record.stepId)
    return record
  })
  return normalized
}

function isStepRecord(step) {
  return isObject(step)
    && typeof step.stepId === 'string'
    && step.stepId.length > 0
    && typeof step.capabilityId === 'string'
    && step.capabilityId.length > 0
    && STEP_STATUSES.has(step.status)
}

function isRunRecord(run) {
  return isObject(run)
    && typeof run.runId === 'string'
    && run.runId.length > 0
    && typeof run.intent === 'string'
    && RUN_STATUSES.has(run.status)
    && typeof run.createdAt === 'string'
    && typeof run.updatedAt === 'string'
    && Number.isInteger(run.planVersion)
    && run.planVersion > 0
    && Array.isArray(run.steps)
    && run.steps.every(isStepRecord)
    && (run.compensations === undefined || Array.isArray(run.compensations))
}

function normalizeCompensationStatus(compensation) {
  if (compensation.ok === false || compensation.status === 'failed') return 'failed'
  if (compensation.status === 'pending') return 'pending'
  return 'succeeded'
}

function projectStepForUi(step) {
  return {
    stepId: step.stepId,
    capabilityId: step.capabilityId,
    partId: step.partId ?? null,
    title: step.title ?? null,
    status: step.status,
    attemptCount: step.attemptCount ?? 0,
    error: step.error ?? null,
    approvalRefs: [...(step.approvalRefs ?? [])],
    objectRefs: [...(step.objectRefs ?? [])],
    eventRefs: [...(step.eventRefs ?? [])],
    compensation: step.compensation ?? null,
    resultSummary: step.resultSummary ?? null,
  }
}

function projectRunForUi(run) {
  const progress = {
    total: run.steps.length,
    pending: 0,
    running: 0,
    completed: 0,
    failed: 0,
    retrying: 0,
    compensated: 0,
    compensationFailed: 0,
    cancelled: 0,
  }
  for (const step of run.steps) {
    switch (step.status) {
      case 'pending': progress.pending += 1; break
      case 'running': progress.running += 1; break
      case 'completed': progress.completed += 1; break
      case 'failed': progress.failed += 1; break
      case 'retrying': progress.retrying += 1; break
      case 'compensated': progress.compensated += 1; break
      case 'compensation_failed': progress.compensationFailed += 1; break
      case 'cancelled': progress.cancelled += 1; break
      default: break
    }
  }
  return {
    runId: run.runId,
    intent: run.intent,
    sessionId: run.sessionId ?? null,
    status: run.status,
    planVersion: run.planVersion,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    error: run.error ?? null,
    cancelReason: run.cancelReason ?? null,
    progress,
    steps: run.steps.map(projectStepForUi),
    compensations: (run.compensations ?? []).slice(-10).map(clone),
  }
}

export class JsonlRunStore {
  constructor({ filePath, maxEntries = DEFAULT_MAX_STORE_ENTRIES } = {}) {
    if (typeof filePath !== 'string' || filePath.trim().length === 0) {
      throw new SlimeError('validation_failed', 'JsonlRunStore filePath must be a non-empty string')
    }
    if (!Number.isInteger(maxEntries) || maxEntries < 0) {
      throw new SlimeError('validation_failed', 'JsonlRunStore maxEntries must be a non-negative integer')
    }
    this.filePath = resolve(filePath)
    this.maxEntries = maxEntries
    this.entries = []
    this.corruptLines = 0
    this.directoryReady = false
    this._load()
  }

  append(run) {
    if (!isRunRecord(run)) {
      throw new SlimeError('validation_failed', 'JsonlRunStore can only append valid run records')
    }
    this._ensureDirectory()
    appendFileSync(this.filePath, `${JSON.stringify(run)}\n`, 'utf8')
    if (this.maxEntries === 0) return
    this.entries.push(clone(run))
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries)
    }
  }

  list({ limit = undefined } = {}) {
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) {
      throw new SlimeError('validation_failed', 'JsonlRunStore limit must be a non-negative integer')
    }
    const entries = limit === 0
      ? []
      : (limit === undefined ? this.entries : this.entries.slice(-limit))
    return entries.map(clone)
  }

  _ensureDirectory() {
    if (this.directoryReady) return
    mkdirSync(dirname(this.filePath), { recursive: true })
    this.directoryReady = true
  }

  _load() {
    if (!existsSync(this.filePath)) return
    const content = readFileSync(this.filePath, 'utf8')
    const entries = []
    for (const line of content.split(/\r?\n/)) {
      if (line.trim().length === 0) continue
      try {
        const run = JSON.parse(line)
        if (!isRunRecord(run)) {
          this.corruptLines += 1
          continue
        }
        entries.push(run)
      } catch {
        this.corruptLines += 1
      }
    }
    this.entries = this.maxEntries === 0 ? [] : entries.slice(-this.maxEntries)
    this.directoryReady = true
  }
}

export class RunJournal {
  constructor({ store = null, now = () => Date.now(), maxRuns = DEFAULT_MAX_RUNS } = {}) {
    if (!Number.isInteger(maxRuns) || maxRuns < 1) {
      throw new SlimeError('validation_failed', 'RunJournal maxRuns must be a positive integer')
    }
    if (typeof now !== 'function') {
      throw new SlimeError('validation_failed', 'RunJournal now must be a function')
    }
    if (
      store !== null
      && (
        !isObject(store)
        || typeof store.append !== 'function'
        || typeof store.list !== 'function'
      )
    ) {
      throw new SlimeError('validation_failed', 'RunJournal store must provide append and list methods')
    }
    this.store = store
    this.now = now
    this.maxRuns = maxRuns
    this.runs = new Map()
    this.listeners = new Set()
    this.persistFailures = 0
    this.lastPersistError = null
    this._load()
  }

  createRun(options = {}) {
    if (!isObject(options)) {
      throw new SlimeError('validation_failed', 'createRun options must be an object')
    }
    const intent = requireString(options.intent, 'intent')
    const runId = options.runId === undefined
      ? `run_${randomUUID()}`
      : requireString(options.runId, 'runId')
    if (this.runs.has(runId)) {
      throw new SlimeError('conflict', `Run "${runId}" already exists`)
    }
    const planVersion = options.planVersion === undefined
      ? 1
      : requirePositiveInteger(options.planVersion, 'planVersion')
    const at = toIso(this.now())
    const run = {
      runId,
      intent,
      sessionId: optionalString(options.sessionId, 'sessionId'),
      status: 'running',
      createdAt: at,
      updatedAt: at,
      planVersion,
      error: null,
      cancelReason: null,
      metadata: options.metadata === undefined || options.metadata === null
        ? null
        : clone(options.metadata),
      steps: normalizePlanSteps(options.steps ?? []),
      compensations: [],
    }
    this.runs.set(runId, run)
    this._enforceBound()
    return this._commit(run, at)
  }

  getRun(runId) {
    return clone(this._getRecord(runId))
  }

  listRuns({ status = undefined, limit = 100 } = {}) {
    if (status !== undefined && !RUN_STATUSES.has(status)) {
      throw new SlimeError('validation_failed', `Unknown run status "${status}"`)
    }
    if (!Number.isInteger(limit) || limit < 0) {
      throw new SlimeError('validation_failed', 'limit must be a non-negative integer')
    }
    if (limit === 0) return []
    return [...this.runs.values()]
      .filter((run) => status === undefined || run.status === status)
      .sort((left, right) => {
        const byUpdated = right.updatedAt.localeCompare(left.updatedAt)
        return byUpdated !== 0 ? byUpdated : right.createdAt.localeCompare(left.createdAt)
      })
      .slice(0, limit)
      .map(clone)
  }

  snapshot({ status = undefined, limit = 20 } = {}) {
    if (status !== undefined && !RUN_STATUSES.has(status)) {
      throw new SlimeError('validation_failed', `Unknown run status "${status}"`)
    }
    if (!Number.isInteger(limit) || limit < 0) {
      throw new SlimeError('validation_failed', 'limit must be a non-negative integer')
    }
    const counts = {
      total: this.runs.size,
      running: 0,
      paused: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    }
    for (const run of this.runs.values()) counts[run.status] += 1
    return {
      generatedAt: toIso(this.now()),
      total: counts.total,
      counts,
      runs: this.listRuns({ status, limit }).map(projectRunForUi),
    }
  }

  updatePlan(runId, { planVersion = undefined, steps } = {}) {
    const run = this._getRecord(runId)
    this._requireMutable(run)
    if (steps === undefined) {
      throw new SlimeError('validation_failed', 'steps must be an array')
    }
    const nextVersion = planVersion === undefined
      ? run.planVersion + 1
      : requirePositiveInteger(planVersion, 'planVersion')
    const existing = new Map(run.steps.map((step) => [step.stepId, step]))
    const normalized = normalizePlanSteps(steps).map((step) => {
      const previous = existing.get(step.stepId)
      if (!previous || previous.capabilityId !== step.capabilityId) return step
      return {
        ...clone(previous),
        partId: step.partId ?? previous.partId,
        title: step.title ?? previous.title,
        inputSummary: step.inputSummary ?? previous.inputSummary,
        idempotencyKey: step.idempotencyKey ?? previous.idempotencyKey,
      }
    })
    run.planVersion = nextVersion
    run.steps = normalized
    return this._commit(run)
  }

  startStep(runId, stepId, options = {}) {
    const run = this._getRecord(runId)
    if (run.status !== 'running') {
      throw new SlimeError('conflict', `Run "${run.runId}" is ${run.status} and cannot start steps`)
    }
    if (!isObject(options)) {
      throw new SlimeError('validation_failed', 'startStep options must be an object')
    }
    const step = this._getStep(run, stepId)
    if (step.status === 'running') {
      throw new SlimeError('conflict', `Step "${step.stepId}" is already running`)
    }
    if (step.status !== 'pending' && step.status !== 'failed' && step.status !== 'retrying') {
      throw new SlimeError('conflict', `Step "${step.stepId}" is ${step.status} and cannot start`)
    }
    step.status = 'running'
    step.attemptCount = (step.attemptCount ?? 0) + 1
    step.error = null
    if (options.inputSummary !== undefined) step.inputSummary = clone(options.inputSummary)
    if (options.idempotencyKey !== undefined) {
      step.idempotencyKey = optionalString(options.idempotencyKey, 'idempotencyKey')
    }
    if (options.approvalRefs !== undefined) {
      step.approvalRefs = [
        ...new Set([
          ...(step.approvalRefs ?? []),
          ...normalizeRefs(options.approvalRefs, 'approvalRefs'),
        ]),
      ]
    }
    this._commit(run)
    return clone(step)
  }

  completeStep(runId, stepId, result = {}) {
    const run = this._getRecord(runId)
    const step = this._getStep(run, stepId)
    if (step.status === 'completed') return clone(step)
    if (run.status !== 'running' && run.status !== 'paused') {
      throw new SlimeError('conflict', `Run "${run.runId}" is ${run.status} and cannot complete steps`)
    }
    if (step.status !== 'running' && step.status !== 'failed' && step.status !== 'retrying') {
      throw new SlimeError('conflict', `Step "${step.stepId}" is ${step.status} and cannot complete`)
    }
    if (!isObject(result)) {
      throw new SlimeError('validation_failed', 'completeStep result must be an object')
    }
    if (!step.attemptCount) step.attemptCount = 1
    step.status = 'completed'
    step.error = null
    if (Array.isArray(result.objectRefs)) {
      step.objectRefs = [
        ...new Set([...(step.objectRefs ?? []), ...normalizeRefs(result.objectRefs, 'objectRefs')]),
      ]
    }
    const eventRefs = []
    if (Array.isArray(result.events)) {
      for (const event of result.events) {
        if (typeof event === 'string' && event.length > 0) eventRefs.push(event)
        else if (isObject(event) && typeof event.eventId === 'string' && event.eventId.length > 0) {
          eventRefs.push(event.eventId)
        }
      }
    }
    if (Array.isArray(result.eventRefs)) {
      eventRefs.push(...normalizeRefs(result.eventRefs, 'eventRefs'))
    }
    if (eventRefs.length > 0) {
      step.eventRefs = [...new Set([...(step.eventRefs ?? []), ...eventRefs])]
    }
    if (Array.isArray(result.approvalRefs)) {
      step.approvalRefs = [
        ...new Set([...(step.approvalRefs ?? []), ...normalizeRefs(result.approvalRefs, 'approvalRefs')]),
      ]
    }
    if (result.idempotencyKey !== undefined) {
      step.idempotencyKey = optionalString(result.idempotencyKey, 'idempotencyKey')
    }
    if (result.resultSummary !== undefined) step.resultSummary = clone(result.resultSummary)
    else if (result.summary !== undefined) step.resultSummary = clone(result.summary)
    if (result.compensation !== undefined && result.compensation !== null) {
      step.compensation = isObject(result.compensation)
        ? { status: 'available', ...clone(result.compensation) }
        : { status: 'available', capabilityId: String(result.compensation) }
    }
    this._commit(run)
    return clone(step)
  }

  failStep(runId, stepId, error, { retryable = false } = {}) {
    const run = this._getRecord(runId)
    if (run.status !== 'running' && run.status !== 'paused') {
      throw new SlimeError('conflict', `Run "${run.runId}" is ${run.status} and cannot fail steps`)
    }
    const step = this._getStep(run, stepId)
    step.status = retryable ? 'retrying' : 'failed'
    step.error = { ...normalizeError(error), retryable: Boolean(retryable) }
    this._commit(run)
    return clone(step)
  }

  recordCompensation(runId, stepId, compensation = {}) {
    const run = this._getRecord(runId)
    const step = this._getStep(run, stepId)
    if (!isObject(compensation)) {
      throw new SlimeError('validation_failed', 'compensation must be an object')
    }
    const status = normalizeCompensationStatus(compensation)
    const record = {
      compensationId: `comp_${randomUUID()}`,
      stepId: step.stepId,
      capabilityId: optionalString(compensation.capabilityId, 'compensation.capabilityId'),
      status,
      message: optionalString(compensation.message, 'compensation.message'),
      error: normalizeError(compensation.error),
      resultSummary: compensation.resultSummary === undefined
        ? null
        : clone(compensation.resultSummary),
      objectRefs: normalizeRefs(compensation.objectRefs, 'compensation.objectRefs'),
      eventRefs: normalizeRefs(compensation.eventRefs, 'compensation.eventRefs'),
      at: toIso(this.now()),
    }
    const outcome = {
      status,
      capabilityId: record.capabilityId,
      message: record.message,
      error: record.error,
      resultSummary: record.resultSummary,
      objectRefs: record.objectRefs,
      eventRefs: record.eventRefs,
      at: record.at,
    }
    step.compensation = {
      ...(isObject(step.compensation) ? step.compensation : {}),
      ...outcome,
    }
    if (status === 'succeeded') step.status = 'compensated'
    else if (status === 'failed') step.status = 'compensation_failed'
    run.compensations = [...(run.compensations ?? []), record]
    this._commit(run)
    return clone(step)
  }

  completeRun(runId) {
    const run = this._getRecord(runId)
    if (run.status === 'completed') return clone(run)
    if (run.status === 'cancelled' || run.status === 'failed') {
      throw new SlimeError('conflict', `Run "${run.runId}" is ${run.status} and cannot be completed`)
    }
    run.status = 'completed'
    return this._commit(run)
  }

  failRun(runId, error) {
    const run = this._getRecord(runId)
    if (run.status === 'failed') return clone(run)
    if (run.status === 'completed' || run.status === 'cancelled') {
      throw new SlimeError('conflict', `Run "${run.runId}" is ${run.status} and cannot fail`)
    }
    run.status = 'failed'
    run.error = normalizeError(error) ?? { code: 'error', message: 'Run failed' }
    return this._commit(run)
  }

  pauseRun(runId) {
    const run = this._getRecord(runId)
    if (run.status === 'paused') return clone(run)
    if (run.status !== 'running') {
      throw new SlimeError('conflict', `Run "${run.runId}" is ${run.status} and cannot pause`)
    }
    run.status = 'paused'
    return this._commit(run)
  }

  resumeRun(runId) {
    const run = this._getRecord(runId)
    if (run.status === 'running') return clone(run)
    if (run.status !== 'paused') {
      throw new SlimeError('conflict', `Run "${run.runId}" is ${run.status} and cannot resume`)
    }
    run.status = 'running'
    return this._commit(run)
  }

  cancelRun(runId, reason = undefined) {
    const run = this._getRecord(runId)
    if (run.status === 'cancelled') return clone(run)
    if (run.status === 'completed') {
      throw new SlimeError('conflict', `Run "${run.runId}" is completed and cannot be cancelled`)
    }
    run.status = 'cancelled'
    run.cancelReason = reason === undefined ? null : String(reason)
    for (const step of run.steps) {
      if (step.status === 'pending' || step.status === 'running' || step.status === 'retrying') {
        step.status = 'cancelled'
      }
    }
    return this._commit(run)
  }

  onChange(listener) {
    if (typeof listener !== 'function') {
      throw new SlimeError('validation_failed', 'Run journal listener must be a function')
    }
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  _getRecord(runId) {
    requireString(runId, 'runId')
    const run = this.runs.get(runId)
    if (!run) throw new SlimeError('not_found', `Run "${runId}" does not exist`)
    return run
  }

  _getStep(run, stepId) {
    requireString(stepId, 'stepId')
    const step = run.steps.find((candidate) => candidate.stepId === stepId)
    if (!step) throw new SlimeError('not_found', `Step "${stepId}" does not exist in run "${run.runId}"`)
    return step
  }

  _requireMutable(run) {
    if (run.status !== 'running' && run.status !== 'paused') {
      throw new SlimeError('conflict', `Run "${run.runId}" is ${run.status} and cannot change its plan`)
    }
  }

  _commit(run, at = undefined) {
    const timestamp = at ?? toIso(this.now())
    run.updatedAt = timestamp
    if (this.runs.has(run.runId)) this.runs.delete(run.runId)
    this.runs.set(run.runId, run)
    this._enforceBound()
    if (this.store !== null) {
      try {
        this.store.append(clone(run))
      } catch (error) {
        this.persistFailures += 1
        this.lastPersistError = error instanceof Error ? error.message : String(error)
      }
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(clone(run))
      } catch {
        continue
      }
    }
    return clone(run)
  }

  _enforceBound() {
    while (this.runs.size > this.maxRuns) {
      const oldest = this.runs.keys().next().value
      this.runs.delete(oldest)
    }
  }

  _load() {
    if (this.store === null) return
    let records
    try {
      records = this.store.list()
    } catch {
      return
    }
    if (!Array.isArray(records)) return
    for (const record of records) {
      if (!isRunRecord(record)) continue
      const normalized = {
        ...clone(record),
        sessionId: record.sessionId ?? null,
        error: record.error ?? null,
        cancelReason: record.cancelReason ?? null,
        metadata: record.metadata ?? null,
        compensations: Array.isArray(record.compensations) ? clone(record.compensations) : [],
        steps: record.steps.map((step) => ({
          ...clone(step),
          partId: step.partId ?? null,
          title: step.title ?? null,
          inputSummary: step.inputSummary ?? null,
          idempotencyKey: step.idempotencyKey ?? null,
          approvalRefs: [...(step.approvalRefs ?? [])],
          objectRefs: [...(step.objectRefs ?? [])],
          eventRefs: [...(step.eventRefs ?? [])],
          attemptCount: Number.isInteger(step.attemptCount) ? step.attemptCount : 0,
          error: step.error ?? null,
          compensation: step.compensation ?? null,
          resultSummary: step.resultSummary ?? null,
        })),
      }
      this.runs.delete(normalized.runId)
      this.runs.set(normalized.runId, normalized)
      this._enforceBound()
    }
  }
}

export { projectRunForUi, projectStepForUi }
