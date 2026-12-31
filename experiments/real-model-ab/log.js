import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export function appendEvent(logPath, event) {
  if (!logPath) return
  mkdirSync(dirname(logPath), { recursive: true })
  appendFileSync(
    logPath,
    `${JSON.stringify({ time: Date.now(), ...event })}\n`,
    'utf8',
  )
}

export function errorSummary(error) {
  return {
    name: error instanceof Error ? error.name : 'Error',
    message: error instanceof Error ? error.message : String(error),
    ...(error && typeof error === 'object' && 'code' in error ? { code: error.code } : {}),
  }
}
