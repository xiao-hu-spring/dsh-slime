export class SlimeError extends Error {
  constructor(code, message, details = undefined) {
    super(message)
    this.name = 'SlimeError'
    this.code = code
    this.details = details
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      ...(this.details === undefined ? {} : { details: this.details }),
    }
  }
}

export function toSlimeError(error, fallbackCode = 'internal_error', fallbackMessage = 'Internal Slime error') {
  if (error instanceof SlimeError) return error
  const message = error instanceof Error ? error.message : String(error || fallbackMessage)
  return new SlimeError(fallbackCode, message || fallbackMessage)
}
