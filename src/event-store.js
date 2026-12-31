import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import { SlimeError } from './errors.js'

const DEFAULT_MAX_EVENTS = 5000

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function clone(value) {
  return structuredClone(value)
}

function isEventRecord(value) {
  return isObject(value)
    && typeof value.eventId === 'string'
    && value.eventId.length > 0
    && typeof value.partId === 'string'
    && value.partId.length > 0
    && typeof value.type === 'string'
    && value.type.length > 0
    && Number.isInteger(value.seq)
    && value.seq > 0
}

export class JsonlEventStore {
  constructor({ filePath, maxEvents = DEFAULT_MAX_EVENTS } = {}) {
    if (typeof filePath !== 'string' || filePath.trim().length === 0) {
      throw new SlimeError('validation_failed', 'JsonlEventStore filePath must be a non-empty string')
    }
    if (!Number.isInteger(maxEvents) || maxEvents < 0) {
      throw new SlimeError('validation_failed', 'JsonlEventStore maxEvents must be a non-negative integer')
    }
    this.filePath = resolve(filePath)
    this.maxEvents = maxEvents
    this.events = []
    this.corruptLines = 0
    this.directoryReady = false
    this._load()
  }

  append(event) {
    if (!isEventRecord(event)) {
      throw new SlimeError('validation_failed', 'JsonlEventStore can only append valid event records')
    }
    this._ensureDirectory()
    appendFileSync(this.filePath, `${JSON.stringify(event)}\n`, 'utf8')
    if (this.maxEvents === 0) return
    this.events.push(clone(event))
    if (this.events.length > this.maxEvents) {
      this.events.splice(0, this.events.length - this.maxEvents)
    }
  }

  list({ partId = undefined, afterSeq = 0, limit = 200 } = {}) {
    if (partId !== undefined && (typeof partId !== 'string' || partId.length === 0)) {
      throw new SlimeError('validation_failed', 'JsonlEventStore partId must be a non-empty string')
    }
    if (!Number.isInteger(afterSeq) || afterSeq < 0) {
      throw new SlimeError('validation_failed', 'JsonlEventStore afterSeq must be a non-negative integer')
    }
    if (!Number.isInteger(limit) || limit < 0) {
      throw new SlimeError('validation_failed', 'JsonlEventStore limit must be a non-negative integer')
    }
    if (limit === 0) return []
    return this.events
      .filter((event) => (
        (partId === undefined || event.partId === partId)
        && event.seq > afterSeq
      ))
      .slice(-limit)
      .map(clone)
  }

  _ensureDirectory() {
    if (this.directoryReady) return
    mkdirSync(dirname(this.filePath), { recursive: true })
    this.directoryReady = true
  }

  _load() {
    if (!existsSync(this.filePath)) return
    const content = readFileSync(this.filePath, 'utf8')
    const events = []
    for (const line of content.split(/\r?\n/)) {
      if (line.trim().length === 0) continue
      try {
        const event = JSON.parse(line)
        if (!isEventRecord(event)) {
          this.corruptLines += 1
          continue
        }
        events.push(event)
      } catch {
        this.corruptLines += 1
      }
    }
    this.events = this.maxEvents === 0 ? [] : events.slice(-this.maxEvents)
    this.directoryReady = true
  }
}
